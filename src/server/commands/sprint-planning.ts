import type { AutonomyActionType } from '../../shared/autonomy.js';
import {
  DEFAULT_FOCUS_FACTOR,
  SPRINT_MAX_YEAR,
  sprintCreateInput,
  sprintSetCapacityInput,
  sprintUpdateInput,
} from '../../shared/commands/sprints.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import {
  countWorkingDays,
  defaultSprintEnd,
  memberCapacity,
  teamCapacityTotal,
  validateDaysOff,
  validateSprintDates,
  validateSprintOverlap,
  validateSprintUpdate,
} from '../domain/rules.js';
import type { SprintRange, SprintState } from '../domain/rules.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import { fieldError } from './items.js';
import type { NewEvent } from './types.js';

/** A sprint row as the planning commands see it (dates as `YYYY-MM-DD` text). */
export interface SprintRecord {
  id: string;
  number: number;
  name: string;
  goal: string;
  state: SprintState;
  startDate: string;
  endDate: string;
  notes: string;
  version: number;
}

interface SprintSqlRow {
  id: string;
  number: number;
  name: string;
  goal: string;
  state: SprintState;
  start_date: string;
  end_date: string;
  notes: string;
  version: number;
}

const SPRINT_COLUMNS = `id, number, name, goal, state, start_date::text AS start_date,
  end_date::text AS end_date, notes, version`;

const toSprint = (r: SprintSqlRow): SprintRecord => ({
  id: r.id,
  number: r.number,
  name: r.name,
  goal: r.goal,
  state: r.state,
  startDate: r.start_date,
  endDate: r.end_date,
  notes: r.notes,
  version: r.version,
});

/** Locks (`FOR NO KEY UPDATE`) a sprint of this board. A sprint with `archived_at` set counts as no
 * sprint (design 3.2, P2-09), and an id of another board is absent, so both are `not_found`. */
export async function loadSprint(
  tx: Tx,
  boardId: string,
  sprintId: string,
): Promise<Result<SprintRecord>> {
  const rows = await tx.query<SprintSqlRow>(
    `SELECT ${SPRINT_COLUMNS} FROM sprints
      WHERE board_id = $1 AND id = $2 AND archived_at IS NULL FOR NO KEY UPDATE`,
    [boardId, sprintId],
  );
  const row = rows[0];
  return row === undefined
    ? err(commandError('not_found', 'Sprint not found.'))
    : ok(toSprint(row));
}

/** The dates of every planned or active sprint (archived and completed ones do not count). The
 * per-board lock the pipeline holds is what makes the overlap check safe. */
export async function openSprintRanges(tx: Tx, boardId: string): Promise<SprintRange[]> {
  const rows = await tx.query<{
    id: string;
    state: SprintState;
    start_date: string;
    end_date: string;
  }>(
    `SELECT id, state, start_date::text AS start_date, end_date::text AS end_date FROM sprints
      WHERE board_id = $1 AND archived_at IS NULL AND state <> 'completed'`,
    [boardId],
  );
  return rows.map((r) => ({
    id: r.id,
    state: r.state,
    startDate: r.start_date,
    endDate: r.end_date,
  }));
}

export interface BoardSprintSettings {
  sprintLengthDays: number;
  sprintStartDow: number;
  timezone: string;
  workingDays: number[];
}

/** The board's current sprint settings. A plain read: the pipeline holds the board row lock. */
export async function boardSprintSettings(tx: Tx, boardId: string): Promise<BoardSprintSettings> {
  const rows = await tx.query<{
    sprint_length_days: number;
    sprint_start_dow: number;
    timezone: string;
    working_days: number[];
  }>(
    'SELECT sprint_length_days, sprint_start_dow, timezone, working_days FROM boards WHERE id = $1',
    [boardId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('board row is missing');
  return {
    sprintLengthDays: row.sprint_length_days,
    sprintStartDow: row.sprint_start_dow,
    timezone: row.timezone,
    workingDays: [...row.working_days],
  };
}

/** The planned sprints of the board (archived ones do not count), locked `FOR NO KEY UPDATE` in id
 * order, then sorted by start date and number: the first one is "the next sprint". */
export async function loadPlannedSprints(tx: Tx, boardId: string): Promise<SprintRecord[]> {
  const rows = await tx.query<SprintSqlRow>(
    `SELECT ${SPRINT_COLUMNS} FROM sprints
      WHERE board_id = $1 AND state = 'planned' AND archived_at IS NULL
      ORDER BY id FOR NO KEY UPDATE`,
    [boardId],
  );
  return rows
    .map(toSprint)
    .sort((a, b) => a.startDate.localeCompare(b.startDate) || a.number - b.number);
}

/** What a version conflict sends back: the sprint as it is now. */
export const sprintView = (s: SprintRecord): Record<string, unknown> => ({
  id: s.id,
  number: s.number,
  name: s.name,
  goal: s.goal,
  state: s.state,
  startDate: s.startDate,
  endDate: s.endDate,
  notes: s.notes,
  version: s.version,
});

export interface SprintState_ {
  sprint: SprintRecord;
}

export const sprintVersion = (input: { expectedVersion: number }, state: SprintState_) => ({
  expected: input.expectedVersion,
  actual: state.sprint.version,
  current: sprintView(state.sprint),
});

/** A planned sprint as `insertPlannedSprint` stored it. */
export interface PlannedSprint {
  id: string;
  number: number;
  name: string;
  goal: string;
  startDate: string;
  endDate: string;
}

/**
 * Inserts a planned sprint under the caller's board lock (shared by `sprint.create` and
 * `sprint.complete`). The end defaults to the start plus the board's sprint length, rolled back to
 * a working day (`defaultSprintEnd`); the dates are validated (end not before start, at most 90
 * days, year 2000 to 2999) and may not overlap a planned or active sprint (`validation_failed`
 * with `fields[]`). The number is read and bumped in one statement on `board_state`
 * (`next_sprint_number`, never touching `boards.version`), the name defaults to "Sprint N". The
 * caller writes the `sprint.created` event (`plannedSprintEvent`).
 */
export async function insertPlannedSprint(
  tx: Tx,
  boardId: string,
  now: Date,
  input: {
    name?: string | undefined;
    goal?: string | undefined;
    startDate: string;
    endDate?: string | undefined;
  },
): Promise<Result<PlannedSprint>> {
  const settings = await boardSprintSettings(tx, boardId);
  const startDate = input.startDate;
  const endDate =
    input.endDate ?? defaultSprintEnd(startDate, settings.sprintLengthDays, settings.workingDays);
  if (Number(endDate.slice(0, 4)) > SPRINT_MAX_YEAR) {
    return err(
      commandError('validation_failed', 'The default end date is past the last supported year.', {
        fields: [{ path: 'startDate', message: `the sprint would end after ${SPRINT_MAX_YEAR}` }],
      }),
    );
  }
  const dates = validateSprintDates({ startDate, endDate });
  if (!dates.ok) return dates;
  const clash = validateSprintOverlap(await openSprintRanges(tx, boardId), { startDate, endDate });
  if (!clash.ok) return clash;

  const counter = await tx.query<{ number: number }>(
    `UPDATE board_state SET next_sprint_number = next_sprint_number + 1, updated_at = $2
      WHERE board_id = $1 RETURNING next_sprint_number - 1 AS number`,
    [boardId, now],
  );
  const number = counter[0]?.number;
  if (number === undefined) throw new Error('board_state row is missing');
  const name = input.name ?? `Sprint ${number}`;
  const goal = input.goal ?? '';
  const rows = await tx.query<{ id: string }>(
    `INSERT INTO sprints (board_id, number, name, goal, start_date, end_date, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
    [boardId, number, name, goal, startDate, endDate, now],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('sprint insert returned no row');
  return ok({ id, number, name, goal, startDate, endDate });
}

/** The `sprint.created` event of a sprint `insertPlannedSprint` stored. `extra` is added by a command
 * that creates the sprint as a side effect. */
export const plannedSprintEvent = (
  s: PlannedSprint,
  undoable: boolean,
  extra?: Record<string, unknown>,
): NewEvent => ({
  entityType: 'sprint',
  entityId: s.id,
  sprintId: s.id,
  entityVersion: 1,
  type: 'sprint.created',
  undoable,
  payload: {
    after: {
      number: s.number,
      name: s.name,
      goal: s.goal,
      state: 'planned',
      startDate: s.startDate,
      endDate: s.endDate,
    },
    ...(extra === undefined ? {} : { extra }),
  },
});

// ---------------------------------------------------------------------------------------------
// sprint.create
// ---------------------------------------------------------------------------------------------

/**
 * Creates a planned sprint (REQ-SPR-01#1, #3, REQ-SPR-04). Member or Owner, Anson allowed,
 * unversioned. The number comes from `board_state.next_sprint_number` (read and bumped in one
 * statement under the board lock, never touching `boards.version`); the name defaults to
 * "Sprint N". The goal is up to 300 characters, empty by default.
 *
 * Without `endDate` the end is the start plus the board's sprint length minus one day, rolled
 * back to the last working day on or before it (`defaultSprintEnd`; Monday to Friday, 14 days,
 * Monday start: the Friday of the second week). Sprint dates are plain dates in the board's zone,
 * so this is calendar arithmetic and the zone never shifts it. The board's current settings are
 * read; `board.update` never rewrites existing sprints.
 *
 * Rules (`validation_failed` with `fields[]`): the end may not be before the start (`endDate`), and
 * the dates (inclusive on both ends) may not overlap a planned or active sprint (`startDate`).
 * Completed and archived sprints do not count. Autonomy: `plan_sprint`.
 *
 * Event `sprint.created` (undoable: the undo archives the planned sprint): `after` holds number,
 * name, goal, state, startDate and endDate. The value is
 * `{sprintId, number, name, startDate, endDate, version}`.
 */
export const sprintCreate = defineCommand({
  name: 'sprint.create',
  input: sprintCreateInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: [],
    groups: [{ name: 'start date', keys: ['startDate'], required: true }],
  },
  preview: (input) =>
    fieldDiffs(Object.entries(input).map(([field, value]) => [field, null, value])),
  actionTypes: (): AutonomyActionType[] => ['plan_sprint'],
  versionOf: null,
  async run(tx, ctx, input) {
    const planned = await insertPlannedSprint(tx, ctx.board.id, ctx.now, input);
    if (!planned.ok) return planned;
    const { id, number, name, startDate, endDate } = planned.value;
    return ok({
      value: { sprintId: id, number, name, startDate, endDate, version: 1 },
      events: [plannedSprintEvent(planned.value, true)],
    });
  },
});

// ---------------------------------------------------------------------------------------------
// sprint.update
// ---------------------------------------------------------------------------------------------

/** The sprint fields `sprint.update` may change, in the fixed order of `extra.fields`. */
const UPDATE_FIELDS = ['name', 'goal', 'startDate', 'endDate', 'notes'] as const;
type UpdateField = (typeof UPDATE_FIELDS)[number];

/** The fields of a request whose value differs from the stored sprint. */
function changedFields(
  input: Partial<Record<UpdateField, string | undefined>>,
  sprint: SprintRecord,
): UpdateField[] {
  return UPDATE_FIELDS.filter((f) => input[f] !== undefined && input[f] !== sprint[f]);
}

const COLUMN: Record<UpdateField, string> = {
  name: 'name',
  goal: 'goal',
  startDate: 'start_date',
  endDate: 'end_date',
  notes: 'notes',
};

/**
 * Edits a sprint (REQ-SPR-01, REQ-SPR-04). Member or Owner, Anson allowed, versioned. The goal
 * (up to 300 characters), name and dates are editable while the sprint is planned or active; the
 * notes also after completion, and a completed sprint accepts nothing else (`invalid_state`, checked
 * after the version check). A field equal to the stored value is dropped; if nothing is left the
 * command succeeds with no bump and no event. Changed dates must keep the end on or after the start
 * (`endDate`) and may not overlap another planned or active sprint (`startDate`, inclusive; the
 * sprint itself, completed and archived sprints are ignored). Only changed dates are checked, so
 * renaming a sprint never fails on an old overlap. `not_found` for an archived sprint or one of
 * another board.
 *
 * Autonomy: `plan_sprint`, or `change_scope_active` instead when the dates of an active sprint
 * change (design 4.3). Event `sprint.updated` (undoable): `before` and `after` hold only the changed
 * fields with their text, `extra.fields` lists them (name, goal, startDate, endDate, notes). The
 * value is `{sprintId, version}`.
 */
export const sprintUpdate = defineCommand({
  name: 'sprint.update',
  overwriteSkipsVersion: true,
  input: sprintUpdateInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['sprintId', 'expectedVersion'],
    groups: [{ name: 'dates', keys: ['startDate', 'endDate'] }],
  },
  preview: (input, state: SprintState_) =>
    fieldDiffs(
      UPDATE_FIELDS.filter((field) => input[field] !== undefined).map((field) => [
        field,
        state.sprint[field],
        input[field],
      ]),
    ),
  actionTypes: (input, state: SprintState_): AutonomyActionType[] => {
    const datesChange = changedFields(input, state.sprint).some(
      (f) => f === 'startDate' || f === 'endDate',
    );
    return state.sprint.state === 'active' && datesChange
      ? ['change_scope_active']
      : ['plan_sprint'];
  },
  async load(tx, ctx, input): Promise<Result<SprintState_>> {
    const sprint = await loadSprint(tx, ctx.board.id, input.sprintId);
    return sprint.ok ? ok({ sprint: sprint.value }) : sprint;
  },
  versionOf: sprintVersion,
  async run(tx, ctx, input, { sprint }) {
    const requested = UPDATE_FIELDS.filter((f) => input[f] !== undefined);
    const allowed = validateSprintUpdate(sprint.state, requested);
    if (!allowed.ok) return allowed;
    const fields = changedFields(input, sprint);
    if (fields.length === 0) {
      return ok({ value: { sprintId: sprint.id, version: sprint.version }, events: [] });
    }

    const next = { ...sprint, ...Object.fromEntries(fields.map((f) => [f, input[f]])) };
    if (fields.includes('startDate') || fields.includes('endDate')) {
      const dates = validateSprintDates(next);
      if (!dates.ok) return dates;
      const clash = validateSprintOverlap(
        await openSprintRanges(tx, ctx.board.id),
        next,
        sprint.id,
      );
      if (!clash.ok) return clash;
    }

    const sets = fields.map((f, i) => `${COLUMN[f]} = $${i + 4}`).join(', ');
    const rows = await tx.query<{ version: number }>(
      `UPDATE sprints SET ${sets}, version = version + 1
        WHERE board_id = $1 AND id = $2 AND archived_at IS NULL AND version = $3
        RETURNING version`,
      [ctx.board.id, sprint.id, sprint.version, ...fields.map((f) => next[f])],
    );
    const version = rows[0]?.version;
    if (version === undefined) throw new Error('sprint update returned no row');
    return ok({
      value: { sprintId: sprint.id, version },
      events: [
        {
          entityType: 'sprint',
          entityId: sprint.id,
          sprintId: sprint.id,
          entityVersion: version,
          type: 'sprint.updated',
          undoable: true,
          payload: {
            before: Object.fromEntries(fields.map((f) => [f, sprint[f]])),
            after: Object.fromEntries(fields.map((f) => [f, next[f]])),
            extra: { fields },
          },
        },
      ],
    });
  },
});

// ---------------------------------------------------------------------------------------------
// sprint.setCapacity
// ---------------------------------------------------------------------------------------------

interface CapacityState {
  sprint: SprintRecord;
  /** The stored row, or null when none was set yet (the defaults apply). */
  prior: { daysOff: number; focusFactor: number } | null;
}

/**
 * Sets one person's capacity for a sprint (REQ-SPR-05#1): `daysOff` in 0.5 steps from 0 to the
 * number of the sprint's working days (the sprint's dates counted with the board's working days
 * today; `validation_failed` on `daysOff` beyond that) and `focusFactor` from 0.1 to 1.0 with two
 * decimals (the default 0.8 applies until a row is set). Member or Owner, Anson allowed,
 * unversioned (`sprint_capacity` has no version and the sprint row is not touched).
 *
 * The person must be an active human who is a live Owner or Member of this board: a Viewer, a
 * removed or deactivated user, Anson and a stranger all get the same `validation_failed` on
 * `userId`. The user row is locked by the pipeline (`lockUserIds`). The sprint must be planned or
 * active; a completed sprint is `invalid_state`; an archived or foreign one `not_found`. The same
 * values again are a no-op (no event).
 *
 * Autonomy: `plan_sprint`. Event `sprint.capacitySet` (undoable): `before` and `after` hold
 * `daysOff` and `focusFactor`; with no earlier row `before` holds the defaults (0 and 0.8) and
 * `extra.created` is true; `extra.userId` names the person. The sprint's `entityVersion` is its
 * current, unchanged version. The value is
 * `{sprintId, userId, daysOff, focusFactor, availableDays, capacityDays}`.
 */
export const sprintSetCapacity = defineCommand({
  name: 'sprint.setCapacity',
  input: sprintSetCapacityInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['sprintId', 'userId'],
    groups: [
      { name: 'days off and focus factor', keys: ['daysOff', 'focusFactor'], required: true },
    ],
  },
  preview: (input, state: CapacityState) =>
    fieldDiffs([
      ['daysOff', state.prior?.daysOff ?? 0, input.daysOff],
      ['focusFactor', state.prior?.focusFactor ?? DEFAULT_FOCUS_FACTOR, input.focusFactor],
    ]),
  actionTypes: (): AutonomyActionType[] => ['plan_sprint'],
  versionOf: null,
  lockUserIds: (input) => [input.userId],
  async load(tx, ctx, input): Promise<Result<CapacityState>> {
    const sprint = await loadSprint(tx, ctx.board.id, input.sprintId);
    if (!sprint.ok) return sprint;
    const user = ctx.users.get(input.userId);
    const members =
      user === undefined || user.kind !== 'human' || !user.isActive
        ? []
        : await tx.query<{ user_id: string }>(
            `SELECT user_id FROM board_members
              WHERE board_id = $1 AND user_id = $2 AND removed_at IS NULL
                AND role IN ('owner', 'member')`,
            [ctx.board.id, input.userId],
          );
    if (members.length === 0) return fieldError('userId', 'must be an active member of this board');
    const prior = await tx.query<{ days_off: string; focus_factor: string }>(
      `SELECT days_off::text AS days_off, focus_factor::text AS focus_factor
         FROM sprint_capacity WHERE sprint_id = $1 AND user_id = $2 AND board_id = $3
          FOR NO KEY UPDATE`,
      [sprint.value.id, input.userId, ctx.board.id],
    );
    const row = prior[0];
    return ok({
      sprint: sprint.value,
      prior:
        row === undefined
          ? null
          : { daysOff: Number(row.days_off), focusFactor: Number(row.focus_factor) },
    });
  },
  async run(tx, ctx, input, { sprint, prior }) {
    if (sprint.state === 'completed') {
      return err(commandError('invalid_state', 'A completed sprint cannot be changed.'));
    }
    const { workingDays } = await boardSprintSettings(tx, ctx.board.id);
    const sprintDays = countWorkingDays(sprint, workingDays);
    const bound = validateDaysOff(input.daysOff, sprintDays);
    if (!bound.ok) return bound;

    const capacity = memberCapacity(sprintDays, {
      daysOff: input.daysOff,
      focusFactor: input.focusFactor,
    });
    const value = {
      sprintId: sprint.id,
      userId: input.userId,
      daysOff: input.daysOff,
      focusFactor: input.focusFactor,
      availableDays: capacity.availableDays,
      capacityDays: capacity.capacityDays,
    };
    if (prior?.daysOff === input.daysOff && prior.focusFactor === input.focusFactor) {
      return ok({ value, events: [] });
    }
    await tx.query(
      `INSERT INTO sprint_capacity
         (board_id, sprint_id, user_id, days_off, focus_factor, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (sprint_id, user_id)
       DO UPDATE SET days_off = EXCLUDED.days_off, focus_factor = EXCLUDED.focus_factor,
                     updated_at = EXCLUDED.updated_at`,
      [ctx.board.id, sprint.id, input.userId, input.daysOff, input.focusFactor, ctx.now],
    );
    const event: NewEvent = {
      entityType: 'sprint',
      entityId: sprint.id,
      sprintId: sprint.id,
      entityVersion: sprint.version,
      type: 'sprint.capacitySet',
      undoable: true,
      payload: {
        before: prior ?? { daysOff: 0, focusFactor: DEFAULT_FOCUS_FACTOR },
        after: { daysOff: input.daysOff, focusFactor: input.focusFactor },
        extra: { userId: input.userId, ...(prior === null ? { created: true } : {}) },
      },
    };
    return ok({ value, events: [event] });
  },
});

// ---------------------------------------------------------------------------------------------
// Capacity summary (used by sprint.start)
// ---------------------------------------------------------------------------------------------

export interface CapacitySummary {
  /** The sprint's dates counted with the board's working days today. */
  workingDays: number;
  /** Active humans who are live Owners or Members of the board. */
  members: number;
  availableDays: number;
  capacityDays: number;
}

/**
 * The team's capacity for a sprint (REQ-SPR-05#2): every active human Owner or Member of the board
 * (a person with no `sprint_capacity` row has the defaults, 0 days off and focus 0.8), their days off
 * clamped to the sprint's working days as they are now (`memberCapacity`, so a stored value that
 * exceeds them after the sprint shrank or the board's working days changed counts as all of them,
 * never as a negative or inflated number). A plain read: the pipeline holds the board lock.
 */
export async function sprintCapacitySummary(
  tx: Tx,
  boardId: string,
  sprint: { id: string; startDate: string; endDate: string },
): Promise<CapacitySummary> {
  const { workingDays } = await boardSprintSettings(tx, boardId);
  const sprintDays = countWorkingDays(sprint, workingDays);
  const people = await tx.query<{ days_off: string; focus_factor: string }>(
    `SELECT COALESCE(c.days_off, 0)::text AS days_off,
            COALESCE(c.focus_factor, ${DEFAULT_FOCUS_FACTOR})::text AS focus_factor
       FROM board_members bm
       JOIN users u ON u.id = bm.user_id AND u.is_active AND u.kind = 'human'
       LEFT JOIN sprint_capacity c
         ON c.sprint_id = $2 AND c.board_id = bm.board_id AND c.user_id = bm.user_id
      WHERE bm.board_id = $1 AND bm.removed_at IS NULL AND bm.role IN ('owner', 'member')`,
    [boardId, sprint.id],
  );
  const total = teamCapacityTotal(
    sprintDays,
    people.map((p) => ({ daysOff: Number(p.days_off), focusFactor: Number(p.focus_factor) })),
  );
  return { workingDays: sprintDays, members: people.length, ...total };
}
