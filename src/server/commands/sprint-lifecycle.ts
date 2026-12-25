import type { AutonomyActionType } from '../../shared/autonomy.js';
import { sprintCompleteInput, sprintStartInput } from '../../shared/commands/sprints.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import {
  addDays,
  countsAsCompleted,
  isCommitted,
  nextSprintStart,
  validateSprintComplete,
  validateSprintStart,
} from '../domain/rules.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import { compareByNumber, fieldError, loadItems, touch } from './items.js';
import type { ItemRecord } from './items.js';
import {
  boardSprintSettings,
  insertPlannedSprint,
  loadPlannedSprints,
  loadSprint,
  plannedSprintEvent,
  sprintCapacitySummary,
  sprintVersion,
} from './sprint-planning.js';
import type { SprintRecord } from './sprint-planning.js';
import { itemSnap } from './snap.js';
import type { NewEvent } from './types.js';

/** A second start racing the first would hit the partial unique index of design 3.2
 * (`sprints_one_active_idx`); it means the same as the pre-check under the board lock. */
const LIFECYCLE_CONSTRAINT_ERRORS = { sprints_one_active_idx: 'invalid_state' } as const;

/** The unarchived items of a sprint, locked (`loadItems`, id order) after the sprint rows. */
async function loadSprintItems(tx: Tx, boardId: string, sprintId: string): Promise<ItemRecord[]> {
  const ids = await tx.query<{ id: string }>(
    `SELECT id FROM items
      WHERE board_id = $1 AND sprint_id = $2 AND archived_at IS NULL ORDER BY id`,
    [boardId, sprintId],
  );
  const loaded = await loadItems(
    tx,
    boardId,
    ids.map((r) => r.id),
  );
  // Locked in id order above; handed back in item order, so events come out in item order.
  return ids.flatMap((r) => loaded.get(r.id) ?? []).sort(compareByNumber);
}

/** Points of the items, 0 for an unestimated one. Points are multiples of 0.5, so the sum is exact. */
const sumPoints = (items: readonly ItemRecord[]): number =>
  items.reduce((sum, i) => sum + (i.points ?? 0), 0);

// ---------------------------------------------------------------------------------------------
// sprint.start
// ---------------------------------------------------------------------------------------------

interface StartState {
  sprint: SprintRecord;
  items: ItemRecord[];
  /** Another active sprint of the board, if any. */
  otherActiveId: string | null;
}

/**
 * Starts a planned sprint (REQ-SPR-02). Member or Owner, Anson allowed, versioned, autonomy
 * `commit_sprint`. Locks: the sprint, any other active sprint, then the sprint's items (id order).
 *
 * Rules, checked after the version check: the sprint must be planned (`invalid_state`: an active or
 * completed one cannot start, so a completed sprint is never restarted); no other sprint may be
 * active (`invalid_state`, pre-checked under the board lock, and the partial unique index
 * `sprints_one_active_idx` is mapped to the same code); a sprint with no committed items (see
 * below) is `validation_failed` (field `allowEmpty`) unless `allowEmpty` is true. An archived or
 * foreign sprint is `not_found`.
 *
 * Committed items are the unarchived items of the sprint that are neither in a Parking Lot column
 * (in no scope, design 3.2) nor already in a Done-group column (so `remaining(d_0)` equals
 * `committed_points`, design 10.2). Both kinds stay in the sprint.
 *
 * Effects, in one transaction: `state = 'active'`, `started_at` = command time, `start_no` + 1 (so
 * an undo-then-restart gets a new commitment set), `committed_points` and `committed_item_count`
 * (an item with no points counts 0 points), the version + 1, and one `sprint_commitments` row per
 * committed item with its points at this moment under the new `start_no`.
 * Scope changes afterwards are `item.sprintSet` events with `extra.scopeChange` (P2-09).
 *
 * Event `sprint.started` (undoable): `before` holds `state: 'planned'` with `startedAt`,
 * `committedPoints` and `committedItemCount` null (what an undo restores); `after` holds the new
 * state, `startedAt` (ISO time), `committedPoints` and `committedItemCount`; `extra` holds
 * `startNo` and `capacity` (`{workingDays, members, availableDays, capacityDays}`, the team's
 * capacity at start with each person's days off clamped to the sprint's working days). The value is
 * `{sprintId, version, startNo, startedAt, committedPoints, committedItemCount, capacity}`.
 */
export const sprintStart = defineCommand({
  name: 'sprint.start',
  overwriteSkipsVersion: true,
  input: sprintStartInput,
  minRole: 'member',
  ansonAllowed: true,
  preview: () => fieldDiffs([['state', 'planned', 'active']]),
  constraintErrors: LIFECYCLE_CONSTRAINT_ERRORS,
  actionTypes: (): AutonomyActionType[] => ['commit_sprint'],
  approvalTarget: (_input, state: StartState) => ({
    kind: 'sprint',
    name: state.sprint.name,
    keywords: ['start', 'commit', 'begin'],
  }),
  async load(tx, ctx, input): Promise<Result<StartState>> {
    const boardId = ctx.board.id;
    const sprint = await loadSprint(tx, boardId, input.sprintId);
    if (!sprint.ok) return sprint;
    const others = await tx.query<{ id: string }>(
      `SELECT id FROM sprints
        WHERE board_id = $1 AND state = 'active' AND archived_at IS NULL AND id <> $2
        ORDER BY id FOR NO KEY UPDATE`,
      [boardId, sprint.value.id],
    );
    const items = await loadSprintItems(tx, boardId, sprint.value.id);
    return ok({ sprint: sprint.value, items, otherActiveId: others[0]?.id ?? null });
  },
  versionOf: sprintVersion,
  async run(tx, ctx, input, { sprint, items: sprintItems, otherActiveId }) {
    // Parking Lot items count in no scope (design 3.2, 10.1) and an item already Done has no
    // remaining work (10.2): neither is committed, and a sprint holding only those is empty. They
    // stay in the sprint; a parked item carries over at completion, a Done item stays.
    const items = sprintItems.filter((i) => isCommitted(i.group));
    const allowed = validateSprintStart({
      state: sprint.state,
      hasActiveSprint: otherActiveId !== null,
      itemCount: items.length,
      ...(input.allowEmpty === undefined ? {} : { allowEmpty: input.allowEmpty }),
    });
    if (!allowed.ok) return allowed;

    const committedPoints = sumPoints(items);
    const committedItemCount = items.length;
    const rows = await tx.query<{ version: number; start_no: number }>(
      `UPDATE sprints
          SET state = 'active', started_at = $3, start_no = start_no + 1,
              committed_points = $4, committed_item_count = $5, version = version + 1
        WHERE board_id = $1 AND id = $2 AND state = 'planned' AND archived_at IS NULL
          AND version = $6
        RETURNING version, start_no`,
      [ctx.board.id, sprint.id, ctx.now, committedPoints, committedItemCount, sprint.version],
    );
    const updated = rows[0];
    if (updated === undefined) throw new Error('sprint start updated no row');
    if (items.length > 0) {
      await tx.query(
        `INSERT INTO sprint_commitments (board_id, sprint_id, start_no, item_id, points, created_at)
         SELECT $1, $2, $3, t.item_id, t.points, $4
           FROM unnest($5::uuid[], $6::numeric[]) AS t(item_id, points)`,
        [
          ctx.board.id,
          sprint.id,
          updated.start_no,
          ctx.now,
          items.map((i) => i.id),
          items.map((i) => i.points),
        ],
      );
    }
    const capacity = await sprintCapacitySummary(tx, ctx.board.id, sprint);
    const startedAt = ctx.now.toISOString();
    return ok({
      value: {
        sprintId: sprint.id,
        version: updated.version,
        startNo: updated.start_no,
        startedAt,
        committedPoints,
        committedItemCount,
        capacity,
      },
      events: [
        {
          entityType: 'sprint',
          entityId: sprint.id,
          sprintId: sprint.id,
          entityVersion: updated.version,
          type: 'sprint.started',
          undoable: true,
          payload: {
            before: {
              state: 'planned',
              startedAt: null,
              committedPoints: null,
              committedItemCount: null,
            },
            after: { state: 'active', startedAt, committedPoints, committedItemCount },
            extra: { startNo: updated.start_no, capacity },
          },
        },
      ],
    });
  },
});

// ---------------------------------------------------------------------------------------------
// sprint.complete
// ---------------------------------------------------------------------------------------------

interface CompleteState {
  sprint: SprintRecord;
  items: ItemRecord[];
  /** The board's planned sprints, the next one first (start date, then number). */
  planned: SprintRecord[];
}

/** Today's date in the board's time zone (`YYYY-MM-DD`). */
function boardToday(now: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * Completes the active sprint (REQ-SPR-03). Member or Owner, Anson allowed, versioned, autonomy
 * `complete_sprint`. Locks: the sprint, the board's planned sprints (id order), then the sprint's
 * items (id order).
 *
 * Rules, checked after the version check: the sprint must be active (`invalid_state`; so a
 * completed sprint cannot be completed twice and a planned one cannot skip the start). Items in a
 * Done-group column stay in the sprint; every other unarchived item of the sprint (To Do, In
 * Progress, Review, Parking Lot) carries over to the target of its `carryOver` entry, else
 * `defaultCarryOver`, else `next_sprint`. A `carryOver` entry may name only an item of this sprint
 * (`validation_failed` on `carryOver.N.itemId`, also for an unknown or foreign id, a duplicate and an
 * archived item) and, as `to`, a planned sprint of this board (`not_found` for an unknown, foreign
 * or archived sprint, `invalid_state` for an active or completed one, so the sprint being completed
 * cannot be named). An entry for an item that is already Done is accepted and has no effect (the
 * item stays).
 *
 * `next_sprint` is the planned sprint with the earliest start date (then number). If none is
 * planned and at least one item needs it, `sprint.complete` creates one with `insertPlannedSprint`:
 * the default name and goal, the first date with the board's sprint start weekday on or after the
 * day after the completed sprint's end date (and not before today in the board's zone), and the
 * board's sprint length. `backlog` sets `sprint_id` to null. Nothing is created when nothing needs
 * the next sprint.
 *
 * Effects, in one transaction: each carried item gets `sprint_id`, version + 1 and one
 * `item.sprintSet` event; the sprint becomes `completed` with `completed_at` = command time,
 * `completed_points` and `completed_item_count` (the Done-group items for which
 * `countsAsCompleted` holds: committed at the start, or finished after it; an item already Done at
 * the start or when added to the sprint is outside its accounting, design 10.1) and version + 1. All events share the command id. The moves are written here, not through `item.setSprint`
 * (which refuses to touch a completed sprint's items); they carry no `scopeChange` marker, because
 * completion is not a scope change.
 *
 * Events, in order: `sprint.created` (only when the next sprint was created; `undoable: false`,
 * `extra.createdBy: 'sprint.complete'`), one `item.sprintSet` per carried item (`undoable: false`:
 * an undo of the completion restores them, a lone undo would be refused because the sprint is
 * completed; `events.sprint_id` is the completed sprint, `before.sprintId` it, `after.sprintId` the
 * target or null, `snap` as always, `extra.carryOver = {fromSprintId, toSprintId}`), and last
 * `sprint.completed` (undoable): `before` has `state: 'active'` with `completedPoints` and
 * `completedItemCount` null, `after` the completed state with `completedAt`, `completedPoints` and
 * `completedItemCount`, `extra` has `carriedItemCount`, `carriedPoints`, `doneItemCount` and
 * `createdSprintId` (null when no sprint was created). The value is `{sprintId, version,
 * completedAt, completedPoints, completedItemCount, carried: [{itemId, sprintId}], createdSprintId}`.
 */
export const sprintComplete = defineCommand({
  name: 'sprint.complete',
  overwriteSkipsVersion: true,
  input: sprintCompleteInput,
  minRole: 'member',
  ansonAllowed: true,
  preview: () => fieldDiffs([['state', 'active', 'completed']]),
  constraintErrors: LIFECYCLE_CONSTRAINT_ERRORS,
  actionTypes: (): AutonomyActionType[] => ['complete_sprint'],
  approvalTarget: (_input, state: CompleteState) => ({
    kind: 'sprint',
    name: state.sprint.name,
    keywords: ['complete'],
  }),
  async load(tx, ctx, input): Promise<Result<CompleteState>> {
    const boardId = ctx.board.id;
    const sprint = await loadSprint(tx, boardId, input.sprintId);
    if (!sprint.ok) return sprint;
    const planned = await loadPlannedSprints(tx, boardId);
    const items = await loadSprintItems(tx, boardId, sprint.value.id);
    return ok({ sprint: sprint.value, items, planned });
  },
  versionOf: sprintVersion,
  async run(tx, ctx, input, { sprint, items, planned }) {
    const boardId = ctx.board.id;
    const allowed = validateSprintComplete(sprint.state);
    if (!allowed.ok) return allowed;

    // Validate every entry first, so one bad entry changes nothing.
    const inSprint = new Set(items.map((i) => i.id));
    const plannedIds = new Set(planned.map((p) => p.id));
    const explicit = new Map<string, string>();
    for (const [n, entry] of (input.carryOver ?? []).entries()) {
      if (!inSprint.has(entry.itemId)) {
        return fieldError(`carryOver.${n}.itemId`, 'must be an item of this sprint');
      }
      if (explicit.has(entry.itemId)) {
        return fieldError(`carryOver.${n}.itemId`, 'is listed more than once');
      }
      if (entry.to !== 'next_sprint' && entry.to !== 'backlog' && !plannedIds.has(entry.to)) {
        const rows = await tx.query<{ state: string }>(
          'SELECT state FROM sprints WHERE board_id = $1 AND id = $2 AND archived_at IS NULL',
          [boardId, entry.to],
        );
        return rows.length === 0
          ? err(commandError('not_found', 'Sprint not found.'))
          : err(commandError('invalid_state', 'Items can only carry over to a planned sprint.'));
      }
      explicit.set(entry.itemId, entry.to);
    }

    const done = items.filter((i) => i.group === 'done');
    // Pre-done rule (design 10.1): an item already Done when the sprint started, or when it was
    // added to the active sprint, is outside the sprint's accounting and counts in no completed
    // total (`countsAsCompleted`: committed at the start, or finished strictly after it).
    const doneRows = await tx.query<{
      id: string;
      done_at: Date | null;
      started_at: Date;
      committed: boolean;
    }>(
      `SELECT i.id, i.done_at, s.started_at, c.item_id IS NOT NULL AS committed
         FROM items i
         JOIN sprints s ON s.board_id = i.board_id AND s.id = $2
         LEFT JOIN sprint_commitments c
           ON c.sprint_id = s.id AND c.start_no = s.start_no AND c.item_id = i.id
        WHERE i.board_id = $1 AND i.id = ANY($3::uuid[])`,
      [boardId, sprint.id, done.map((i) => i.id)],
    );
    const finishedIds = new Set(
      doneRows
        .filter((r) =>
          countsAsCompleted({ committed: r.committed, doneAt: r.done_at }, r.started_at),
        )
        .map((r) => r.id),
    );
    const counted = done.filter((i) => finishedIds.has(i.id));
    const unfinished = items.filter((i) => i.group !== 'done');
    const choice = (i: ItemRecord): string =>
      explicit.get(i.id) ?? input.defaultCarryOver ?? 'next_sprint';

    const events: NewEvent[] = [];
    let nextSprint: { id: string } | null = planned[0] ?? null;
    let createdSprintId: string | null = null;
    if (nextSprint === null && unfinished.some((i) => choice(i) === 'next_sprint')) {
      const settings = await boardSprintSettings(tx, boardId);
      const earliest = addDays(sprint.endDate, 1);
      const today = boardToday(ctx.now, settings.timezone);
      const created = await insertPlannedSprint(tx, boardId, ctx.now, {
        startDate: nextSprintStart(earliest > today ? earliest : today, settings.sprintStartDow),
      });
      if (!created.ok) return created;
      nextSprint = created.value;
      createdSprintId = created.value.id;
      events.push(plannedSprintEvent(created.value, false, { createdBy: 'sprint.complete' }));
    }

    const carried: { itemId: string; sprintId: string | null }[] = [];
    for (const item of unfinished) {
      const target = choice(item);
      const toSprintId =
        target === 'backlog' ? null : target === 'next_sprint' ? nextSprint?.id : target;
      if (toSprintId === undefined) throw new Error('next sprint was not resolved');
      const version = await touch(tx, boardId, item, ctx.now, 'sprint_id = $4', [toSprintId]);
      carried.push({ itemId: item.id, sprintId: toSprintId });
      events.push({
        entityType: 'item',
        entityId: item.id,
        sprintId: sprint.id,
        entityVersion: version,
        type: 'item.sprintSet',
        undoable: false,
        payload: {
          before: { sprintId: sprint.id },
          after: { sprintId: toSprintId },
          snap: itemSnap({
            group: item.group,
            points: item.points,
            sprintId: toSprintId,
            archived: false,
            columnId: item.columnId,
          }),
          extra: { carryOver: { fromSprintId: sprint.id, toSprintId } },
        },
      });
    }

    const completedPoints = sumPoints(counted);
    const completedItemCount = counted.length;
    const rows = await tx.query<{ version: number }>(
      `UPDATE sprints
          SET state = 'completed', completed_at = $3, completed_points = $4,
              completed_item_count = $5, version = version + 1
        WHERE board_id = $1 AND id = $2 AND state = 'active' AND archived_at IS NULL
          AND version = $6
        RETURNING version`,
      [boardId, sprint.id, ctx.now, completedPoints, completedItemCount, sprint.version],
    );
    const version = rows[0]?.version;
    if (version === undefined) throw new Error('sprint complete updated no row');
    const completedAt = ctx.now.toISOString();
    events.push({
      entityType: 'sprint',
      entityId: sprint.id,
      sprintId: sprint.id,
      entityVersion: version,
      type: 'sprint.completed',
      undoable: true,
      payload: {
        before: {
          state: 'active',
          completedAt: null,
          completedPoints: null,
          completedItemCount: null,
        },
        after: { state: 'completed', completedAt, completedPoints, completedItemCount },
        extra: {
          carriedItemCount: unfinished.length,
          carriedPoints: sumPoints(unfinished),
          doneItemCount: completedItemCount,
          createdSprintId,
        },
      },
    });
    return ok({
      value: {
        sprintId: sprint.id,
        version,
        completedAt,
        completedPoints,
        completedItemCount,
        carried,
        createdSprintId,
      },
      events,
    });
  },
});
