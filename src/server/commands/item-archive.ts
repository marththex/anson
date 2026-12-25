import type { AutonomyActionType } from '../../shared/autonomy.js';
import { itemArchiveInput, itemUnarchiveInput } from '../../shared/commands/items.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { validateArchiveTransition } from '../domain/rules.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import {
  compareByNumber,
  itemNotFound,
  itemProposalTarget,
  itemVersion,
  loadItems,
} from './items.js';
import type { ItemRecord } from './items.js';
import { itemSnap } from './snap.js';
import type { CommandRun, NewEvent, RunContext } from './types.js';

export interface ArchiveState {
  item: ItemRecord;
  /** Ids of the descendants archived by the same command as `item` (the latest `item.archived`
   * event of each has the same `command_id`). Only filled for an archived item. */
  withParent: ReadonlySet<string>;
  /** Every descendant (children, their children, ...), archived or not, locked with the item. */
  descendants: ItemRecord[];
}

/** The ids of every descendant of an item through `parent_id`. `UNION` (not `UNION ALL`) keeps the
 * walk finite whatever the data. Not locked: `loadItems` locks them next, in id order. */
async function descendantIds(tx: Tx, boardId: string, itemId: string): Promise<string[]> {
  const rows = await tx.query<{ id: string }>(
    `WITH RECURSIVE d AS (
       SELECT id FROM items WHERE board_id = $1 AND parent_id = $2
       UNION
       SELECT i.id FROM items i JOIN d ON i.parent_id = d.id WHERE i.board_id = $1
     ) SELECT id FROM d`,
    [boardId, itemId],
  );
  return rows.map((r) => r.id);
}

/** Of `ids` (archived descendants), those whose latest `item.archived` event came from the same
 * command as the parent's: they went with it, so unarchiving the parent with its children brings
 * back only them. A child archived on its own, before or after, has another `command_id` and
 * stays archived. (An equal `archived_at` would not tell two commands of the same millisecond
 * apart.) */
async function archivedTogether(
  tx: Tx,
  boardId: string,
  parentId: string,
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.query<{ item_id: string; command_id: string }>(
    `SELECT DISTINCT ON (item_id) item_id, command_id FROM events
      WHERE board_id = $1 AND type = 'item.archived' AND item_id = ANY($2::uuid[])
      ORDER BY item_id, id DESC`,
    [boardId, [parentId, ...ids]],
  );
  const parent = rows.find((r) => r.item_id === parentId)?.command_id;
  if (parent === undefined) return new Set();
  return new Set(rows.filter((r) => r.command_id === parent).map((r) => r.item_id));
}

/** The item with its descendants, locked. `together` names the descendants that went with the item
 * when it was archived (an undo knows them from the original cascade's own events); without it they
 * are derived from the events, by the `command_id` of the latest archive of each. */
export async function loadFamily(
  tx: Tx,
  boardId: string,
  itemId: string,
  together?: ReadonlySet<string>,
): Promise<Result<ArchiveState>> {
  const ids = await descendantIds(tx, boardId, itemId);
  const items = await loadItems(tx, boardId, [itemId, ...ids]);
  const item = items.get(itemId);
  if (item === undefined) return itemNotFound();
  const descendants = ids
    .map((id) => items.get(id))
    .filter((i): i is ItemRecord => i !== undefined)
    .sort(compareByNumber);
  const archivedKids = descendants.filter((d) => d.archived).map((d) => d.id);
  const withParent = !item.archived
    ? new Set<string>()
    : together !== undefined
      ? new Set(archivedKids.filter((id) => together.has(id)))
      : await archivedTogether(tx, boardId, item.id, archivedKids);
  return ok({ item, descendants, withParent });
}

/** The items a request archives or unarchives: the item, then (with `archiveChildren`) the
 * descendants that are in the opposite state, in item order. */
const affected = (state: ArchiveState, withChildren: boolean, archiving: boolean): ItemRecord[] => [
  state.item,
  ...(withChildren
    ? state.descendants.filter((d) => (archiving ? !d.archived : state.withParent.has(d.id)))
    : []),
];

/** The scope-change marker: an item of the active sprint leaves (archive) or rejoins (unarchive)
 * the sprint's scope. */
const scopeChange = (item: ItemRecord, direction: 'added' | 'removed') =>
  item.sprintState === 'active' && item.sprintId !== null
    ? { scopeChange: { sprintId: item.sprintId, direction } }
    : {};

/** Archives or unarchives `items` (one UPDATE, `version + 1` each) and builds their events: the
 * requested item first, then its descendants in item order. */
async function setArchived(
  tx: Tx,
  boardId: string,
  items: readonly ItemRecord[],
  archiving: boolean,
  now: Date,
  root: ItemRecord,
): Promise<{ versions: Map<string, number>; events: NewEvent[] }> {
  const rows = await tx.query<{ id: string; version: number }>(
    `UPDATE items SET archived_at = $3, updated_at = $4, version = version + 1
      WHERE board_id = $1 AND id = ANY($2::uuid[]) RETURNING id, version`,
    [boardId, items.map((i) => i.id), archiving ? now : null, now],
  );
  const versions = new Map(rows.map((r) => [r.id, r.version]));
  const childCount = items.length - 1;
  const events: NewEvent[] = items.map((item) => {
    const version = versions.get(item.id);
    if (version === undefined) throw new Error('archive update returned no row');
    const extra = {
      ...(item.id === root.id ? (childCount > 0 ? { childCount } : {}) : { viaParentId: root.id }),
      ...scopeChange(item, archiving ? 'removed' : 'added'),
    };
    return {
      entityType: 'item',
      entityId: item.id,
      // A scope change is filed under the active sprint, like `item.sprintSet`.
      ...(extra.scopeChange === undefined ? {} : { sprintId: extra.scopeChange.sprintId }),
      entityVersion: version,
      type: archiving ? 'item.archived' : 'item.unarchived',
      undoable: true,
      payload: {
        before: { archived: !archiving },
        after: { archived: archiving },
        snap: itemSnap({
          group: item.group,
          points: item.points,
          sprintId: item.sprintId,
          archived: archiving,
          columnId: item.columnId,
        }),
        ...(Object.keys(extra).length === 0 ? {} : { extra }),
      },
    };
  });
  return { versions, events };
}

/**
 * Brings back an archived item and, with `withChildren`, the descendants in `state.withParent`, in
 * one UPDATE with one event each. Shared by `item.unarchive` and the undo of a cascade archive
 * (`undo.itemUnarchive`), which differ only in how `withParent` was decided.
 */
export async function unarchiveFamily(
  tx: Tx,
  ctx: RunContext,
  state: ArchiveState,
  withChildren: boolean,
): Promise<Result<CommandRun<{ itemId: string; version: number; unarchivedChildIds: string[] }>>> {
  const allowed = validateArchiveTransition(state.item.archived, 'unarchive');
  if (!allowed.ok) return allowed;
  const items = affected(state, withChildren, false);
  const { versions, events } = await setArchived(
    tx,
    ctx.board.id,
    items,
    false,
    ctx.now,
    state.item,
  );
  return ok({
    value: {
      itemId: state.item.id,
      version: versions.get(state.item.id) ?? state.item.version + 1,
      unarchivedChildIds: items.slice(1).map((i) => i.id),
    },
    events,
  });
}

/**
 * Archives an item (REQ-ITM-08): `archived_at` is set, nothing is deleted. An item with active
 * descendants (an Epic with stories, a story with tasks, at any depth) is `invalid_state` (409)
 * unless `archiveChildren` is true: then the active descendants are archived in the same
 * transaction, each with its own version bump and `item.archived` event (`extra.viaParentId`); the
 * requested item's event carries `extra.childCount`. Already archived is `invalid_state`. All the
 * rows are locked in id order. Events are `undoable`; for an item of the active sprint the event
 * also carries `extra.scopeChange` (`removed`). Autonomy: `archive_item`, plus
 * `change_scope_active` when any archived item is in the active sprint.
 *
 * The value is `{itemId, version, archivedChildIds}`.
 */
export const itemArchive = defineCommand({
  name: 'item.archive',
  input: itemArchiveInput,
  minRole: 'member',
  ansonAllowed: true,
  proposalTarget: (_input, state: ArchiveState) => itemProposalTarget(state),
  preview: () => fieldDiffs([['archived', false, true]]),
  actionTypes: (input, state: ArchiveState): AutonomyActionType[] => [
    'archive_item',
    ...(affected(state, input.archiveChildren === true, true).some(
      (i) => i.sprintState === 'active',
    )
      ? (['change_scope_active'] as const)
      : []),
  ],
  // A quote must name every item the call archives (the children too, with archiveChildren).
  approvalTarget: (input, state: ArchiveState) => ({
    kind: 'items',
    keys: affected(state, input.archiveChildren === true, true).map((i) => i.key),
    keywords: ['archive', 'remove', 'close'],
  }),
  load: (tx, ctx, input) => loadFamily(tx, ctx.board.id, input.itemId),
  versionOf: itemVersion,
  async run(tx, ctx, input, state) {
    const allowed = validateArchiveTransition(state.item.archived, 'archive');
    if (!allowed.ok) return allowed;
    const active = state.descendants.filter((d) => !d.archived);
    if (active.length > 0 && input.archiveChildren !== true) {
      return err(
        commandError(
          'invalid_state',
          `This item has ${active.length} active child item${active.length === 1 ? '' : 's'}. Archive them too with archiveChildren.`,
          { fields: [{ path: 'archiveChildren', message: 'required when the item has children' }] },
        ),
      );
    }
    const items = affected(state, input.archiveChildren === true, true);
    const { versions, events } = await setArchived(
      tx,
      ctx.board.id,
      items,
      true,
      ctx.now,
      state.item,
    );
    return ok({
      value: {
        itemId: state.item.id,
        version: versions.get(state.item.id) ?? state.item.version + 1,
        archivedChildIds: items.slice(1).map((i) => i.id),
      },
      events,
    });
  },
});

/**
 * Brings an archived item back (REQ-ITM-08#2): `archived_at` is cleared and history is unbroken.
 * Not archived is `invalid_state`. With `archiveChildren: true` the descendants archived together
 * with it (same command) come back too, in the same transaction with their own events
 * (`extra.viaParentId`); a child archived on its own, before or after, stays archived. Without the
 * flag only the item comes back.
 * An archived parent does not block it, so an undo that replays children before their parent works.
 * Autonomy: `edit_fields`, plus `change_scope_active` when an unarchived item's sprint is active.
 *
 * The value is `{itemId, version, unarchivedChildIds}`.
 */
export const itemUnarchive = defineCommand({
  name: 'item.unarchive',
  input: itemUnarchiveInput,
  minRole: 'member',
  ansonAllowed: true,
  proposalTarget: (_input, state: ArchiveState) => itemProposalTarget(state),
  preview: () => fieldDiffs([['archived', true, false]]),
  actionTypes: (input, state: ArchiveState): AutonomyActionType[] => [
    'edit_fields',
    ...(affected(state, input.archiveChildren === true, false).some(
      (i) => i.sprintState === 'active',
    )
      ? (['change_scope_active'] as const)
      : []),
  ],
  // No quote path: none of the keywords means "bring back" (the scope keywords would approve it
  // as "add DEMO-4"), so an unarchive that asks (an item of the active sprint) is a proposal.
  load: (tx, ctx, input) => loadFamily(tx, ctx.board.id, input.itemId),
  versionOf: itemVersion,
  run: (tx, ctx, input, state) => unarchiveFamily(tx, ctx, state, input.archiveChildren === true),
});
