import { commandError } from '../../shared/errors.js';
import type { CommandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { undoneSql } from '../domain/undone.js';
import { loadItems } from './items.js';
import type { ItemRecord } from './items.js';
import { currentAnchor } from './rebalance.js';
import { loadSprint } from './sprint-planning.js';
import type { NewEvent, RunContext } from './types.js';

/**
 * Inverse builders for `undo.event` (design 4.4). An undo is a new command: for an event, the
 * builder reads the current state (rows are locked by `loadItems` and `loadSprint`, under the board
 * lock) and returns the steps that restore the `before` values, as inputs of ordinary commands or
 * of the internal-only inverses in `undo-commands.ts`. `undo.ts` runs the steps through the normal
 * pipeline pieces (`applyCommand`) with `undoOf` set. Replays the current rules refuse come back as
 * `undo_conflict` with a plain reason, never as `internal`.
 *
 * The functions without a `tx` are pure and unit-tested; they decide what is still restorable.
 */

type Rec = Record<string, unknown>;

/** An event row as undo reads it. */
export interface StoredEvent {
  id: number;
  type: string;
  entityType: string;
  entityId: string | null;
  itemId: string | null;
  sprintId: string | null;
  entityVersion: number | null;
  undoable: boolean;
  commandId: string;
  runId: string | null;
  before: Rec;
  after: Rec;
  snap: Rec;
  extra: Rec;
}

interface EventSqlRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  sprint_id: string | null;
  entity_version: number | null;
  undoable: boolean;
  command_id: string;
  run_id: string | null;
  payload: { before?: Rec; after?: Rec; snap?: Rec; extra?: Rec } | null;
}

const EVENT_COLUMNS = `id::text AS id, type, entity_type, entity_id, item_id, sprint_id,
  entity_version, undoable, command_id, run_id, payload`;

const toStored = (r: EventSqlRow): StoredEvent => ({
  id: Number(r.id),
  type: r.type,
  entityType: r.entity_type,
  entityId: r.entity_id,
  itemId: r.item_id,
  sprintId: r.sprint_id,
  entityVersion: r.entity_version,
  undoable: r.undoable,
  commandId: r.command_id,
  runId: r.run_id,
  before: r.payload?.before ?? {},
  after: r.payload?.after ?? {},
  snap: r.payload?.snap ?? {},
  extra: r.payload?.extra ?? {},
});

/** One event of this board (events are append-only, so no lock is needed). */
export async function readEvent(
  tx: Tx,
  boardId: string,
  eventId: number,
): Promise<StoredEvent | null> {
  const rows = await tx.query<EventSqlRow>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE board_id = $1 AND id = $2`,
    [boardId, eventId],
  );
  return rows[0] === undefined ? null : toStored(rows[0]);
}

/** The undoable events of one Anson run on this board, newest first. Only Anson's events carry a
 * run id; the actor filter keeps that true here whatever else writes events. `events.id` is
 * spelled out in ORDER BY: a bare `id` would sort the `id::text` output column as text. */
export async function readRunEvents(
  tx: Tx,
  boardId: string,
  runId: string,
): Promise<StoredEvent[]> {
  const rows = await tx.query<EventSqlRow>(
    `SELECT ${EVENT_COLUMNS} FROM events
      WHERE board_id = $1 AND run_id = $2 AND actor_type = 'anson' AND undoable
      ORDER BY events.id DESC`,
    [boardId, runId],
  );
  return rows.map(toStored);
}

/** One event of an Anson run as `undo.run` sorts it: whether it can be undone at all and whether it
 * was undone already (a live undo, see `undoneSql`). */
export interface RunEventRef {
  id: number;
  type: string;
  undoable: boolean;
  undone: boolean;
}

/** Every event of one Anson run on this board (undoable or not), newest first. */
export async function readRunEventRefs(
  tx: Tx,
  boardId: string,
  runId: string,
): Promise<RunEventRef[]> {
  const rows = await tx.query<{ id: string; type: string; undoable: boolean; undone: boolean }>(
    `SELECT e.id::text AS id, e.type, e.undoable, ${undoneSql('e')} AS undone
       FROM events e
      WHERE e.board_id = $1 AND e.run_id = $2 AND e.actor_type = 'anson'
      ORDER BY e.id DESC`,
    [boardId, runId],
  );
  return rows.map((r) => ({
    id: Number(r.id),
    type: r.type,
    undoable: r.undoable,
    undone: r.undone,
  }));
}

/** True when an undo of the event exists that nobody has undone in turn. A first undo that was
 * itself undone leaves the original undoable again ("undo of an undo restores the first change"). */
export async function hasLiveUndo(tx: Tx, boardId: string, eventId: number): Promise<boolean> {
  const rows = await tx.query<{ undone: boolean }>(
    `SELECT ${undoneSql('e')} AS undone FROM events e WHERE e.board_id = $1 AND e.id = $2`,
    [boardId, eventId],
  );
  return rows[0]?.undone ?? false;
}

// ---------------------------------------------------------------------------------------------
// Steps, plans and errors
// ---------------------------------------------------------------------------------------------

/** One command the undo applies: a registered command or an internal inverse, by name. */
export interface UndoStep {
  command: string;
  input: unknown;
}

/** What an undo will do: the steps in order, and the fields it left alone because they changed
 * again since the event. */
export interface UndoPlan {
  steps: UndoStep[];
  skippedFields: string[];
  /** For the undo of a cascade archive: the child items the steps bring back with the root. The
   * undo checks that exactly these came back (`restoredExactly`). */
  restores?: ReadonlySet<string>;
}

export const undoConflict = (message: string): Result<never> =>
  err(commandError('undo_conflict', message));

/** Codes a replayed command may answer when the current rules no longer allow it. They become an
 * `undo_conflict` with a plain reason. Anything else (`internal`, `forbidden`, ...) passes through. */
const REFUSALS: ReadonlySet<string> = new Set([
  'validation_failed',
  'invalid_parent',
  'invalid_state',
  'not_found',
  'invalid_link',
  'version_conflict',
  'key_taken',
]);

/** The plain reason of a refusal: the field messages when it has them ("assigneeId must be an
 * active member of this board"), else its message. */
export function plainReason(error: CommandError): string {
  const fields = error.fields ?? [];
  return fields.length > 0 ? fields.map((f) => `${f.path} ${f.message}`).join('; ') : error.message;
}

/** Turns a refusal of a replayed command into an `undo_conflict`; leaves other errors alone. */
export function asUndoConflict(error: CommandError): CommandError {
  return REFUSALS.has(error.code) ? commandError('undo_conflict', plainReason(error)) : error;
}

const plan = (
  steps: UndoStep[],
  skippedFields: string[] = [],
  restores?: ReadonlySet<string>,
): Result<UndoPlan> =>
  ok({ steps, skippedFields, ...(restores === undefined ? {} : { restores }) });

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

/** Sorts object keys so `jsonb` key order never decides equality. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Rec)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

/** Deep equality of two JSON values (criteria lists, label lists, scalars). */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/**
 * The field-edit rule of design 4.4: of the fields in `before`, those whose current value still
 * equals `after[field]` are restored; the others changed again and are skipped (and listed).
 */
export function restorableFields<K extends string>(
  fields: readonly K[],
  before: Rec,
  after: Rec,
  current: Readonly<Record<K, unknown>>,
): { changes: Partial<Record<K, unknown>>; skipped: K[] } {
  const changes: Partial<Record<K, unknown>> = {};
  const skipped: K[] = [];
  for (const field of fields) {
    if (!(field in before)) continue;
    if (sameValue(current[field], after[field])) changes[field] = before[field];
    else skipped.push(field);
  }
  return { changes, skipped };
}

/** A place in the board's order by neighbour (`Position` of the move commands). */
export type Anchor = { afterItemId: string } | { beforeItemId: string };

/** The neighbour a payload names (`afterItemId`, else `beforeItemId`), or null. */
export function anchorOf(payload: Rec): Anchor | null {
  const after = payload.afterItemId;
  if (typeof after === 'string') return { afterItemId: after };
  const before = payload.beforeItemId;
  return typeof before === 'string' ? { beforeItemId: before } : null;
}

export function sameAnchor(a: Anchor | null, b: Anchor | null): boolean {
  if (a === null || b === null) return false;
  return 'afterItemId' in a
    ? 'afterItemId' in b && a.afterItemId === b.afterItemId
    : 'beforeItemId' in b && a.beforeItemId === b.beforeItemId;
}

/** What of a move is still restorable. The column is restorable while the item is still in the
 * column the move put it in; the place only while its neighbour is still the one the move gave it
 * (a rebalance renumbers keys but not neighbours). Null when neither is. */
export function movePieces(facts: {
  columnUnchanged: boolean;
  hadRank: boolean;
  rankUnchanged: boolean;
}): { column: boolean; rank: boolean; skipped: string[] } | null {
  const column = facts.columnUnchanged;
  const rank = facts.hadRank && facts.rankUnchanged;
  if (!column && !rank) return null;
  const skipped: string[] = [];
  if (!column) skipped.push('columnId');
  if (facts.hadRank && !rank) skipped.push('rank');
  return { column, rank, skipped };
}

/** Whether the events of an unarchive brought back exactly the children the plan promised (and the
 * root, which is not a child): the safety net behind `undo.itemUnarchive`, so an undo of a cascade
 * archive can never restore an item the cascade did not archive, or leave one of its children out.
 * Pure. */
export function restoredExactly(
  expected: ReadonlySet<string>,
  events: readonly Pick<NewEvent, 'type' | 'entityId'>[],
  rootId: string,
): boolean {
  const restored = new Set(
    events
      .filter((e) => e.type === 'item.unarchived' && e.entityId != null && e.entityId !== rootId)
      .map((e) => e.entityId as string),
  );
  return restored.size === expected.size && [...expected].every((id) => restored.has(id));
}

// ---------------------------------------------------------------------------------------------
// Builders: items
// ---------------------------------------------------------------------------------------------

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

async function itemOf(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<ItemRecord>> {
  const id = ev.entityId ?? ev.itemId;
  const item = id === null ? undefined : (await loadItems(tx, ctx.board.id, [id])).get(id);
  return item === undefined ? undoConflict('The item no longer exists.') : ok(item);
}

/** The ids of the descendants of an item that are not archived. Not locked. */
async function activeDescendants(tx: Tx, boardId: string, itemId: string): Promise<string[]> {
  const rows = await tx.query<{ id: string }>(
    `WITH RECURSIVE d AS (
       SELECT id, archived_at FROM items WHERE board_id = $1 AND parent_id = $2
       UNION
       SELECT i.id, i.archived_at FROM items i JOIN d ON i.parent_id = d.id WHERE i.board_id = $1
     ) SELECT id FROM d WHERE archived_at IS NULL`,
    [boardId, itemId],
  );
  return rows.map((r) => r.id);
}

/** `item.created`: archive the item. Child items that are still active block it. */
async function undoCreated(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  if (item.value.archived) return undoConflict('The item is already archived.');
  if ((await activeDescendants(tx, ctx.board.id, item.value.id)).length > 0) {
    return undoConflict('The item has child items now. Archive them first.');
  }
  return plan([
    {
      command: 'item.archive',
      input: { itemId: item.value.id, expectedVersion: item.value.version },
    },
  ]);
}

export const ITEM_UPDATE_FIELDS = [
  'title',
  'description',
  'criteria',
  'points',
  'priority',
  'labels',
  'parentId',
  'blockedReason',
] as const;

/** `item.updated`: replay `before` for the fields that still hold `after`. Criteria are replaced as
 * a list and keep their ids, so a removed criterion comes back with its old id. */
async function undoUpdated(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  const i = item.value;
  const { changes, skipped } = restorableFields(ITEM_UPDATE_FIELDS, ev.before, ev.after, {
    title: i.title,
    description: i.description,
    criteria: i.criteria,
    points: i.points,
    priority: i.priority,
    labels: i.labels,
    parentId: i.parentId,
    blockedReason: i.blockedReason,
  });
  if (Object.keys(changes).length === 0) {
    return undoConflict('Every field of this change was changed again, so nothing is restored.');
  }
  return plan(
    [{ command: 'item.update', input: { itemId: i.id, expectedVersion: i.version, changes } }],
    skipped,
  );
}

/** `item.criterionToggled`: tick or untick it again, if its state is still the one the event set. */
async function undoToggled(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  const criterionId = str(ev.extra.criterionId);
  const criterion = item.value.criteria.find((c) => c.id === criterionId);
  if (criterionId === null || criterion === undefined) {
    return undoConflict('The criterion was removed since.');
  }
  if (criterion.done !== ev.after.done || typeof ev.before.done !== 'boolean') {
    return undoConflict('The criterion was changed again since.');
  }
  return plan([
    {
      command: 'item.toggleCriterion',
      input: {
        itemId: item.value.id,
        expectedVersion: item.value.version,
        criterionId,
        done: ev.before.done,
      },
    },
  ]);
}

/** `item.assigned` (also to null): put the earlier assignee back, if the assignee is still the one
 * the event set. Whether the earlier assignee is still eligible is `item.assign`'s call. */
async function undoAssigned(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  const wasId = ev.before.assigneeId;
  if (wasId !== null && typeof wasId !== 'string')
    return undoConflict('This change has no earlier value.');
  if (item.value.assigneeId !== (ev.after.assigneeId ?? null)) {
    return undoConflict('The assignee was changed again since.');
  }
  return plan([
    {
      command: 'item.assign',
      input: { itemId: item.value.id, expectedVersion: item.value.version, assigneeId: wasId },
    },
  ]);
}

/** `item.moved`: put the item back by neighbour, never by the old rank key (a rebalance may have
 * renumbered the keys since). The column and the place are checked separately. */
async function undoMoved(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  const i = item.value;
  const beforeColumn = str(ev.before.columnId);
  if (beforeColumn === null) return undoConflict('This move has no earlier column.');
  const beforeAnchor = anchorOf(ev.before);
  const afterAnchor = anchorOf(ev.after);
  const hadRank = beforeAnchor !== null && afterAnchor !== null;
  const rankUnchanged =
    hadRank &&
    sameAnchor(await currentAnchor(tx, ctx.board.id, { id: i.id, rank: i.rank }), afterAnchor);
  const pieces = movePieces({
    columnUnchanged: i.columnId === ev.after.columnId,
    hadRank,
    rankUnchanged,
  });
  if (pieces === null) return undoConflict('The item was moved again since.');
  return plan(
    [
      {
        command: 'item.move',
        input: {
          itemId: i.id,
          expectedVersion: i.version,
          columnId: pieces.column ? beforeColumn : i.columnId,
          ...(pieces.rank && beforeAnchor !== null ? { position: beforeAnchor } : {}),
        },
      },
    ],
    pieces.skipped,
  );
}

/** `item.ranked`: put the item back next to its old neighbour. */
async function undoRanked(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  const i = item.value;
  const beforeAnchor = anchorOf(ev.before);
  const afterAnchor = anchorOf(ev.after);
  if (beforeAnchor === null) return undoConflict('This change has no earlier place.');
  if (!sameAnchor(await currentAnchor(tx, ctx.board.id, { id: i.id, rank: i.rank }), afterAnchor)) {
    return undoConflict('The item was moved again since.');
  }
  return plan([
    {
      command: 'item.rank',
      input: { itemId: i.id, expectedVersion: i.version, position: beforeAnchor },
    },
  ]);
}

/** `item.sprintSet`: put the earlier sprint back, if the sprint is still the one the event set. */
async function undoSprintSet(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  const was = ev.before.sprintId ?? null;
  if (was !== null && typeof was !== 'string')
    return undoConflict('This change has no earlier sprint.');
  if (item.value.sprintId !== (ev.after.sprintId ?? null)) {
    return undoConflict('The item was moved to another sprint since.');
  }
  return plan([
    {
      command: 'item.setSprint',
      input: { itemId: item.value.id, expectedVersion: item.value.version, sprintId: was },
    },
  ]);
}

/** The own events of the children a cascade archive or unarchive took along (`extra.viaParentId` is
 * the root, the root's event carries `childCount`), by child item id. Empty for any other event. */
export async function cascadeChildren(
  tx: Tx,
  boardId: string,
  ev: StoredEvent,
): Promise<ReadonlyMap<string, number>> {
  const isCascadeRoot =
    (ev.type === 'item.archived' || ev.type === 'item.unarchived') &&
    Number(ev.extra.childCount ?? 0) > 0 &&
    ev.entityId !== null;
  if (!isCascadeRoot) return new Map();
  const rows = await tx.query<{ id: string; item_id: string }>(
    `SELECT id::text AS id, item_id::text AS item_id FROM events e
      WHERE e.board_id = $1 AND e.command_id = $2 AND e.type = $3
        AND e.payload #>> '{extra,viaParentId}' = $4 AND e.item_id IS NOT NULL`,
    [boardId, ev.commandId, ev.type, ev.entityId],
  );
  return new Map(rows.map((r) => [r.item_id, Number(r.id)]));
}

/** Of `ids`, those that are archived now. Not locked (the board lock is held; `loadItems` locks the
 * rows when the step runs). */
async function archivedAmong(tx: Tx, boardId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx.query<{ id: string }>(
    `SELECT id::text AS id FROM items
      WHERE board_id = $1 AND id = ANY($2::uuid[]) AND archived_at IS NOT NULL ORDER BY id`,
    [boardId, ids],
  );
  return rows.map((r) => r.id);
}

/** `item.archived`: unarchive. The event of the item that took its children along (`childCount`)
 * brings back exactly the children that cascade archived (`covers`, from its own child events) and
 * are still archived: never a child found by comparing `command_id`s, which an earlier reversal of
 * the same `undo.run` can make look alike. A child's own event brings back the child. */
async function undoArchived(
  tx: Tx,
  ctx: RunContext,
  ev: StoredEvent,
  covers: ReadonlyMap<string, number>,
): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  if (!item.value.archived) return undoConflict('The item is not archived any more.');
  const ref = { itemId: item.value.id, expectedVersion: item.value.version };
  if (Number(ev.extra.childCount ?? 0) === 0)
    return plan([{ command: 'item.unarchive', input: ref }]);
  const childIds = await archivedAmong(tx, ctx.board.id, [...covers.keys()]);
  return plan(
    [{ command: 'undo.itemUnarchive', input: { ...ref, childIds } }],
    [],
    new Set(childIds),
  );
}

/** `item.unarchived`: archive again. Children that came back with it (same command) go with it;
 * other active child items block the undo. */
async function undoUnarchived(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const item = await itemOf(tx, ctx, ev);
  if (!item.ok) return item;
  if (item.value.archived) return undoConflict('The item is archived already.');
  const active = await activeDescendants(tx, ctx.board.id, item.value.id);
  const withChildren = Number(ev.extra.childCount ?? 0) > 0;
  if (active.length > 0) {
    const together = withChildren
      ? new Set(
          (
            await tx.query<{ item_id: string }>(
              `SELECT item_id FROM events
                WHERE board_id = $1 AND command_id = $2 AND type = 'item.unarchived'
                  AND payload #>> '{extra,viaParentId}' = $3`,
              [ctx.board.id, ev.commandId, item.value.id],
            )
          ).map((r) => r.item_id),
        )
      : new Set<string>();
    if (active.some((id) => !together.has(id))) {
      return undoConflict('The item has child items now. Archive them first.');
    }
  }
  return plan([
    {
      command: 'item.archive',
      input: {
        itemId: item.value.id,
        expectedVersion: item.value.version,
        ...(active.length > 0 ? { archiveChildren: true } : {}),
      },
    },
  ]);
}

/** `item.linked`: remove the link. */
async function undoLinked(tx: Tx, ctx: RunContext, ev: StoredEvent): Promise<Result<UndoPlan>> {
  const linkId = str(ev.after.linkId);
  const rows =
    linkId === null
      ? []
      : await tx.query<{ removed: boolean }>(
          `SELECT removed_at IS NOT NULL AS removed FROM item_links WHERE board_id = $1 AND id = $2`,
          [ctx.board.id, linkId],
        );
  if (linkId === null || rows[0] === undefined) return undoConflict('The link no longer exists.');
  if (rows[0].removed) return undoConflict('The link was removed already.');
  return plan([{ command: 'item.unlink', input: { linkId } }]);
}

/** `item.unlinked`: link the pair again (a new link row). The link rules decide whether that is
 * still allowed, so an archived end is reported as a conflict. */
function undoUnlinked(ev: StoredEvent): Result<UndoPlan> {
  const { fromItemId, toItemId, type } = ev.before;
  if (typeof fromItemId !== 'string' || typeof toItemId !== 'string' || typeof type !== 'string') {
    return undoConflict('This change has no earlier link.');
  }
  return plan([{ command: 'item.link', input: { fromItemId, toItemId, type } }]);
}

// ---------------------------------------------------------------------------------------------
// Builders: comments, sprints
// ---------------------------------------------------------------------------------------------

function commentStep(command: string, ev: StoredEvent, extra: Rec = {}): Result<UndoPlan> {
  if (ev.entityId === null) return undoConflict('The comment no longer exists.');
  return plan([{ command, input: { commentId: ev.entityId, ...extra } }]);
}

function memoryStep(command: string, ev: StoredEvent): Result<UndoPlan> {
  if (ev.entityId === null) return undoConflict('The memory note no longer exists.');
  return plan([{ command, input: { memoryId: ev.entityId } }]);
}

export const SPRINT_UPDATE_FIELDS = ['name', 'goal', 'startDate', 'endDate', 'notes'] as const;

/** `sprint.created`: take the planned sprint's items out, then archive it. */
async function undoSprintCreated(
  tx: Tx,
  ctx: RunContext,
  ev: StoredEvent,
): Promise<Result<UndoPlan>> {
  const sprint = ev.entityId === null ? null : await loadSprint(tx, ctx.board.id, ev.entityId);
  if (sprint === null || !sprint.ok) return undoConflict('The sprint was removed already.');
  if (sprint.value.state !== 'planned') {
    return undoConflict('The sprint was started. Undo its start first.');
  }
  const rows = await tx.query<{ id: string; number: number }>(
    `SELECT id, number FROM items
      WHERE board_id = $1 AND sprint_id = $2 AND archived_at IS NULL ORDER BY id`,
    [ctx.board.id, sprint.value.id],
  );
  // Locked in id order, undone in item order.
  const ids = [...rows].sort((a, b) => a.number - b.number);
  const items = await loadItems(
    tx,
    ctx.board.id,
    ids.map((r) => r.id),
  );
  return plan([
    ...ids.flatMap((r) => {
      const item = items.get(r.id);
      return item === undefined
        ? []
        : [
            {
              command: 'item.setSprint',
              input: { itemId: item.id, expectedVersion: item.version, sprintId: null },
            },
          ];
    }),
    { command: 'undo.sprintArchive', input: { sprintId: sprint.value.id } },
  ]);
}

/** `sprint.updated`: replay `before` for the fields that still hold `after` (dates go through the
 * same overlap check as `sprint.update`). */
async function undoSprintUpdated(
  tx: Tx,
  ctx: RunContext,
  ev: StoredEvent,
): Promise<Result<UndoPlan>> {
  const sprint = ev.entityId === null ? null : await loadSprint(tx, ctx.board.id, ev.entityId);
  if (sprint === null || !sprint.ok) return undoConflict('The sprint was removed.');
  const s = sprint.value;
  const { changes, skipped } = restorableFields(SPRINT_UPDATE_FIELDS, ev.before, ev.after, {
    name: s.name,
    goal: s.goal,
    startDate: s.startDate,
    endDate: s.endDate,
    notes: s.notes,
  });
  if (Object.keys(changes).length === 0) {
    return undoConflict('Every field of this change was changed again, so nothing is restored.');
  }
  return plan(
    [
      {
        command: 'sprint.update',
        input: { sprintId: s.id, expectedVersion: s.version, ...changes },
      },
    ],
    skipped,
  );
}

/** `sprint.capacitySet`: restore the stored `before` values (a created row goes back to 0 days off
 * and focus 0.8) without the working-day validation of `sprint.setCapacity`. */
function undoCapacity(ev: StoredEvent): Result<UndoPlan> {
  const userId = str(ev.extra.userId);
  const { daysOff, focusFactor } = ev.before;
  const expected = ev.after;
  if (
    ev.entityId === null ||
    userId === null ||
    typeof daysOff !== 'number' ||
    typeof focusFactor !== 'number' ||
    typeof expected.daysOff !== 'number' ||
    typeof expected.focusFactor !== 'number'
  ) {
    return undoConflict('This change has no earlier capacity.');
  }
  return plan([
    {
      command: 'undo.capacityRestore',
      input: {
        sprintId: ev.entityId,
        userId,
        daysOff,
        focusFactor,
        expectedDaysOff: expected.daysOff,
        expectedFocusFactor: expected.focusFactor,
      },
    },
  ]);
}

/** Builds the undo of a stored event, or an `undo_conflict` that says why there is none. The event
 * is already known to be undoable and not undone. `covers` is `cascadeChildren` of the event. */
export async function planUndo(
  tx: Tx,
  ctx: RunContext,
  ev: StoredEvent,
  covers: ReadonlyMap<string, number>,
): Promise<Result<UndoPlan>> {
  switch (ev.type) {
    case 'item.created':
      return undoCreated(tx, ctx, ev);
    case 'item.updated':
      return undoUpdated(tx, ctx, ev);
    case 'item.criterionToggled':
      return undoToggled(tx, ctx, ev);
    case 'item.assigned':
      return undoAssigned(tx, ctx, ev);
    case 'item.moved':
      return undoMoved(tx, ctx, ev);
    case 'item.ranked':
      return undoRanked(tx, ctx, ev);
    case 'item.sprintSet':
      return undoSprintSet(tx, ctx, ev);
    case 'item.archived':
      return undoArchived(tx, ctx, ev, covers);
    case 'item.unarchived':
      return undoUnarchived(tx, ctx, ev);
    case 'item.linked':
      return undoLinked(tx, ctx, ev);
    case 'item.unlinked':
      return undoUnlinked(ev);
    case 'comment.added':
      return commentStep('undo.commentArchive', ev);
    case 'comment.edited':
      return commentStep('undo.commentEdit', ev, {
        body: ev.before.body,
        expectedBody: ev.after.body,
      });
    case 'comment.archived':
      return commentStep('undo.commentRestore', ev);
    case 'comment.unarchived':
      return commentStep('undo.commentArchive', ev);
    case 'memory.added':
    case 'memory.unarchived':
      return memoryStep('undo.memoryArchive', ev);
    case 'memory.archived':
      return memoryStep('undo.memoryRestore', ev);
    case 'sprint.created':
      return undoSprintCreated(tx, ctx, ev);
    case 'sprint.updated':
      return undoSprintUpdated(tx, ctx, ev);
    case 'sprint.capacitySet':
      return undoCapacity(ev);
    case 'sprint.started':
      return plan([{ command: 'undo.startRevert', input: { eventId: ev.id } }]);
    case 'sprint.completed': {
      const created = str(ev.extra.createdSprintId);
      return plan([
        { command: 'undo.completeRevert', input: { eventId: ev.id } },
        ...(created === null
          ? []
          : [{ command: 'undo.sprintArchive', input: { sprintId: created, ifEmpty: true } }]),
      ]);
    }
    case 'sprint.archived':
      return plan([{ command: 'undo.sprintRestore', input: { sprintId: ev.entityId } }]);
    case 'sprint.unarchived':
      return plan([{ command: 'undo.sprintArchive', input: { sprintId: ev.entityId } }]);
    default:
      return undoConflict('This kind of change cannot be undone.');
  }
}

/** The users an undo of `ev` will touch: today only the earlier assignee of `item.assigned`, whom
 * `item.assign` reads from the locked users. Named up front so the pipeline locks them. */
export function usersOf(ev: Pick<StoredEvent, 'type' | 'before'>): string[] {
  const id = ev.type === 'item.assigned' ? ev.before.assigneeId : null;
  return typeof id === 'string' ? [id] : [];
}
