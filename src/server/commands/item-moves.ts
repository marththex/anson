import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { StatusGroupName } from '../../shared/commands/common.js';
import { itemMoveInput, itemRankInput, itemSetSprintInput } from '../../shared/commands/items.js';
import type { ItemMoveInput } from '../../shared/commands/items.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { crossesParkingLot, doneAtChange, isOverWipLimit } from '../domain/rules.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import {
  ITEM_CONSTRAINT_ERRORS,
  archivedItem,
  fieldError,
  itemFieldPreview,
  itemNotFound,
  itemProposalTarget,
  itemVersion,
  loadItems,
  noChange,
  touch,
} from './items.js';
import type { ItemRecord } from './items.js';
import { placeRank, ranksRebalancedEvent } from './rebalance.js';
import type { RankTarget } from './rebalance.js';
import { doneAtSql, itemMovedPayload, itemSnap } from './snap.js';
import type { RankAnchor } from './snap.js';
import type { NewEvent } from './types.js';

type Position = NonNullable<ItemMoveInput['position']>;

/** The rank target a `position` names: exactly one anchor (the schema guarantees it). */
function targetOf(position: Position, anchorId: string): RankTarget {
  return { kind: position.beforeItemId === undefined ? 'after' : 'before', itemId: anchorId };
}

const anchorIdOf = (position: Position | undefined): string | undefined =>
  position?.afterItemId ?? position?.beforeItemId;

/** Loads the item and the anchor of `position` (both locked, id order). The anchor must be another
 * item of this board. */
async function loadWithAnchor(
  tx: Tx,
  boardId: string,
  itemId: string,
  position: Position | undefined,
): Promise<Result<{ item: ItemRecord; anchor: ItemRecord | null }>> {
  const anchorId = anchorIdOf(position);
  const items = await loadItems(
    tx,
    boardId,
    anchorId === undefined ? [itemId] : [itemId, anchorId],
  );
  const item = items.get(itemId);
  if (item === undefined) return itemNotFound();
  if (anchorId === undefined) return ok({ item, anchor: null });
  const path =
    position?.afterItemId === undefined ? 'position.beforeItemId' : 'position.afterItemId';
  if (anchorId === itemId) return fieldError(path, 'must be another item');
  const anchor = items.get(anchorId);
  return anchor === undefined ? itemNotFound() : ok({ item, anchor });
}

// ---------------------------------------------------------------------------------------------
// item.move
// ---------------------------------------------------------------------------------------------

export interface WipWarning {
  columnId: string;
  limit: number;
  /** Items in the column after the move (the moved item counts). */
  count: number;
}

interface MoveState {
  item: ItemRecord;
  anchor: ItemRecord | null;
  target: {
    id: string;
    name: string;
    group: StatusGroupName;
    wipLimit: number | null;
    /** The names of the board's other active columns, read for an Anson call only (the approval
     * quote must not name a column that shares its name with another). */
    otherNames: string[];
  };
}

/** The soft WIP limit (REQ-BRD-05#6): set when the column holds more unarchived items than its
 * limit once the mover is in it. Never blocks a move. */
async function wipWarningFor(
  tx: Tx,
  boardId: string,
  target: MoveState['target'],
  moverId: string,
): Promise<WipWarning | null> {
  if (target.wipLimit === null) return null;
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM items
      WHERE board_id = $1 AND column_id = $2 AND archived_at IS NULL AND id <> $3`,
    [boardId, target.id, moverId],
  );
  const others = rows[0]?.n ?? 0;
  return isOverWipLimit(others, target.wipLimit, 1)
    ? { columnId: target.id, limit: target.wipLimit, count: others + 1 }
    : null;
}

/**
 * Moves an item to another active column of the board, or reorders it inside its column
 * (REQ-ITM-06, REQ-ITM-07). Without `position` the rank is kept (the item joins the new column at
 * its place in the board's order); with it exactly one new rank is computed between the neighbours
 * of the named item (`placeRank`: equal neighbour keys or a key past 64 characters renumber the
 * board in the same transaction and add a `board.ranksRebalanced` event). The anchor may be any
 * item of the board. Entering a Done-group column sets `done_at` to the command time, leaving one
 * clears it (`doneAtChange`, the same rule and the same `item.moved` payload as `column.archive`).
 *
 * The value is `{itemId, version, columnId, rank, wipWarning}`: `wipWarning` is
 * `{columnId, limit, count}` when the target column is over its soft limit after the move (also
 * when an item is only reordered inside an over-limit column), else null. A move that changes
 * neither column nor rank succeeds with no bump and no event.
 *
 * Errors: `not_found` for a column that is archived or on another board, and for an item or anchor
 * that is not on this board; `invalid_state` for an archived item; `validation_failed` on
 * `position.*` when the anchor is the item itself. Autonomy: `move_item`, plus
 * `change_scope_active` when an item of the active sprint enters or leaves a Parking Lot column.
 */
export const itemMove = defineCommand({
  name: 'item.move',
  input: itemMoveInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['itemId', 'expectedVersion'],
    groups: [{ name: 'column and position', keys: ['columnId', 'position'], required: true }],
  },
  proposalTarget: (_input, state: MoveState) => itemProposalTarget(state),
  preview: (input, state: MoveState) =>
    fieldDiffs([
      ['columnId', state.item.columnId, input.columnId],
      ['position', null, input.position ?? null],
    ]),
  constraintErrors: ITEM_CONSTRAINT_ERRORS,
  actionTypes: (_input, state: MoveState): AutonomyActionType[] => [
    'move_item',
    ...(state.item.sprintState === 'active' &&
    crossesParkingLot(state.item.group, state.target.group)
      ? (['change_scope_active'] as const)
      : []),
  ],
  // The quote must name the column the item goes to ("move DEMO-4 to In Progress").
  approvalTarget: (_input, state: MoveState) => ({
    kind: 'items',
    keys: [state.item.key],
    keywords: ['move'],
    destination: { names: [state.target.name], others: state.target.otherNames },
  }),
  async load(tx, ctx, input): Promise<Result<MoveState>> {
    const boardId = ctx.board.id;
    const columns = await tx.query<{
      id: string;
      name: string;
      status_group: StatusGroupName;
      wip_limit: number | null;
    }>(
      `SELECT id, name, status_group, wip_limit FROM columns
        WHERE board_id = $1 AND id = $2 AND archived_at IS NULL FOR NO KEY UPDATE`,
      [boardId, input.columnId],
    );
    const column = columns[0];
    if (column === undefined) return err(commandError('not_found', 'Column not found.'));
    const loaded = await loadWithAnchor(tx, boardId, input.itemId, input.position);
    if (!loaded.ok) return loaded;
    const others =
      ctx.actor.type === 'anson'
        ? await tx.query<{ name: string }>(
            `SELECT name FROM columns WHERE board_id = $1 AND archived_at IS NULL AND id <> $2`,
            [boardId, column.id],
          )
        : [];
    return ok({
      ...loaded.value,
      target: {
        id: column.id,
        name: column.name,
        group: column.status_group,
        wipLimit: column.wip_limit,
        otherNames: others.map((o) => o.name),
      },
    });
  },
  versionOf: itemVersion,
  async run(tx, ctx, input, { item, anchor, target }) {
    if (item.archived) return archivedItem();
    const boardId = ctx.board.id;

    let newRank: string | null = null;
    let anchors: { from: RankAnchor; to: RankAnchor } | null = null;
    let rebalanced = 0;
    if (input.position !== undefined && anchor !== null) {
      const placed = await placeRank(tx, boardId, targetOf(input.position, anchor.id), {
        id: item.id,
        rank: item.rank,
      });
      if (placed !== null) {
        newRank = placed.rank;
        rebalanced = placed.rebalanced;
        if (placed.from !== null && placed.to !== null) {
          anchors = { from: placed.from, to: placed.to };
        }
      }
    }
    const wipWarning = await wipWarningFor(tx, boardId, target, item.id);
    if (item.columnId === target.id && newRank === null) {
      return ok({
        value: {
          itemId: item.id,
          version: item.version,
          columnId: item.columnId,
          rank: item.rank,
          wipWarning,
        },
        events: [],
      });
    }

    const change = doneAtChange(item.group, target.group);
    const set = [`column_id = $4`, `done_at = ${doneAtSql('$3', '$5')}`];
    const params: unknown[] = [target.id, change];
    if (newRank !== null) {
      set.push('rank = $6');
      params.push(newRank);
    }
    const version = await touch(tx, boardId, item, ctx.now, set.join(', '), params);
    const events: NewEvent[] = [
      {
        entityType: 'item',
        entityId: item.id,
        entityVersion: version,
        type: 'item.moved',
        undoable: true,
        payload: itemMovedPayload({
          fromColumnId: item.columnId,
          to: { columnId: target.id, group: target.group },
          item: { points: item.points, sprintId: item.sprintId, archived: false },
          ...(newRank === null || anchors === null
            ? {}
            : {
                rank: {
                  before: item.rank,
                  after: newRank,
                  beforeAnchor: anchors.from,
                  afterAnchor: anchors.to,
                },
              }),
        }),
      },
    ];
    if (rebalanced > 0) events.push(ranksRebalancedEvent(boardId, rebalanced));
    return ok({
      value: {
        itemId: item.id,
        version,
        columnId: target.id,
        rank: newRank ?? item.rank,
        wipWarning,
      },
      events,
    });
  },
});

// ---------------------------------------------------------------------------------------------
// item.rank
// ---------------------------------------------------------------------------------------------

interface RankState {
  item: ItemRecord;
  anchor: ItemRecord;
}

/**
 * Puts an item after or before another item in the board's order (REQ-ITM-07): one new key between
 * the neighbours, exactly one row's rank written; the neighbours are read under `FOR NO KEY UPDATE`.
 * Equal neighbour keys or a key past 64 characters renumber the board in the same transaction
 * (see `item.move`), with one `board.ranksRebalanced` event. An item already in that slot succeeds
 * with no bump and no event. An archived item is `invalid_state`; an anchor that is not on this
 * board is `not_found`; the item as its own anchor is `validation_failed`. Event `item.ranked` with
 * the old and new key and, in `before` and `after`, the neighbour that names the place
 * (`afterItemId`, or `beforeItemId` for the first item): an undo restores the position by neighbour,
 * which still holds after a rebalance changed the keys.
 */
export const itemRank = defineCommand({
  name: 'item.rank',
  input: itemRankInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['itemId', 'expectedVersion'],
    groups: [{ name: 'position', keys: ['position'], required: true }],
  },
  proposalTarget: (_input, state: RankState) => itemProposalTarget(state),
  preview: (input) => fieldDiffs([['position', null, input.position]]),
  actionTypes: (): AutonomyActionType[] => ['rank_item'],
  async load(tx, ctx, input): Promise<Result<RankState>> {
    const loaded = await loadWithAnchor(tx, ctx.board.id, input.itemId, input.position);
    if (!loaded.ok) return loaded;
    const { item, anchor } = loaded.value;
    if (anchor === null) throw new Error('item.rank needs an anchor');
    return ok({ item, anchor });
  },
  versionOf: itemVersion,
  async run(tx, ctx, input, { item, anchor }) {
    if (item.archived) return archivedItem();
    const boardId = ctx.board.id;
    const placed = await placeRank(tx, boardId, targetOf(input.position, anchor.id), {
      id: item.id,
      rank: item.rank,
    });
    if (placed === null) {
      return ok({ value: { itemId: item.id, version: item.version, rank: item.rank }, events: [] });
    }
    const version = await touch(tx, boardId, item, ctx.now, 'rank = $4', [placed.rank]);
    const events: NewEvent[] = [
      {
        entityType: 'item',
        entityId: item.id,
        entityVersion: version,
        type: 'item.ranked',
        undoable: true,
        payload: {
          before: { rank: item.rank, ...placed.from },
          after: { rank: placed.rank, ...placed.to },
          snap: itemSnap({
            group: item.group,
            points: item.points,
            sprintId: item.sprintId,
            archived: false,
            columnId: item.columnId,
          }),
        },
      },
    ];
    if (placed.rebalanced > 0) events.push(ranksRebalancedEvent(boardId, placed.rebalanced));
    return ok({ value: { itemId: item.id, version, rank: placed.rank }, events });
  },
});

// ---------------------------------------------------------------------------------------------
// item.setSprint
// ---------------------------------------------------------------------------------------------

interface SprintState {
  item: ItemRecord;
  sprint: { id: string; state: string } | null;
}

/**
 * Puts an item in a sprint or, with `sprintId: null`, back in the backlog (REQ-SPR-03). The sprint
 * is locked before the item (design 4.2). The target must be a sprint of this board that is not
 * archived (`not_found`, like `item.create`) and not completed (`invalid_state`); an item whose
 * current sprint is completed stays in it (`invalid_state`: a completed sprint is frozen, REQ-SPR
 * completion, and the refusal is the same in both directions); an archived item
 * is `invalid_state`; the sprint the item is in already succeeds with no bump and no event.
 *
 * A sprint with `archived_at` set counts as no sprint on every item read (`loadItems`).
 *
 * When the active sprint gains or loses the item, `item.sprintSet` is a scope-change event: its
 * `sprintId` column names the active sprint and `extra.scopeChange` is
 * `{sprintId, direction: 'added' | 'removed'}`. Autonomy: `change_scope_active` when the current or
 * the target sprint is active, else `plan_sprint`.
 */
export const itemSetSprint = defineCommand({
  name: 'item.setSprint',
  input: itemSetSprintInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['itemId', 'expectedVersion'],
    groups: [{ name: 'sprint', keys: ['sprintId'], required: true }],
  },
  proposalTarget: (_input, state: SprintState) => itemProposalTarget(state),
  preview: (input, state: SprintState) =>
    itemFieldPreview(state.item, { sprintId: input.sprintId }),
  constraintErrors: ITEM_CONSTRAINT_ERRORS,
  actionTypes: (_input, state: SprintState): AutonomyActionType[] => [
    state.item.sprintState === 'active' || state.sprint?.state === 'active'
      ? 'change_scope_active'
      : 'plan_sprint',
  ],
  // No quote path: the keywords ("add DEMO-9") never name which sprint the item goes to, and a
  // sprint is not a place the grammar can verify, so a change of sprint is always a proposal.
  async load(tx, ctx, input): Promise<Result<SprintState>> {
    const boardId = ctx.board.id;
    // The sprint first, then the item (design 4.2).
    let sprint: SprintState['sprint'] = null;
    if (input.sprintId !== null) {
      const rows = await tx.query<{ id: string; state: string }>(
        `SELECT id, state FROM sprints
          WHERE board_id = $1 AND id = $2 AND archived_at IS NULL FOR NO KEY UPDATE`,
        [boardId, input.sprintId],
      );
      sprint = rows[0] ?? null;
      if (sprint === null) return err(commandError('not_found', 'Sprint not found.'));
    }
    const item = (await loadItems(tx, boardId, [input.itemId])).get(input.itemId);
    return item === undefined ? itemNotFound() : ok({ item, sprint });
  },
  versionOf: itemVersion,
  async run(tx, ctx, _input, { item, sprint }) {
    if (item.archived) return archivedItem();
    if ((sprint?.id ?? null) === item.sprintId) return noChange(item);
    if (item.sprintState === 'completed') {
      return err(
        commandError('invalid_state', 'An item of a completed sprint stays in that sprint.'),
      );
    }
    if (sprint?.state === 'completed') {
      return err(commandError('invalid_state', 'A completed sprint cannot take items.'));
    }
    const version = await touch(tx, ctx.board.id, item, ctx.now, 'sprint_id = $4', [
      sprint?.id ?? null,
    ]);
    // Only one sprint can be active, so at most one side of the change is.
    const activeId =
      item.sprintState === 'active' ? item.sprintId : sprint?.state === 'active' ? sprint.id : null;
    return ok({
      value: { itemId: item.id, version, sprintId: sprint?.id ?? null },
      events: [
        {
          entityType: 'item',
          entityId: item.id,
          sprintId: activeId ?? sprint?.id ?? item.sprintId,
          entityVersion: version,
          type: 'item.sprintSet',
          undoable: true,
          payload: {
            before: { sprintId: item.sprintId },
            after: { sprintId: sprint?.id ?? null },
            snap: itemSnap({
              group: item.group,
              points: item.points,
              sprintId: sprint?.id ?? null,
              archived: false,
              columnId: item.columnId,
            }),
            ...(activeId === null
              ? {}
              : {
                  extra: {
                    scopeChange: {
                      sprintId: activeId,
                      direction: sprint?.id === activeId ? 'added' : 'removed',
                    },
                  },
                }),
          },
        },
      ],
    });
  },
});
