import { commandError } from '../../shared/errors.js';
import type { FieldError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Queryable } from './context.js';
import { sameValue } from './field-diff.js';
import type { ChangeKeys, FieldDiff } from './types.js';

/**
 * Conflicts and field selection of a proposal (design 8.3, REQ-AUTO-09). Pure helpers plus one
 * read: `computeConflict` compares the item with the proposal's `base_version` and, when it moved
 * on, lists the fields of the proposal that changed since `base_event_id` (from the events'
 * before and after payloads) with the proposed value, the current value and who changed it.
 */

/** Who made a change: the event's actor. `approvedBy` is set on a change Anson made that a person
 * accepted. `name` is the person's display name (null for the system and for a removed name). */
export interface ChangedBy {
  type: 'user' | 'anson' | 'system';
  id: string | null;
  name: string | null;
  approvedBy: string | null;
}

export interface ConflictField {
  field: string;
  /** What the proposal would set. */
  proposed: unknown;
  /** What the item holds now. */
  current: unknown;
  /** The newest change to this field since the proposal's base event. */
  changedBy: ChangedBy;
  changedAt: string;
  eventId: number;
}

export interface ProposalConflict {
  baseVersion: number;
  currentVersion: number;
  fields: ConflictField[];
}

/** The proposal facts the conflict check reads. */
export interface ConflictBase {
  itemId: string;
  baseVersion: number | null;
  baseEventId: number | null;
  preview: readonly FieldDiff[];
  /** The value the stored input gives each of its change keys (`changeValuesOf`). The preview
   * leaves out a key whose value did not change when the proposal was made, but that key is
   * applied all the same, so a later change to it by someone else is a conflict too. */
  changeValues?: Readonly<Record<string, unknown>>;
}

/** A preview field the events name differently: `position` of `item.move` and `item.rank` is the
 * `rank` the events record. */
const EVENT_NAMES: Readonly<Record<string, readonly string[]>> = { position: ['rank'] };

const namesInEvents = (field: string): readonly string[] => [field, ...(EVENT_NAMES[field] ?? [])];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The item fields one item event touched. Field edits, moves, ranks, sprint changes and archives
 * name them in `before` and `after`; a toggled criterion and a link are named here. */
export function touchedFields(type: string, payload: unknown): string[] {
  if (type === 'item.created') return [];
  if (type === 'item.criterionToggled') return ['criteria'];
  if (type === 'item.linked' || type === 'item.unlinked') return ['links'];
  if (!isRecord(payload)) return [];
  const keys = new Set<string>();
  for (const side of [payload.before, payload.after]) {
    if (isRecord(side)) for (const k of Object.keys(side)) keys.add(k);
  }
  return [...keys];
}

/** A toggle of one criterion does not touch the proposal's own criterion when it names another. */
function toggledAnotherPart(e: EventSqlRow, target: string | undefined): boolean {
  if (target === undefined || e.type !== 'item.criterionToggled') return false;
  const extra = isRecord(e.payload) && isRecord(e.payload.extra) ? e.payload.extra : {};
  return extra.criterionId !== target;
}

interface ItemSqlRow {
  version: number;
  title: string;
  description: string;
  criteria: unknown;
  points: string | null;
  priority: string;
  labels: string[];
  parent_id: string | null;
  blocked_reason: string | null;
  assignee_id: string | null;
  column_id: string;
  sprint_id: string | null;
  rank: string;
  archived: boolean;
}

function itemFields(r: ItemSqlRow): Record<string, unknown> {
  return {
    title: r.title,
    description: r.description,
    criteria: r.criteria,
    points: r.points === null ? null : Number(r.points),
    priority: r.priority,
    labels: r.labels,
    parentId: r.parent_id,
    blockedReason: r.blocked_reason,
    assigneeId: r.assignee_id,
    columnId: r.column_id,
    sprintId: r.sprint_id,
    rank: r.rank,
    archived: r.archived,
  };
}

interface EventSqlRow {
  id: string;
  type: string;
  occurred_at: Date;
  actor_type: 'user' | 'anson' | 'system';
  actor_id: string | null;
  approved_by: string | null;
  display_name: string | null;
  payload: unknown;
}

/**
 * The conflict of a proposal on an item, or null when the item's version still is `base_version`
 * (or the proposal has no base). When the item moved on, `fields` lists the proposal's preview
 * fields that an event after `base_event_id` touched, in preview order; it is empty when the item
 * changed in other fields only (accepting then applies everything).
 */
export async function computeConflict(
  db: Queryable,
  boardId: string,
  base: ConflictBase,
): Promise<ProposalConflict | null> {
  if (base.baseVersion === null) return null;
  const items = await db.query<ItemSqlRow>(
    `SELECT version, title, description, criteria, points::text AS points, priority, labels,
            parent_id, blocked_reason, assignee_id, column_id, sprint_id, rank,
            archived_at IS NOT NULL AS archived
       FROM items WHERE board_id = $1 AND id = $2`,
    [boardId, base.itemId],
  );
  const item = items[0];
  if (item === undefined || item.version === base.baseVersion) return null;
  const events = await db.query<EventSqlRow>(
    `SELECT e.id::text AS id, e.type, e.occurred_at, e.actor_type, e.actor_id, e.approved_by,
            u.display_name, e.payload
       FROM events e LEFT JOIN users u ON u.id = e.actor_id
      WHERE e.board_id = $1 AND e.entity_type = 'item' AND e.entity_id = $2 AND e.id > $3
      ORDER BY e.id`,
    [boardId, base.itemId, base.baseEventId ?? 0],
  );
  const now = itemFields(item);
  const fields: ConflictField[] = [];
  // Every preview line, then every change key the preview left out (a no-op when it was made).
  const lines: { field: string; to: unknown; target?: string | undefined }[] = base.preview.map(
    (d) => {
      // The value that will be applied: a person's edit replaces the stored one.
      const edited = base.changeValues !== undefined && d.field in base.changeValues;
      return edited ? { ...d, to: (base.changeValues as Record<string, unknown>)[d.field] } : d;
    },
  );
  for (const [field, to] of Object.entries(base.changeValues ?? {})) {
    if (!lines.some((l) => l.field === field)) lines.push({ field, to });
  }
  for (const diff of lines) {
    const names = namesInEvents(diff.field);
    // The newest event wins: it names who holds the field's value now.
    const hit = events.filter(
      (e) =>
        touchedFields(e.type, e.payload).some((f) => names.includes(f)) &&
        !toggledAnotherPart(e, diff.target),
    );
    const last = hit.at(-1);
    if (last === undefined) continue;
    const after = isRecord(last.payload) && isRecord(last.payload.after) ? last.payload.after : {};
    const rowName = names.find((n) => n in now);
    const eventName = names.find((n) => n in after);
    const current =
      rowName !== undefined ? now[rowName] : eventName === undefined ? null : after[eventName];
    // Someone set the value the proposal wants: there is nothing left to overwrite.
    if (rowName !== undefined && sameValue(current, diff.to)) continue;
    fields.push({
      field: diff.field,
      proposed: diff.to,
      current,
      changedBy: {
        type: last.actor_type,
        id: last.actor_id,
        name: last.display_name,
        approvedBy: last.approved_by,
      },
      changedAt: last.occurred_at.toISOString(),
      eventId: Number(last.id),
    });
  }
  return { baseVersion: base.baseVersion, currentVersion: item.version, fields };
}

// ---------------------------------------------------------------------------------------------
// Change keys: fields, edits, partial acceptance (design 8.3)
// ---------------------------------------------------------------------------------------------

type Input = Record<string, unknown>;

const fieldError = (path: string, message: string): Result<never> =>
  err(commandError('validation_failed', 'Invalid input.', { fields: [{ path, message }] }));

/** The change keys of a stored input: its `changes` object's keys, or its own keys that are not
 * `fixed`. Empty for a command accepted whole. */
export function changeKeysOf(spec: ChangeKeys | null, input: Input): string[] {
  if (spec === null) return [];
  if (spec.container === 'changes') {
    const changes = input.changes;
    return isRecord(changes) ? Object.keys(changes) : [];
  }
  return Object.keys(input).filter((k) => !spec.fixed.includes(k));
}

/** The value the stored input gives each change key (empty for a command accepted whole). */
export function changeValuesOf(spec: ChangeKeys | null, input: Input): Record<string, unknown> {
  if (spec === null) return {};
  const source = spec.container === 'changes' ? input.changes : input;
  if (!isRecord(source)) return {};
  return Object.fromEntries(
    Object.entries(source).filter(([k]) => spec.container === 'changes' || !spec.fixed.includes(k)),
  );
}

/**
 * The stored input with the person's edits applied (shallow, per change key). An edit may only
 * name a change key the proposal already has ("limited to the fields of the original input"); a
 * command accepted whole cannot be edited. The result is not validated here: the caller parses it
 * with the stored command's schema.
 */
export function withEdits(
  spec: ChangeKeys | null,
  input: Input,
  edits: Input | undefined,
): Result<Input> {
  if (edits === undefined || Object.keys(edits).length === 0) return ok({ ...input });
  if (spec === null) return fieldError('edits', 'this proposal cannot be edited');
  const keys = new Set(changeKeysOf(spec, input));
  const bad: FieldError[] = Object.keys(edits)
    .filter((k) => !keys.has(k))
    .map((k) => ({ path: `edits.${k}`, message: 'is not part of this proposal' }));
  if (bad.length > 0) {
    return err(commandError('validation_failed', 'Invalid input.', { fields: bad }));
  }
  const entries = Object.entries(edits);
  if (spec.container === 'changes') {
    return ok({
      ...input,
      changes: { ...(input.changes as Input), ...Object.fromEntries(entries) },
    });
  }
  return ok({ ...input, ...Object.fromEntries(entries) });
}

/**
 * The change keys a person accepts: every key, or the named `fields`. A command accepted whole
 * takes all of its preview fields or none: naming a part of them is refused.
 */
export function chooseFields(
  spec: ChangeKeys | null,
  input: Input,
  preview: readonly FieldDiff[],
  fields: readonly string[] | undefined,
): Result<ReadonlySet<string>> {
  const previewFields = preview.map((d) => d.field);
  if (spec === null) {
    if (fields !== undefined && !sameSet(fields, previewFields)) {
      return fieldError('fields', 'this proposal can only be accepted whole');
    }
    return ok(new Set(previewFields));
  }
  const all = changeKeysOf(spec, input);
  if (fields === undefined) return ok(new Set(all));
  const known = new Set(all);
  const bad: FieldError[] = fields
    .map((f, i) => ({ f, i }))
    .filter(({ f }) => !known.has(f))
    .map(({ i }) => ({ path: `fields.${i}`, message: 'is not part of this proposal' }));
  const chosen = new Set(fields);
  // A group is named whole, and a required one at all (the command cannot run without it).
  for (const group of spec.groups ?? []) {
    const present = group.keys.filter((k) => known.has(k));
    const picked = present.filter((k) => chosen.has(k));
    if (present.length === 0 || picked.length === present.length) continue;
    if (picked.length === 0 && group.required !== true) continue;
    bad.push({
      path: 'fields',
      message:
        picked.length === 0
          ? `must include ${group.name} (${present.join(', ')})`
          : `${group.name} (${present.join(', ')}) can only be accepted together`,
    });
  }
  if (bad.length > 0) {
    return err(commandError('validation_failed', 'Invalid input.', { fields: bad }));
  }
  return ok(chosen);
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((v) => sb.has(v));
}

/** The input without the change keys outside `keep` (a command accepted whole is left as it is). */
export function keepOnly(spec: ChangeKeys | null, input: Input, keep: ReadonlySet<string>): Input {
  if (spec === null) return { ...input };
  if (spec.container === 'changes') {
    const changes = isRecord(input.changes) ? input.changes : {};
    return {
      ...input,
      changes: Object.fromEntries(Object.entries(changes).filter(([k]) => keep.has(k))),
    };
  }
  return Object.fromEntries(
    Object.entries(input).filter(([k]) => spec.fixed.includes(k) || keep.has(k)),
  );
}

export interface FieldPlan {
  /** The change keys left to apply. */
  apply: string[];
  /** The change keys left out because they changed since the base (empty with `overwrite`). */
  dropped: string[];
}

/**
 * Which of the chosen fields to apply (REQ-AUTO-09#2): those whose values did not change since the
 * base version, unless `overwrite`. A command accepted whole applies all of its fields or, when any
 * of them changed, none; so does a group of keys that belong together (`ChangeKeys.groups`), and
 * a required group that changed takes the whole command with it.
 */
export function planFields(
  spec: ChangeKeys | null,
  keep: ReadonlySet<string>,
  conflict: ProposalConflict | null,
  overwrite: boolean,
): FieldPlan {
  const chosen = [...keep];
  const changed = new Set(
    conflict === null || overwrite ? [] : conflict.fields.map((f) => f.field),
  );
  const dropped = new Set(chosen.filter((f) => changed.has(f)));
  if (spec === null) {
    return dropped.size > 0 ? { apply: [], dropped: chosen } : { apply: chosen, dropped: [] };
  }
  // A group goes whole: one changed key takes the rest of its keys with it, and when the group is
  // required the command cannot run, so nothing is applied.
  for (const group of spec.groups ?? []) {
    const members = group.keys.filter((k) => keep.has(k));
    if (!members.some((k) => dropped.has(k))) continue;
    if (group.required === true) return { apply: [], dropped: chosen };
    for (const k of members) dropped.add(k);
  }
  return {
    apply: chosen.filter((f) => !dropped.has(f)),
    dropped: chosen.filter((f) => dropped.has(f)),
  };
}
