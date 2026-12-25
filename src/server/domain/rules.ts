/** Pure domain rules (design 3.3, 4.3). No DB, no I/O. Time comes from dates passed in. */
import { MAX_SPRINT_SPAN_DAYS } from '../../shared/commands/sprints.js';
import {
  commandError,
  err,
  ok,
  type FieldError,
  type ItemTypeName,
  type LinkTypeName,
  type Result,
  type StatusGroupName,
} from '../../shared/index.js';

function fail(
  code: Parameters<typeof commandError>[0],
  message: string,
  fields?: FieldError[],
): Result<never> {
  return err(commandError(code, message, fields ? { fields } : {}));
}

// ---------------------------------------------------------------- items

const ALLOWED_PARENTS: Record<ItemTypeName, readonly ItemTypeName[]> = {
  epic: [],
  story: ['epic'],
  bug: ['epic'],
  spike: ['epic'],
  task: ['story', 'bug', 'spike', 'epic'],
};

export function allowedParentTypes(type: ItemTypeName): readonly ItemTypeName[] {
  return ALLOWED_PARENTS[type];
}

/** `parentType` is null when there is no parent. A parentless item is always valid. */
export function validateParent(
  childType: ItemTypeName,
  parentType: ItemTypeName | null,
): Result<void> {
  if (parentType === null) return ok(undefined);
  if (!ALLOWED_PARENTS[childType].includes(parentType)) {
    return fail('invalid_parent', `A ${childType} cannot have a ${parentType} as parent.`);
  }
  return ok(undefined);
}

export interface IncomingBlocker {
  statusGroup: StatusGroupName;
  /** An archived item has left Board, Backlog and scope (REQ-ITM-08), so it holds nothing up. */
  archived?: boolean;
}

/** REQ-ITM-09: blocked by a non-empty reason or an open incoming `blocks` link from an item that is
 * neither done nor archived (P2-15: an archived blocker does not block; `BLOCKED_SQL` in
 * `queries.ts` is the same rule in SQL). */
export function isBlocked(
  blockedReason: string | null | undefined,
  incomingBlockers: readonly IncomingBlocker[],
): boolean {
  if (blockedReason !== null && blockedReason !== undefined && blockedReason.trim() !== '') {
    return true;
  }
  return incomingBlockers.some((b) => b.archived !== true && b.statusGroup !== 'done');
}

/** Item types that carry an estimate: a task is part of its story, an epic sums its children. The
 * "missing estimate" rule (`anson/rules/estimates.ts`, `boardOverview`) looks at these only. */
export const ESTIMABLE_TYPES: readonly ItemTypeName[] = ['story', 'bug', 'spike'];

export interface LinkEdge {
  fromItemId: string;
  toItemId: string;
  type: LinkTypeName;
}

/** True when adding from -> to would close a cycle among `blocks` edges (a path to -> ... -> from exists). */
export function wouldCreateBlocksCycle(
  existing: readonly LinkEdge[],
  fromItemId: string,
  toItemId: string,
): boolean {
  if (fromItemId === toItemId) return true;
  const next = new Map<string, string[]>();
  for (const e of existing) {
    if (e.type !== 'blocks') continue;
    const list = next.get(e.fromItemId);
    if (list) list.push(e.toItemId);
    else next.set(e.fromItemId, [e.toItemId]);
  }
  const seen = new Set<string>();
  const stack = [toItemId];
  while (stack.length > 0) {
    const cur = stack.pop() as string;
    if (cur === fromItemId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const n of next.get(cur) ?? []) stack.push(n);
  }
  return false;
}

/** Link rules: no self link, no duplicate (relates and duplicates count both directions), no blocks cycle. `existing` holds open links only. */
export function validateLink(existing: readonly LinkEdge[], link: LinkEdge): Result<void> {
  if (link.fromItemId === link.toItemId) {
    return fail('invalid_link', 'An item cannot be linked to itself.');
  }
  const symmetric = link.type !== 'blocks';
  const duplicate = existing.some(
    (e) =>
      e.type === link.type &&
      ((e.fromItemId === link.fromItemId && e.toItemId === link.toItemId) ||
        (symmetric && e.fromItemId === link.toItemId && e.toItemId === link.fromItemId)),
  );
  if (duplicate) return fail('invalid_link', 'These items are already linked this way.');
  if (link.type === 'blocks' && wouldCreateBlocksCycle(existing, link.fromItemId, link.toItemId)) {
    return fail('invalid_link', 'This link would create a blocks cycle.');
  }
  return ok(undefined);
}

/** Archive needs an unarchived item; unarchive needs an archived one. */
export function validateArchiveTransition(
  archived: boolean,
  action: 'archive' | 'unarchive',
): Result<void> {
  if (action === 'archive' && archived)
    return fail('invalid_state', 'The item is already archived.');
  if (action === 'unarchive' && !archived)
    return fail('invalid_state', 'The item is not archived.');
  return ok(undefined);
}

/** What the pipeline does with `done_at` when an item moves between groups. */
export function doneAtChange(from: StatusGroupName, to: StatusGroupName): 'set' | 'clear' | 'keep' {
  if (from !== 'done' && to === 'done') return 'set';
  if (from === 'done' && to !== 'done') return 'clear';
  return 'keep';
}

/** An in-sprint item moving into or out of a Parking Lot column changes the active sprint's scope. */
export function crossesParkingLot(from: StatusGroupName, to: StatusGroupName): boolean {
  return (from === 'parking_lot') !== (to === 'parking_lot');
}

// -------------------------------------------------------------- columns

export interface ColumnLike {
  id: string;
  statusGroup: StatusGroupName;
  archived?: boolean;
}

/** A board always keeps at least one To Do and one Done column (active ones). */
export function validateColumnSet(columns: readonly ColumnLike[]): Result<void> {
  const active = columns.filter((c) => !c.archived);
  if (!active.some((c) => c.statusGroup === 'todo')) {
    return fail('invalid_state', 'A board needs at least one To Do column.');
  }
  if (!active.some((c) => c.statusGroup === 'done')) {
    return fail('invalid_state', 'A board needs at least one Done column.');
  }
  return ok(undefined);
}

/** REQ-BRD-05#3,4: archiving needs the To Do and Done columns kept and, with items, a different active target. */
export function validateColumnArchive(
  columns: readonly ColumnLike[],
  columnId: string,
  itemCount: number,
  moveItemsTo?: string,
): Result<void> {
  const column = columns.find((c) => c.id === columnId);
  if (!column || column.archived) return fail('not_found', 'Column not found.');
  const remaining = columns.map((c) => (c.id === columnId ? { ...c, archived: true } : c));
  const kept = validateColumnSet(remaining);
  if (!kept.ok) return kept;
  if (itemCount > 0) {
    if (moveItemsTo === undefined) {
      return fail('invalid_state', 'This column has items. Name a column to move them to.', [
        { path: 'moveItemsTo', message: 'required when the column has items' },
      ]);
    }
    const target = columns.find((c) => c.id === moveItemsTo);
    if (moveItemsTo === columnId || !target || target.archived) {
      return fail('validation_failed', 'moveItemsTo must be another active column.', [
        { path: 'moveItemsTo', message: 'must name another active column on this board' },
      ]);
    }
  }
  return ok(undefined);
}

/** WIP limits are soft: true means the move should warn. `incoming` is how many items join the column. */
export function isOverWipLimit(
  itemCount: number,
  wipLimit: number | null | undefined,
  incoming = 1,
): boolean {
  if (wipLimit === null || wipLimit === undefined) return false;
  return itemCount + incoming > wipLimit;
}

const DAY_MS = 86_400_000;

// --------------------------------------------------------------- sprints

export type SprintState = 'planned' | 'active' | 'completed';

export interface DateRange {
  startDate: string;
  endDate: string;
}

export interface SprintRange extends DateRange {
  id: string;
  state: SprintState;
}

/** Dates are plain `YYYY-MM-DD` strings, which compare correctly as text. */
export function validateSprintDates(range: DateRange): Result<void> {
  if (range.endDate < range.startDate) {
    return fail('validation_failed', 'The end date is before the start date.', [
      { path: 'endDate', message: 'must be on or after startDate' },
    ]);
  }
  const span = (parseDate(range.endDate) - parseDate(range.startDate)) / DAY_MS + 1;
  if (span > MAX_SPRINT_SPAN_DAYS) {
    return fail('validation_failed', `A sprint is at most ${MAX_SPRINT_SPAN_DAYS} days long.`, [
      { path: 'endDate', message: `must be within ${MAX_SPRINT_SPAN_DAYS} days of startDate` },
    ]);
  }
  return ok(undefined);
}

/** Inclusive on both ends. */
export function dateRangesOverlap(a: DateRange, b: DateRange): boolean {
  return a.startDate <= b.endDate && b.startDate <= a.endDate;
}

/** A sprint's dates may not overlap another non-completed sprint (REQ-SPR-01#3). */
export function validateSprintOverlap(
  others: readonly SprintRange[],
  candidate: DateRange,
  excludeSprintId?: string,
): Result<void> {
  const clash = others.find(
    (s) => s.id !== excludeSprintId && s.state !== 'completed' && dateRangesOverlap(s, candidate),
  );
  if (clash) {
    return fail('validation_failed', 'The dates overlap another sprint.', [
      { path: 'startDate', message: 'overlaps a planned or active sprint' },
    ]);
  }
  return ok(undefined);
}

export interface StartSprintCheck {
  state: SprintState;
  hasActiveSprint: boolean;
  itemCount: number;
  allowEmpty?: boolean;
}

export function validateSprintStart(check: StartSprintCheck): Result<void> {
  if (check.state !== 'planned') return fail('invalid_state', 'Only a planned sprint can start.');
  if (check.hasActiveSprint) return fail('invalid_state', 'Another sprint is already active.');
  if (check.itemCount === 0 && check.allowEmpty !== true) {
    return fail('validation_failed', 'The sprint has no items. Set allowEmpty to start anyway.', [
      { path: 'allowEmpty', message: 'sprint is empty' },
    ]);
  }
  return ok(undefined);
}

/**
 * Whether an item in a sprint is committed when the sprint starts: its column is neither Parking
 * Lot (in no scope, design 3.2) nor Done (already finished, so outside the sprint's accounting,
 * the Pre-done rule of design 10.1). `sprint.start` commits exactly these.
 */
export function isCommitted(group: StatusGroupName): boolean {
  return group !== 'parking_lot' && group !== 'done';
}

/**
 * Whether a Done-group item of a sprint counts as completed at `sprint.complete`: it was
 * committed at the start (so it was not Done then and finished since, whatever the clock says at a
 * tie), or it finished strictly after the start (scope added after the start and finished). An
 * item that was already Done at the start, or already Done when added to the active sprint, has a
 * `doneAt` at or before the start and is not committed, so it does not count (Pre-done rule).
 */
export function countsAsCompleted(
  item: { committed: boolean; doneAt: Date | null },
  startedAt: Date,
): boolean {
  return item.committed || (item.doneAt !== null && item.doneAt.getTime() > startedAt.getTime());
}

export function validateSprintComplete(state: SprintState): Result<void> {
  if (state !== 'active') return fail('invalid_state', 'Only an active sprint can be completed.');
  return ok(undefined);
}

/** A completed sprint accepts only a change to `notes`. */
export function validateSprintUpdate(
  state: SprintState,
  changedKeys: readonly string[],
): Result<void> {
  if (state === 'completed' && changedKeys.some((k) => k !== 'notes')) {
    return fail('invalid_state', 'A completed sprint can only change its notes.');
  }
  return ok(undefined);
}

/** Editing the dates of an active sprint counts as a scope change for autonomy. */
export function sprintUpdateTouchesDates(changedKeys: readonly string[]): boolean {
  return changedKeys.includes('startDate') || changedKeys.includes('endDate');
}

// -------------------------------------------------------------- capacity

function parseDate(value: string): number {
  const [y, m, d] = value.split('-').map(Number);
  return Date.UTC(y as number, (m as number) - 1, d);
}

/** ISO weekday: 1 Monday to 7 Sunday. */
export function isoWeekday(date: string): number {
  const dow = new Date(parseDate(date)).getUTCDay();
  return dow === 0 ? 7 : dow;
}

/** Number of working days in the inclusive range; `workingDays` holds ISO weekdays. */
export function countWorkingDays(range: DateRange, workingDays: readonly number[]): number {
  const set = new Set(workingDays);
  const end = parseDate(range.endDate);
  let count = 0;
  for (let t = parseDate(range.startDate); t <= end; t += 86_400_000) {
    const dow = new Date(t).getUTCDay();
    if (set.has(dow === 0 ? 7 : dow)) count += 1;
  }
  return count;
}

/** `date` plus `days` calendar days (negative goes back), as `YYYY-MM-DD`. Sprint dates are plain
 * dates in the board's zone, so this is calendar arithmetic and never depends on a time zone or
 * on daylight saving. */
export function addDays(date: string, days: number): string {
  return new Date(parseDate(date) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The default end of a sprint (REQ-SPR-01#1): the sprint covers `lengthDays` calendar days from
 * `startDate` (so a 14-day sprint that starts on a Monday spans two full weeks and the next sprint
 * can start the day after), and it ends on the last working day on or before that. With Monday to
 * Friday and a Monday start, 14 days end on the Friday of the second week; a start on a Wednesday
 * ends on the Tuesday 13 days later. If the range holds no working day (only possible when
 * `workingDays` is empty, which the database refuses) the raw end is kept.
 */
export function defaultSprintEnd(
  startDate: string,
  lengthDays: number,
  workingDays: readonly number[],
): string {
  const raw = addDays(startDate, lengthDays - 1);
  const set = new Set(workingDays);
  for (let end = raw; end >= startDate; end = addDays(end, -1)) {
    if (set.has(isoWeekday(end))) return end;
  }
  return raw;
}

/**
 * The first date on or after `from` whose ISO weekday is `startDow` (1 Monday to 7 Sunday): the
 * start of a sprint that follows another, so a Monday-start board gets its next sprint on a Monday.
 */
export function nextSprintStart(from: string, startDow: number): string {
  let date = from;
  for (let i = 0; i < 7 && isoWeekday(date) !== startDow; i += 1) date = addDays(date, 1);
  return date;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function validateDaysOff(daysOff: number, sprintWorkingDays: number): Result<void> {
  if (!Number.isInteger(daysOff * 2) || daysOff < 0 || daysOff > sprintWorkingDays) {
    return fail(
      'validation_failed',
      'Days off must be 0 to the sprint working days, in 0.5 steps.',
      [{ path: 'daysOff', message: `must be between 0 and ${sprintWorkingDays} in 0.5 steps` }],
    );
  }
  return ok(undefined);
}

/** Working days minus days off, never below 0. */
export function availableDays(sprintWorkingDays: number, daysOff: number): number {
  return Math.max(0, round2(sprintWorkingDays - daysOff));
}

/** Available days times focus factor, rounded to 2 decimals. */
export function capacityDays(available: number, focusFactor: number): number {
  return round2(available * focusFactor);
}

export interface MemberCapacityInput {
  daysOff: number;
  focusFactor: number;
}

export interface MemberCapacity extends MemberCapacityInput {
  availableDays: number;
  capacityDays: number;
}

/**
 * The days off that count: the stored value limited to 0 and the sprint's working days today. A
 * stored value can exceed them after the sprint shrank (`sprint.update`) or `board.update` changed
 * the working days, and `sprint.setCapacity` only checks the value it is given. Every capacity and
 * commitment calculation reads days off through this clamp, so such a row never gives negative or
 * inflated numbers; the stored row is left as it is.
 */
export function clampDaysOff(daysOff: number, sprintWorkingDays: number): number {
  return Math.min(Math.max(daysOff, 0), Math.max(sprintWorkingDays, 0));
}

/** Capacity of one person for a sprint; `daysOff` in the result is the clamped value. */
export function memberCapacity(
  sprintWorkingDays: number,
  member: MemberCapacityInput,
): MemberCapacity {
  const daysOff = clampDaysOff(member.daysOff, sprintWorkingDays);
  const available = availableDays(sprintWorkingDays, daysOff);
  return {
    ...member,
    daysOff,
    availableDays: available,
    capacityDays: capacityDays(available, member.focusFactor),
  };
}

export function teamCapacityTotal(
  sprintWorkingDays: number,
  members: readonly MemberCapacityInput[],
): { availableDays: number; capacityDays: number } {
  let a = 0;
  let c = 0;
  for (const m of members) {
    const cap = memberCapacity(sprintWorkingDays, m);
    a += cap.availableDays;
    c += cap.capacityDays;
  }
  return { availableDays: round2(a), capacityDays: round2(c) };
}
