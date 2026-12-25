import { randomUUID } from 'node:crypto';
import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { ItemTypeName, StatusGroupName } from '../../shared/commands/common.js';
import {
  itemAssignInput,
  itemCreateInput,
  itemToggleCriterionInput,
  itemUpdateInput,
} from '../../shared/commands/items.js';
import type { ItemCreateInput } from '../../shared/commands/items.js';
import { commandError } from '../../shared/errors.js';
import { compareRanked } from '../../shared/rank.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { itemKey } from '../domain/keys.js';
import { doneAtChange, validateParent } from '../domain/rules.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import { placeRank, ranksRebalancedEvent } from './rebalance.js';
import type { PlacedRank, RankTarget } from './rebalance.js';
import { itemSnap } from './snap.js';
import type {
  ApprovalDestination,
  FieldDiff,
  NewEvent,
  ProposalTarget,
  RunContext,
} from './types.js';

/** An acceptance criterion as stored in `items.criteria`. */
export interface StoredCriterion {
  id: string;
  text: string;
  done: boolean;
}

/** An item row with the facts its commands need: the status group of its column and the state of
 * its sprint. */
export interface ItemRecord {
  id: string;
  type: ItemTypeName;
  key: string;
  title: string;
  description: string;
  criteria: StoredCriterion[];
  points: number | null;
  priority: string;
  assigneeId: string | null;
  labels: string[];
  sprintId: string | null;
  parentId: string | null;
  columnId: string;
  rank: string;
  blockedReason: string | null;
  archived: boolean;
  version: number;
  group: StatusGroupName;
  sprintState: string | null;
}

interface ItemSqlRow {
  id: string;
  type: ItemTypeName;
  key: string;
  title: string;
  description: string;
  criteria: StoredCriterion[];
  points: string | null;
  priority: string;
  assignee_id: string | null;
  labels: string[];
  sprint_id: string | null;
  parent_id: string | null;
  column_id: string;
  rank: string;
  blocked_reason: string | null;
  archived: boolean;
  version: number;
  status_group: StatusGroupName;
  sprint_state: string | null;
}

const toRecord = (r: ItemSqlRow): ItemRecord => ({
  id: r.id,
  type: r.type,
  key: r.key,
  title: r.title,
  description: r.description,
  criteria: r.criteria,
  points: r.points === null ? null : Number(r.points),
  priority: r.priority,
  assigneeId: r.assignee_id,
  labels: r.labels,
  sprintId: r.sprint_id,
  parentId: r.parent_id,
  columnId: r.column_id,
  rank: r.rank,
  blockedReason: r.blocked_reason,
  archived: r.archived,
  version: r.version,
  group: r.status_group,
  sprintState: r.sprint_state,
});

/** Loads and locks (`FOR NO KEY UPDATE`, id order, the fixed order of design 4.2) the items of
 * this board with the given ids. An id of another board is simply absent from the result. A sprint
 * with `archived_at` set counts as no sprint: `sprintId` is null and `sprintState` is null (every
 * read of an item's sprint must do the same, so an archived sprint never shows up). */
export async function loadItems(
  tx: Tx,
  boardId: string,
  ids: readonly string[],
): Promise<Map<string, ItemRecord>> {
  const unique = [...new Set(ids)];
  const rows = await tx.query<ItemSqlRow>(
    `SELECT i.id, i.type, i.key, i.title, i.description, i.criteria, i.points::text AS points,
            i.priority, i.assignee_id, i.labels,
            CASE WHEN s.id IS NULL THEN NULL ELSE i.sprint_id END AS sprint_id,
            i.parent_id, i.column_id, i.rank,
            i.blocked_reason, i.archived_at IS NOT NULL AS archived, i.version,
            c.status_group, s.state AS sprint_state
       FROM items i
       JOIN columns c ON c.board_id = i.board_id AND c.id = i.column_id
       LEFT JOIN sprints s
         ON s.board_id = i.board_id AND s.id = i.sprint_id AND s.archived_at IS NULL
      WHERE i.board_id = $1 AND i.id = ANY($2::uuid[])
      ORDER BY i.id
        FOR NO KEY UPDATE OF i`,
    [boardId, unique],
  );
  return new Map(rows.map((r) => [r.id, toRecord(r)]));
}

/** Orders items by their number (the digits of the key, `DEMO-12`): the order in which commands emit
 * one event per item, so the same data gives the same event ids. Lock order stays by id. */
export const compareByNumber = (a: { key: string }, b: { key: string }): number =>
  Number(a.key.slice(a.key.lastIndexOf('-') + 1)) - Number(b.key.slice(b.key.lastIndexOf('-') + 1));

/** What a version conflict sends back: the item's current editable fields and version. */
export const itemView = (i: ItemRecord): Record<string, unknown> => ({
  id: i.id,
  key: i.key,
  title: i.title,
  description: i.description,
  criteria: i.criteria,
  points: i.points,
  priority: i.priority,
  assigneeId: i.assigneeId,
  labels: i.labels,
  sprintId: i.sprintId,
  parentId: i.parentId,
  columnId: i.columnId,
  blockedReason: i.blockedReason,
  archived: i.archived,
  version: i.version,
});

export const itemNotFound = (): Result<never> => err(commandError('not_found', 'Item not found.'));

export const fieldError = (path: string, message: string): Result<never> =>
  err(commandError('validation_failed', 'Invalid input.', { fields: [{ path, message }] }));

/** Constraints the item commands may hit when a referenced row is not what it seemed. The
 * commands check every reference first, so these are a second line of defence. */
export const ITEM_CONSTRAINT_ERRORS = {
  items_parent_fkey: 'invalid_parent',
  items_sprint_fkey: 'invalid_parent',
  items_column_fkey: 'invalid_parent',
} as const;

/** An assignee must be an active human who is a live Owner or Member of this board (a Viewer is
 * read-only, REQ-ITM-02.5 and the glossary); Anson never is one.
 * The user row is locked by the pipeline (`lockUserIds`) and read from `ctx.users`. Every fault
 * is the same `validation_failed` on `path`, so the answer does not tell a stranger which ids are
 * users. */
async function checkAssignee(
  tx: Tx,
  ctx: RunContext,
  assigneeId: string,
  path: string,
): Promise<Result<void>> {
  const user = ctx.users.get(assigneeId);
  if (user === undefined || user.kind !== 'human' || !user.isActive) {
    return fieldError(path, 'must be an active member of this board');
  }
  const rows = await tx.query<{ user_id: string }>(
    `SELECT user_id FROM board_members
      WHERE board_id = $1 AND user_id = $2 AND removed_at IS NULL
        AND role IN ('owner', 'member')`,
    [ctx.board.id, assigneeId],
  );
  return rows.length === 0
    ? fieldError(path, 'must be an active member of this board')
    : ok(undefined);
}

/**
 * The names the approval quote may call the new assignee (display name, username, `@username`),
 * and those of the board's other members, so a name two people share can never confirm (the
 * assignee's user row is already locked by the pipeline). Null when the user is no active human
 * member of the board: such a call is refused later and has no quote path.
 */
async function assigneeNames(
  tx: Tx,
  boardId: string,
  assigneeId: string,
): Promise<ApprovalDestination | null> {
  const rows = await tx.query<{ id: string; username: string; display_name: string }>(
    `SELECT u.id::text AS id, u.username, u.display_name
       FROM users u JOIN board_members m ON m.user_id = u.id
      WHERE m.board_id = $1 AND m.removed_at IS NULL AND m.role IN ('owner', 'member')
        AND u.kind = 'human' AND u.is_active`,
    [boardId],
  );
  const assignee = rows.find((r) => r.id === assigneeId);
  if (assignee === undefined) return null;
  const namesOf = (r: { username: string; display_name: string }): string[] => [
    r.display_name,
    r.username,
    `@${r.username}`,
  ];
  return {
    names: namesOf(assignee),
    others: rows.filter((r) => r.id !== assigneeId).flatMap(namesOf),
    userId: assigneeId,
  };
}

/** Keeps the first of each label: labels are a set. */
const dedupe = (labels: readonly string[]): string[] => [...new Set(labels)];

/** The values of an item's fields under the names its events and previews use. */
export const itemFieldValues = (i: ItemRecord): Record<string, unknown> => ({
  title: i.title,
  description: i.description,
  criteria: i.criteria,
  points: i.points,
  priority: i.priority,
  labels: i.labels,
  parentId: i.parentId,
  blockedReason: i.blockedReason,
  assigneeId: i.assigneeId,
  columnId: i.columnId,
  sprintId: i.sprintId,
  rank: i.rank,
  archived: i.archived,
});

/** What a proposal on one item is based on: the item and its version now. */
export const itemProposalTarget = (state: { item: ItemRecord }): ProposalTarget => ({
  itemId: state.item.id,
  itemKey: state.item.key,
  version: state.item.version,
});

/** The preview of a command that sets some of an item's fields: each named field from the item's
 * value to the one given. */
export function itemFieldPreview(item: ItemRecord, to: Record<string, unknown>): FieldDiff[] {
  const now = itemFieldValues(item);
  return fieldDiffs(Object.entries(to).map(([field, value]) => [field, now[field] ?? null, value]));
}

/** A key for comparing criteria lists regardless of the key order `jsonb` gives back. */
const criteriaKey = (list: readonly StoredCriterion[]): string =>
  JSON.stringify(list.map((c) => [c.id, c.text, c.done]));

const sameArray = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** Turns the criteria of a request into the stored list. An entry with an id keeps it, any uuid
 * that is unique within the list: an id the item no longer has is accepted, so an undo that replays
 * `payload.before` can restore a removed criterion with its old id. An entry without an id gets a
 * new one. An omitted `done` keeps the state of the criterion with that id in `current` (false for a
 * new or restored one), so an edit of the text never silently unticks it. `current` is empty on
 * create. */
function resolveCriteria(
  given: readonly { id?: string | undefined; text: string; done?: boolean | undefined }[],
  current: readonly StoredCriterion[],
  path: string,
): Result<StoredCriterion[]> {
  const doneNow = new Map(current.map((c) => [c.id, c.done]));
  const seen = new Set<string>();
  const out: StoredCriterion[] = [];
  for (const [i, c] of given.entries()) {
    let id = c.id;
    if (id !== undefined) {
      if (seen.has(id)) return fieldError(`${path}.${i}.id`, 'appears twice');
    } else {
      id = randomUUID();
    }
    seen.add(id);
    out.push({ id, text: c.text, done: c.done ?? doneNow.get(id) ?? false });
  }
  return ok(out);
}

// ---------------------------------------------------------------------------------------------
// item.create
// ---------------------------------------------------------------------------------------------

interface CreateState {
  column: { id: string; group: StatusGroupName };
  sprint: { id: string; state: string } | null;
  parent: ItemRecord | null;
  anchor: ItemRecord | null;
}

/** The rank of a new item: last in the board, or next to `anchor`, by the same `placeRank` that
 * moves use. Ranks are one board-wide order (design 3.4), so "after X" is between X and the item
 * that follows X in the whole board. If the neighbours hold equal keys, or the new key would pass
 * 64 characters (400 inserts at one anchor do), the board is renumbered first and the number of
 * items touched comes back for the `board.ranksRebalanced` event. */
async function newItemRank(
  tx: Tx,
  boardId: string,
  input: ItemCreateInput,
  anchor: ItemRecord | null,
): Promise<PlacedRank> {
  const target: RankTarget =
    anchor === null || input.position === undefined
      ? { kind: 'end' }
      : { kind: input.position.beforeItemId === undefined ? 'after' : 'before', itemId: anchor.id };
  const placed = await placeRank(tx, boardId, target, null);
  if (placed === null) throw new Error('a new item cannot already be in place');
  return placed;
}

/**
 * Creates an item (REQ-ITM-01, 02). The number comes from `board_state.next_item_number` under the
 * board lock, so two parallel creates never share one and a key is never reused (counters only go
 * up, and the counter never touches `boards.version`). It lands in `columnId`, else the first
 * active To Do column, last in the board's rank order unless `position` names a neighbour. An
 * item created straight into a Done column gets `done_at`.
 *
 * Errors: `not_found` for a column, sprint, parent or position item that is not on this board (or
 * an archived column or sprint); `invalid_parent` for a parent of the wrong type or an archived
 * parent; `invalid_state` for a completed sprint; `validation_failed` on `assigneeId` for anyone
 * who is not an active, non-Anson member.
 */
export const itemCreate = defineCommand({
  name: 'item.create',
  input: itemCreateInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: [],
    groups: [{ name: 'type and title', keys: ['type', 'title'], required: true }],
  },
  preview: (input) =>
    fieldDiffs(Object.entries(input).map(([field, value]) => [field, null, value])),
  versionOf: null,
  lockUserIds: (input) => (input.assigneeId === undefined ? [] : [input.assigneeId]),
  constraintErrors: ITEM_CONSTRAINT_ERRORS,
  actionTypes: (input, state: CreateState): AutonomyActionType[] => [
    input.type === 'task' ? 'create_task' : 'draft_story',
    ...(state.sprint?.state === 'active' ? (['change_scope_active'] as const) : []),
  ],
  async load(tx, ctx, input): Promise<Result<CreateState>> {
    const boardId = ctx.board.id;
    // Sprint first, then items in id order (design 4.2).
    let sprint: CreateState['sprint'] = null;
    if (input.sprintId !== undefined) {
      const rows = await tx.query<{ id: string; state: string }>(
        `SELECT id, state FROM sprints
          WHERE board_id = $1 AND id = $2 AND archived_at IS NULL FOR NO KEY UPDATE`,
        [boardId, input.sprintId],
      );
      sprint = rows[0] ?? null;
      if (sprint === null) return err(commandError('not_found', 'Sprint not found.'));
    }
    const wanted = [input.parentId, input.position?.afterItemId, input.position?.beforeItemId];
    const items = await loadItems(
      tx,
      boardId,
      wanted.filter((id): id is string => id !== undefined),
    );
    const parent = input.parentId === undefined ? null : (items.get(input.parentId) ?? null);
    if (input.parentId !== undefined && parent === null) {
      return err(commandError('not_found', 'Parent item not found.'));
    }
    const anchorId = input.position?.afterItemId ?? input.position?.beforeItemId;
    const anchor = anchorId === undefined ? null : (items.get(anchorId) ?? null);
    if (anchorId !== undefined && anchor === null) return itemNotFound();

    const columns = await tx.query<{ id: string; status_group: StatusGroupName; rank: string }>(
      `SELECT id, status_group, rank FROM columns
        WHERE board_id = $1 AND archived_at IS NULL`,
      [boardId],
    );
    const column =
      input.columnId === undefined
        ? columns.filter((c) => c.status_group === 'todo').sort(compareRanked)[0]
        : columns.find((c) => c.id === input.columnId);
    if (column === undefined) return err(commandError('not_found', 'Column not found.'));
    return ok({ column: { id: column.id, group: column.status_group }, sprint, parent, anchor });
  },
  async run(tx, ctx, input, state) {
    if (ctx.actorUserId === null) throw new Error('item.create needs an acting user');
    const boardId = ctx.board.id;
    if (state.sprint?.state === 'completed') {
      return err(commandError('invalid_state', 'A completed sprint cannot take new items.'));
    }
    if (state.parent !== null) {
      if (state.parent.archived) {
        return err(commandError('invalid_parent', 'An archived item cannot be a parent.'));
      }
      const allowed = validateParent(input.type, state.parent.type);
      if (!allowed.ok) return allowed;
    }
    if (input.assigneeId !== undefined) {
      const assignee = await checkAssignee(tx, ctx, input.assigneeId, 'assigneeId');
      if (!assignee.ok) return assignee;
    }
    const criteria = resolveCriteria(input.criteria ?? [], [], 'criteria');
    if (!criteria.ok) return criteria;

    const placed = await newItemRank(tx, boardId, input, state.anchor);
    const counter = await tx.query<{ number: number }>(
      `UPDATE board_state SET next_item_number = next_item_number + 1, updated_at = $2
        WHERE board_id = $1 RETURNING next_item_number - 1 AS number`,
      [boardId, ctx.now],
    );
    const number = counter[0]?.number;
    if (number === undefined) throw new Error('board_state row is missing');
    const key = itemKey(ctx.board.key, number);

    const values = {
      title: input.title,
      description: input.description ?? '',
      points: input.points ?? null,
      priority: input.priority ?? 'medium',
      assigneeId: input.assigneeId ?? null,
      labels: dedupe(input.labels ?? []),
      sprintId: state.sprint?.id ?? null,
      parentId: state.parent?.id ?? null,
      columnId: state.column.id,
    };
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO items (board_id, number, key, type, title, description, criteria, points,
         priority, assignee_id, labels, sprint_id, parent_id, column_id, rank, done_at,
         created_by, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::text[], $12, $13, $14, $15,
         $16, $17, $18, $18)
       RETURNING id`,
      [
        boardId,
        number,
        key,
        input.type,
        values.title,
        values.description,
        JSON.stringify(criteria.value),
        values.points,
        values.priority,
        values.assigneeId,
        values.labels,
        values.sprintId,
        values.parentId,
        values.columnId,
        placed.rank,
        doneAtChange('todo', state.column.group) === 'set' ? ctx.now : null,
        ctx.actorUserId,
        ctx.now,
      ],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('item insert returned no row');
    return ok({
      value: { itemId: id, key, number, version: 1 },
      events: [
        {
          entityType: 'item',
          entityId: id,
          entityVersion: 1,
          type: 'item.created',
          undoable: true,
          payload: {
            // Nothing existed before; the key is there so every item event has before, after, snap.
            before: {},
            after: { key, number, type: input.type, ...values, criteria: criteria.value },
            snap: itemSnap({
              group: state.column.group,
              points: values.points,
              sprintId: values.sprintId,
              archived: false,
              columnId: values.columnId,
            }),
          },
        },
        ...(placed.rebalanced > 0 ? [ranksRebalancedEvent(boardId, placed.rebalanced)] : []),
      ],
    });
  },
});

// ---------------------------------------------------------------------------------------------
// item.update, item.toggleCriterion, item.assign
// ---------------------------------------------------------------------------------------------

export interface ItemState {
  item: ItemRecord;
  parent: ItemRecord | null;
}

interface AssignState extends ItemState {
  /** The new assignee's names, for the approval quote of an Anson call (null otherwise). */
  destination: ApprovalDestination | null;
}

export const itemVersion = (input: { expectedVersion: number }, state: { item: ItemRecord }) => ({
  expected: input.expectedVersion,
  actual: state.item.version,
  current: itemView(state.item),
});

export const archivedItem = (): Result<never> =>
  err(commandError('invalid_state', 'An archived item cannot be changed. Unarchive it first.'));

export const noChange = (item: ItemRecord) =>
  ok({ value: { itemId: item.id, version: item.version }, events: [] as NewEvent[] });

/** Bumps the version and `updated_at` of an item and returns the new version. */
export async function touch(
  tx: Tx,
  boardId: string,
  item: ItemRecord,
  now: Date,
  set: string,
  params: unknown[],
): Promise<number> {
  const rows = await tx.query<{ version: number }>(
    `UPDATE items SET ${set}, updated_at = $3, version = version + 1
      WHERE board_id = $1 AND id = $2 RETURNING version`,
    [boardId, item.id, now, ...params],
  );
  return rows[0]?.version ?? item.version + 1;
}

const TEXT_FIELDS = ['title', 'description', 'criteria'] as const;

/**
 * Edits an item (REQ-ITM-02, 03, 09). `changes` holds at least one key; a key whose value equals
 * the stored one is ignored, and a request that changes nothing succeeds with no bump and no
 * event. `criteria` replaces the list: an entry with an id keeps that criterion (any uuid that is
 * unique within the list, so an undo can restore a removed one with its old id), an entry without
 * one is new, the order is the order given, an id left out is removed; an omitted `done` keeps the
 * current state. `labels` are de-duplicated. `parentId` is checked against the type rules (`invalid_parent`); `blockedReason: null` clears the block.
 * One event `item.updated` with `before` and `after` for the changed fields (text included, for
 * undo) and `extra.fields`. An archived item is `invalid_state`.
 */
export const itemUpdate = defineCommand({
  name: 'item.update',
  input: itemUpdateInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: { container: 'changes', fixed: ['itemId', 'expectedVersion'] },
  proposalTarget: (_input, state: ItemState) => itemProposalTarget(state),
  preview: (input, state: ItemState) => itemFieldPreview(state.item, input.changes),
  constraintErrors: ITEM_CONSTRAINT_ERRORS,
  actionTypes: (input, state: ItemState): AutonomyActionType[] => {
    const c = input.changes;
    const out: AutonomyActionType[] = [];
    if (TEXT_FIELDS.some((f) => c[f] !== undefined)) out.push('edit_text');
    if (
      c.points !== undefined ||
      c.priority !== undefined ||
      c.labels !== undefined ||
      c.parentId !== undefined ||
      c.blockedReason !== undefined
    ) {
      out.push('edit_fields');
    }
    if (
      c.points !== undefined &&
      c.points !== state.item.points &&
      state.item.sprintState === 'active'
    ) {
      out.push('change_scope_active');
    }
    return out;
  },
  // Only the change of points of an active-sprint item asks (`change_scope_active`), and only
  // "estimate" and "resize" mean that: "move DEMO-4" and "remove DEMO-4" do not.
  approvalTarget: (_input, state: ItemState) => ({
    kind: 'items',
    keys: [state.item.key],
    keywords: ['estimate', 'resize'],
  }),
  async load(tx, ctx, input): Promise<Result<ItemState>> {
    const parentId = input.changes.parentId;
    const ids =
      parentId === undefined || parentId === null ? [input.itemId] : [input.itemId, parentId];
    const items = await loadItems(tx, ctx.board.id, ids);
    const item = items.get(input.itemId);
    if (item === undefined) return itemNotFound();
    let parent: ItemRecord | null = null;
    if (parentId !== undefined && parentId !== null && parentId !== item.parentId) {
      parent = items.get(parentId) ?? null;
      if (parent === null) return err(commandError('not_found', 'Parent item not found.'));
    }
    return ok({ item, parent });
  },
  versionOf: itemVersion,
  async run(tx, ctx, input, { item, parent }) {
    if (item.archived) return archivedItem();
    const c = input.changes;

    if (c.parentId !== undefined && c.parentId !== item.parentId && c.parentId !== null) {
      if (parent === null) throw new Error('parent was not loaded');
      if (parent.archived) {
        return err(commandError('invalid_parent', 'An archived item cannot be a parent.'));
      }
      const allowed = validateParent(item.type, parent.type);
      if (!allowed.ok) return allowed;
    }
    let criteria = item.criteria;
    if (c.criteria !== undefined) {
      const resolved = resolveCriteria(c.criteria, item.criteria, 'changes.criteria');
      if (!resolved.ok) return resolved;
      criteria = resolved.value;
    }

    const next = {
      title: c.title ?? item.title,
      description: c.description ?? item.description,
      criteria,
      points: c.points === undefined ? item.points : c.points,
      priority: c.priority ?? item.priority,
      labels: c.labels === undefined ? item.labels : dedupe(c.labels),
      parentId: c.parentId === undefined ? item.parentId : c.parentId,
      blockedReason: c.blockedReason === undefined ? item.blockedReason : c.blockedReason,
    };
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const changed = (field: string, was: unknown, now: unknown, same: boolean): void => {
      if (same) return;
      before[field] = was;
      after[field] = now;
    };
    changed('title', item.title, next.title, next.title === item.title);
    changed(
      'description',
      item.description,
      next.description,
      next.description === item.description,
    );
    changed(
      'criteria',
      item.criteria,
      next.criteria,
      criteriaKey(item.criteria) === criteriaKey(next.criteria),
    );
    changed('points', item.points, next.points, next.points === item.points);
    changed('priority', item.priority, next.priority, next.priority === item.priority);
    changed('labels', item.labels, next.labels, sameArray(item.labels, next.labels));
    changed('parentId', item.parentId, next.parentId, next.parentId === item.parentId);
    changed(
      'blockedReason',
      item.blockedReason,
      next.blockedReason,
      next.blockedReason === item.blockedReason,
    );
    const fields = Object.keys(after);
    if (fields.length === 0) return noChange(item);

    const version = await touch(
      tx,
      ctx.board.id,
      item,
      ctx.now,
      `title = $4, description = $5, criteria = $6::jsonb, points = $7, priority = $8,
       labels = $9::text[], parent_id = $10, blocked_reason = $11`,
      [
        next.title,
        next.description,
        JSON.stringify(next.criteria),
        next.points,
        next.priority,
        next.labels,
        next.parentId,
        next.blockedReason,
      ],
    );
    return ok({
      value: { itemId: item.id, version },
      events: [
        {
          entityType: 'item',
          entityId: item.id,
          entityVersion: version,
          type: 'item.updated',
          undoable: true,
          payload: {
            before,
            after,
            snap: itemSnap({
              group: item.group,
              points: next.points,
              sprintId: item.sprintId,
              archived: false,
              columnId: item.columnId,
            }),
            extra: { fields },
          },
        },
      ],
    });
  },
});

/**
 * Ticks or unticks one criterion (REQ-ITM-03.3). `done` is the state wanted, not a flip, so a
 * repeated request is harmless: the criterion already in that state succeeds with no bump and no
 * event. An unknown `criterionId` is `not_found`. The event `item.criterionToggled` names the
 * criterion in `extra.criterionId`; `before` and `after` hold `{done}`.
 */
export const itemToggleCriterion = defineCommand({
  name: 'item.toggleCriterion',
  input: itemToggleCriterionInput,
  minRole: 'member',
  ansonAllowed: true,
  proposalTarget: (_input, state: ItemState) => itemProposalTarget(state),
  // The line names the criterion, so two toggles of different criteria do not supersede each other.
  preview: (input, state: ItemState) =>
    fieldDiffs([
      [
        'criteria',
        state.item.criteria,
        state.item.criteria.map((c) =>
          c.id === input.criterionId ? { ...c, done: input.done } : c,
        ),
      ],
    ]).map((d) => ({ ...d, target: input.criterionId })),
  actionTypes: (): AutonomyActionType[] => ['edit_fields'],
  async load(tx, ctx, input): Promise<Result<ItemState>> {
    const item = (await loadItems(tx, ctx.board.id, [input.itemId])).get(input.itemId);
    return item === undefined ? itemNotFound() : ok({ item, parent: null });
  },
  versionOf: itemVersion,
  async run(tx, ctx, input, { item }) {
    if (item.archived) return archivedItem();
    const target = item.criteria.find((c) => c.id === input.criterionId);
    if (target === undefined) return err(commandError('not_found', 'Criterion not found.'));
    if (target.done === input.done) return noChange(item);
    const criteria = item.criteria.map((c) => (c === target ? { ...c, done: input.done } : c));
    const version = await touch(tx, ctx.board.id, item, ctx.now, 'criteria = $4::jsonb', [
      JSON.stringify(criteria),
    ]);
    return ok({
      value: { itemId: item.id, version },
      events: [
        {
          entityType: 'item',
          entityId: item.id,
          entityVersion: version,
          type: 'item.criterionToggled',
          undoable: true,
          payload: {
            before: { done: target.done },
            after: { done: input.done },
            snap: itemSnap({
              group: item.group,
              points: item.points,
              sprintId: item.sprintId,
              archived: false,
              columnId: item.columnId,
            }),
            extra: { criterionId: target.id },
          },
        },
      ],
    });
  },
});

/**
 * Sets or clears the assignee (REQ-ITM-02.5). The assignee must be an active human who is a live
 * member of the board (`validation_failed` on `assigneeId` otherwise; Anson is never one); null
 * clears. The same assignee again succeeds with no bump and no event. The user row is locked by
 * the pipeline through `lockUserIds`.
 */
export const itemAssign = defineCommand({
  name: 'item.assign',
  input: itemAssignInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['itemId', 'expectedVersion'],
    groups: [{ name: 'assignee', keys: ['assigneeId'], required: true }],
  },
  proposalTarget: (_input, state: AssignState) => itemProposalTarget(state),
  preview: (input, state: AssignState) =>
    itemFieldPreview(state.item, { assigneeId: input.assigneeId }),
  lockUserIds: (input) => (input.assigneeId === null ? [] : [input.assigneeId]),
  actionTypes: (_input, state: ItemState): AutonomyActionType[] => [
    state.item.assigneeId !== null &&
    (state.item.group === 'in_progress' || state.item.group === 'review')
      ? 'reassign_in_progress'
      : 'assign',
  ],
  // The quote must name the new assignee ("assign DEMO-9 to Ana"). Clearing the assignee has no
  // quote path: none of the keywords (assign, reassign, give, hand) asks for that.
  approvalTarget: (_input, state: AssignState) =>
    state.destination === null
      ? null
      : {
          kind: 'items',
          keys: [state.item.key],
          keywords: ['assign', 'reassign', 'give', 'hand'],
          destination: state.destination,
        },
  async load(tx, ctx, input): Promise<Result<AssignState>> {
    const item = (await loadItems(tx, ctx.board.id, [input.itemId])).get(input.itemId);
    if (item === undefined) return itemNotFound();
    const destination =
      ctx.actor.type === 'anson' && input.assigneeId !== null
        ? await assigneeNames(tx, ctx.board.id, input.assigneeId)
        : null;
    return ok({ item, parent: null, destination });
  },
  versionOf: itemVersion,
  async run(tx, ctx, input, { item }) {
    if (item.archived) return archivedItem();
    if (input.assigneeId === item.assigneeId) return noChange(item);
    if (input.assigneeId !== null) {
      const assignee = await checkAssignee(tx, ctx, input.assigneeId, 'assigneeId');
      if (!assignee.ok) return assignee;
    }
    const version = await touch(tx, ctx.board.id, item, ctx.now, 'assignee_id = $4', [
      input.assigneeId,
    ]);
    return ok({
      value: { itemId: item.id, version },
      events: [
        {
          entityType: 'item',
          entityId: item.id,
          entityVersion: version,
          type: 'item.assigned',
          undoable: true,
          payload: {
            before: { assigneeId: item.assigneeId },
            after: { assigneeId: input.assigneeId },
            snap: itemSnap({
              group: item.group,
              points: item.points,
              sprintId: item.sprintId,
              archived: false,
              columnId: item.columnId,
            }),
          },
        },
      ],
    });
  },
});
