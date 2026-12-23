import {
  columnArchiveInput,
  columnCreateInput,
  columnReorderInput,
  columnUpdateInput,
} from '../../shared/commands/boards.js';
import type { StatusGroupName } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import { compareRanked, needsRebalance, rankBetween, rebalanceKeys } from '../../shared/rank.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { doneAtChange, validateColumnArchive } from '../domain/rules.js';
import { defineCommand } from './define.js';
import { doneAtSql, itemMovedPayload } from './snap.js';
import type { NewEvent, RunContext } from './types.js';

/** Most active columns a board may have: the same bound as `board.create`. */
export const MAX_ACTIVE_COLUMNS = 20;

interface ColumnRow {
  id: string;
  name: string;
  status_group: StatusGroupName;
  rank: string;
  wip_limit: number | null;
  archived: boolean;
  version: number;
}

export interface BoardColumn {
  id: string;
  name: string;
  statusGroup: StatusGroupName;
  rank: string;
  wipLimit: number | null;
  archived: boolean;
  version: number;
}

const toColumn = (r: ColumnRow): BoardColumn => ({
  id: r.id,
  name: r.name,
  statusGroup: r.status_group,
  rank: r.rank,
  wipLimit: r.wip_limit,
  archived: r.archived,
  version: r.version,
});

/** What a column's version conflict sends back to the client. */
const columnView = (c: BoardColumn): Record<string, unknown> => ({
  id: c.id,
  name: c.name,
  statusGroup: c.statusGroup,
  wipLimit: c.wipLimit,
  version: c.version,
});

/** Every column of the board, archived ones too, locked in id order (the fixed order of design
 * 4.2: dependent rows sorted). The board lock is already held; the row locks make the reads stable
 * for the update that follows. */
async function loadColumns(tx: Tx, boardId: string): Promise<BoardColumn[]> {
  const rows = await tx.query<ColumnRow>(
    `SELECT id, name, status_group, rank, wip_limit, archived_at IS NOT NULL AS archived, version
       FROM columns WHERE board_id = $1 ORDER BY id FOR NO KEY UPDATE`,
    [boardId],
  );
  return rows.map(toColumn);
}

const activeInOrder = (columns: readonly BoardColumn[]): BoardColumn[] =>
  columns.filter((c) => !c.archived).sort(compareRanked);

const columnNotFound = (): Result<never> => err(commandError('not_found', 'Column not found.'));

/** The target column of a command. An id of another board and an archived column are both
 * `not_found`: the query is scoped to this board. */
function findActive(columns: readonly BoardColumn[], columnId: string): BoardColumn | null {
  return columns.find((c) => c.id === columnId && !c.archived) ?? null;
}

interface ColumnTarget {
  columns: BoardColumn[];
  target: BoardColumn;
}

async function loadTarget(
  tx: Tx,
  ctx: RunContext,
  columnId: string,
): Promise<Result<ColumnTarget>> {
  const columns = await loadColumns(tx, ctx.board.id);
  const target = findActive(columns, columnId);
  return target === null ? columnNotFound() : ok({ columns, target });
}

const versionCheck = (input: { expectedVersion: number }, state: ColumnTarget) => ({
  expected: input.expectedVersion,
  actual: state.target.version,
  current: columnView(state.target),
});

interface Placement {
  rank: string;
  index: number;
  /** How many other columns were given new ranks (0 when the neighbours had room). */
  rebalanced: number;
}

/**
 * Where a new rank between the neighbours at `position` goes, among `others` in order. A position
 * past the end appends. If the two neighbours hold the same rank (only manual edits can do that) or
 * a key has grown past the length limit, every other active column first gets an even 4-character
 * rank (`rebalanceKeys`, version + 1 each) in the same transaction, so the command never fails
 * on its own data (P2-06 review B-L5).
 */
async function place(
  tx: Tx,
  boardId: string,
  others: readonly BoardColumn[],
  position: number,
): Promise<Placement> {
  const index = Math.min(position, others.length);
  let before = others[index - 1]?.rank ?? null;
  let after = others[index]?.rank ?? null;
  let rebalanced = 0;
  if ((before !== null && before === after) || needsRebalance(others.map((c) => c.rank))) {
    const keys = rebalanceKeys(others.length);
    for (const [i, column] of others.entries()) {
      await tx.query(
        'UPDATE columns SET rank = $3, version = version + 1 WHERE board_id = $1 AND id = $2',
        [boardId, column.id, keys[i]],
      );
    }
    before = keys[index - 1] ?? null;
    after = keys[index] ?? null;
    rebalanced = others.length;
  }
  return { rank: rankBetween(before, after), index, rebalanced };
}

const rebalancedEvent = (boardId: string, count: number): NewEvent => ({
  entityType: 'board',
  entityId: boardId,
  type: 'board.columnsRebalanced',
  undoable: false,
  payload: { extra: { count } },
});

/** Adds a column at `position` among the active columns (0 is first; past the end appends). The
 * status group is fixed here and never changes (design 3.3). */
export const columnCreate = defineCommand({
  name: 'column.create',
  input: columnCreateInput,
  minRole: 'owner',
  versionOf: null,
  load: async (tx, ctx) => ok(activeInOrder(await loadColumns(tx, ctx.board.id))),
  async run(tx, ctx, input, active) {
    if (active.length >= MAX_ACTIVE_COLUMNS) {
      return err(
        commandError('invalid_state', `A board can have at most ${MAX_ACTIVE_COLUMNS} columns.`),
      );
    }
    const { rank, index, rebalanced } = await place(tx, ctx.board.id, active, input.position);
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO columns (board_id, name, status_group, rank, wip_limit, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [ctx.board.id, input.name, input.statusGroup, rank, input.wipLimit ?? null, ctx.now],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('column insert returned no row');
    return ok({
      value: { columnId: id, version: 1, position: index },
      events: [
        {
          entityType: 'column',
          entityId: id,
          entityVersion: 1,
          type: 'board.columnCreated',
          undoable: false,
          payload: {
            after: {
              name: input.name,
              statusGroup: input.statusGroup,
              wipLimit: input.wipLimit ?? null,
              position: index,
            },
          },
        },
        ...(rebalanced > 0 ? [rebalancedEvent(ctx.board.id, rebalanced)] : []),
      ],
    });
  },
});

/** Renames a column or sets or clears its WIP limit. The stored status group is never touched, so
 * a rename changes no metric (REQ-BRD-05#5). A request that changes nothing succeeds without a
 * version bump or an event. */
export const columnUpdate = defineCommand({
  name: 'column.update',
  input: columnUpdateInput,
  minRole: 'owner',
  load: (tx, ctx, input) => loadTarget(tx, ctx, input.columnId),
  versionOf: versionCheck,
  async run(tx, ctx, input, { target }) {
    const name = input.name ?? target.name;
    const wipLimit = input.wipLimit === undefined ? target.wipLimit : input.wipLimit;
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    if (name !== target.name) {
      before.name = target.name;
      after.name = name;
    }
    if (wipLimit !== target.wipLimit) {
      before.wipLimit = target.wipLimit;
      after.wipLimit = wipLimit;
    }
    if (Object.keys(after).length === 0) {
      return ok({ value: { columnId: target.id, version: target.version }, events: [] });
    }
    const rows = await tx.query<{ version: number }>(
      `UPDATE columns SET name = $3, wip_limit = $4, version = version + 1
        WHERE board_id = $1 AND id = $2 RETURNING version`,
      [ctx.board.id, target.id, name, wipLimit],
    );
    const version = rows[0]?.version ?? target.version + 1;
    return ok({
      value: { columnId: target.id, version },
      events: [
        {
          entityType: 'column',
          entityId: target.id,
          entityVersion: version,
          type: 'board.columnUpdated',
          undoable: false,
          payload: { before, after },
        },
      ],
    });
  },
});

/** Moves a column to `position` among the active columns (0 is first; past the end means last):
 * one new rank between its new neighbours, one row changed. Already there is a no-op. */
export const columnReorder = defineCommand({
  name: 'column.reorder',
  input: columnReorderInput,
  minRole: 'owner',
  load: (tx, ctx, input) => loadTarget(tx, ctx, input.columnId),
  versionOf: versionCheck,
  async run(tx, ctx, input, { columns, target }) {
    const active = activeInOrder(columns);
    const from = active.findIndex((c) => c.id === target.id);
    const others = active.filter((c) => c.id !== target.id);
    const index = Math.min(input.position, others.length);
    if (index === from) {
      return ok({
        value: { columnId: target.id, version: target.version, position: from },
        events: [],
      });
    }
    const { rank, rebalanced } = await place(tx, ctx.board.id, others, input.position);
    const rows = await tx.query<{ version: number }>(
      `UPDATE columns SET rank = $3, version = version + 1
        WHERE board_id = $1 AND id = $2 RETURNING version`,
      [ctx.board.id, target.id, rank],
    );
    const version = rows[0]?.version ?? target.version + 1;
    return ok({
      value: { columnId: target.id, version, position: index },
      events: [
        {
          entityType: 'column',
          entityId: target.id,
          entityVersion: version,
          type: 'board.columnReordered',
          undoable: false,
          payload: { before: { position: from }, after: { position: index } },
        },
        ...(rebalanced > 0 ? [rebalancedEvent(ctx.board.id, rebalanced)] : []),
      ],
    });
  },
});

interface ArchiveState extends ColumnTarget {
  moveTo: BoardColumn | null;
  /** Every item in the column, archived ones too, locked in id order. */
  itemIds: string[];
}

interface MovedItem {
  id: string;
  number: number;
  version: number;
  points: string | null;
  sprint_id: string | null;
  archived: boolean;
}

/**
 * Archives a column (REQ-BRD-05#3, #4). A column with items needs `moveItemsTo`, another active
 * column of this board; every item in it, archived ones too (they would otherwise point at a hidden
 * column), moves there with its rank kept, and each move is an `item.moved` event with the metric
 * snapshot of its new group (design 4.4). A board keeps one To Do and one Done column.
 *
 * `moveItemsTo` is looked up among this board's columns first, so a column of another board is
 * `not_found`; `items_column_fkey` is declared as a second line of defence.
 */
export const columnArchive = defineCommand({
  name: 'column.archive',
  input: columnArchiveInput,
  minRole: 'owner',
  constraintErrors: { items_column_fkey: 'invalid_parent' },
  async load(tx, ctx, input): Promise<Result<ArchiveState>> {
    const loaded = await loadTarget(tx, ctx, input.columnId);
    if (!loaded.ok) return loaded;
    let moveTo: BoardColumn | null = null;
    if (input.moveItemsTo !== undefined) {
      moveTo = loaded.value.columns.find((c) => c.id === input.moveItemsTo) ?? null;
      if (moveTo === null) return columnNotFound();
    }
    const items = await tx.query<{ id: string }>(
      `SELECT id FROM items WHERE board_id = $1 AND column_id = $2 ORDER BY id FOR NO KEY UPDATE`,
      [ctx.board.id, input.columnId],
    );
    return ok({ ...loaded.value, moveTo, itemIds: items.map((i) => i.id) });
  },
  versionOf: versionCheck,
  async run(tx, ctx, input, state) {
    const { columns, target, moveTo, itemIds } = state;
    const allowed = validateColumnArchive(columns, target.id, itemIds.length, input.moveItemsTo);
    if (!allowed.ok) return allowed;

    const events: NewEvent[] = [];
    let moved: MovedItem[] = [];
    if (itemIds.length > 0 && moveTo !== null) {
      const change = doneAtChange(target.statusGroup, moveTo.statusGroup);
      moved = await tx.query<MovedItem>(
        `UPDATE items
            SET column_id = $3,
                done_at = ${doneAtSql('$4', '$5')},
                updated_at = $4, version = version + 1
          WHERE board_id = $1 AND column_id = $2
          RETURNING id, number, version, points::text AS points,
                    (SELECT s.id FROM sprints s
                      WHERE s.board_id = items.board_id AND s.id = items.sprint_id
                        AND s.archived_at IS NULL) AS sprint_id,
                    archived_at IS NOT NULL AS archived`,
        [ctx.board.id, target.id, moveTo.id, ctx.now, change],
      );
      moved.sort((a, b) => a.number - b.number);
    }

    const rows = await tx.query<{ version: number }>(
      `UPDATE columns SET archived_at = $3, version = version + 1
        WHERE board_id = $1 AND id = $2 RETURNING version`,
      [ctx.board.id, target.id, ctx.now],
    );
    const version = rows[0]?.version ?? target.version + 1;

    events.push({
      entityType: 'column',
      entityId: target.id,
      entityVersion: version,
      type: 'board.columnArchived',
      undoable: false,
      payload: {
        before: { archived: false },
        after: { archived: true },
        extra: { movedItemCount: moved.length, moveItemsTo: moveTo?.id ?? null },
      },
    });
    if (moveTo !== null) {
      for (const item of moved) {
        events.push({
          entityType: 'item',
          entityId: item.id,
          entityVersion: item.version,
          type: 'item.moved',
          // The column it came from is archived, so moving it back is not an undo (design 4.4).
          undoable: false,
          payload: itemMovedPayload({
            fromColumnId: target.id,
            to: { columnId: moveTo.id, group: moveTo.statusGroup },
            item: { points: item.points, sprintId: item.sprint_id, archived: item.archived },
            extra: { viaColumnArchive: true },
          }),
        });
      }
    }
    return ok({
      value: { columnId: target.id, version, movedItemCount: moved.length },
      events,
    });
  },
});
