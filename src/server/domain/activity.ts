/**
 * "What Anson did" (design 5.2, REQ-AUTO-05#1, REQ-CMD-10): the board's Anson runs with their
 * events, read from `events` (the `anson_runs` row only adds the task and its status). Plain SQL
 * over a `Queryable`; every query is scoped by `board_id`, every value is a bound parameter, and
 * nothing here writes.
 *
 * A run is the set of events that carry one `run_id` (only Anson's events do; an accepted
 * proposal's events keep the run that proposed them). Runs are listed newest first by their first
 * event: a run's first event never changes, so a keyset cursor on it cannot skip or repeat a run
 * while Anson is still working. Inside a run the events are newest first too, the order `undo.run`
 * reverses them in. What a run entry shows is ids, enums, event types, field names and the
 * one-line `reason` Anson gave for each change; never a prompt, a model reply or a before/after
 * value (the item history route is where a member reads those).
 */
import { z } from 'zod';
import type { Queryable } from '../commands/context.js';
import type { BoardRoleName } from '../commands/types.js';
import { canReadMemory, loadQuotableNotes } from './memory.js';
import { EVENT_JOINS, EVENT_SELECT, mapEvent } from './queries.js';
import type { EventEntry, EventRow } from './queries.js';
import { undoneSql } from './undone.js';

/** The most events one run entry carries; `eventCount` still counts them all. */
export const MAX_RUN_EVENTS = 200;

export interface ActivityRun {
  runId: string;
  /** Time of the run's first event, and of its last. */
  startedAt: string;
  lastEventAt: string;
  trigger: { type: string; ref: string | null } | null;
  /** From the run's `anson_runs` row: its task and status, null when the row is missing. */
  task: string | null;
  status: string | null;
  finishedAt: string | null;
  eventCount: number;
  undoableCount: number;
  undoneCount: number;
  /** Something of the run can still be undone ("Undo run" is offered). */
  undoable: boolean;
  /** The run has undoable events and every one of them was undone. */
  undone: boolean;
  /** Newest first; at most `MAX_RUN_EVENTS`. */
  events: EventEntry[];
  eventsTruncated: boolean;
}

export const activityCursorShape = z.strictObject({
  id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
});
export type ActivityCursor = z.infer<typeof activityCursorShape>;

interface RunRow {
  run_id: string;
  first_id: string;
  started_at: Date;
  last_at: Date;
  event_count: number;
  undoable_count: number;
  undone_count: number;
  trigger_type: string | null;
  trigger_ref: string | null;
  task: string | null;
  status: string | null;
  finished_at: Date | null;
}

/** The two flags of a run entry from its counts. Pure. */
export function runFlags(
  undoableCount: number,
  undoneCount: number,
): { undoable: boolean; undone: boolean } {
  return {
    undoable: undoneCount < undoableCount,
    undone: undoableCount > 0 && undoneCount >= undoableCount,
  };
}

/**
 * Anson's runs on a board, newest first, one page. `before` is the cursor of the previous page
 * (the first event id of its last run). Call it on a read snapshot so the counts and the events of
 * a run come from the same moment.
 */
export async function listActivity(
  db: Queryable,
  board: { id: string; role: BoardRoleName },
  page: { limit: number; before?: ActivityCursor },
): Promise<{ items: ActivityRun[]; next: ActivityCursor | null }> {
  const params: unknown[] = [board.id];
  const bind = (value: unknown): string => `$${params.push(value)}`;
  const having =
    page.before === undefined ? '' : `HAVING min(id) < ${bind(page.before.id)}::bigint`;
  const limit = bind(page.limit + 1);
  const runs = await db.query<RunRow>(
    `WITH page AS (
       SELECT run_id, min(id) AS first_id
         FROM events
        WHERE board_id = $1 AND actor_type = 'anson' AND run_id IS NOT NULL
        GROUP BY run_id
        ${having}
        ORDER BY min(id) DESC
        LIMIT ${limit}
     )
     SELECT p.run_id::text AS run_id, p.first_id::text AS first_id,
            min(e.occurred_at) AS started_at, max(e.occurred_at) AS last_at,
            count(*)::int AS event_count,
            count(*) FILTER (WHERE e.undoable)::int AS undoable_count,
            count(*) FILTER (WHERE e.undoable AND ${undoneSql('e')})::int AS undone_count,
            (array_agg(e.trigger_type ORDER BY e.id))[1] AS trigger_type,
            (array_agg(e.trigger_ref ORDER BY e.id))[1] AS trigger_ref,
            r.task, r.status, r.finished_at
       FROM page p
       JOIN events e ON e.board_id = $1 AND e.actor_type = 'anson' AND e.run_id = p.run_id
       LEFT JOIN anson_runs r ON r.board_id = $1 AND r.id = p.run_id
      GROUP BY p.run_id, p.first_id, r.task, r.status, r.finished_at
      ORDER BY p.first_id DESC`,
    params,
  );
  const more = runs.length > page.limit;
  const shown = more ? runs.slice(0, page.limit) : runs;
  if (shown.length === 0) return { items: [], next: null };

  const eventRows = await db.query<EventRow>(
    `SELECT ${EVENT_SELECT}, NULL::jsonb AS payload
       FROM (
         SELECT ev.*, row_number() OVER (PARTITION BY ev.run_id ORDER BY ev.id DESC) AS rn
           FROM events ev
          WHERE ev.board_id = $1 AND ev.actor_type = 'anson' AND ev.run_id = ANY($2::uuid[])
       ) e${EVENT_JOINS}
      WHERE e.rn <= $3
      ORDER BY e.id DESC`,
    [board.id, shown.map((r) => r.run_id), MAX_RUN_EVENTS],
  );
  const byRun = new Map<string, EventEntry[]>();
  const quotable = eventRows.some((r) => r.reason !== null)
    ? await loadQuotableNotes(db, board)
    : [];
  for (const row of eventRows) {
    const entry = mapEvent(row, false, canReadMemory(board.role), quotable);
    if (entry.runId === null) continue;
    const list = byRun.get(entry.runId) ?? [];
    list.push(entry);
    byRun.set(entry.runId, list);
  }
  const items = shown.map((r): ActivityRun => {
    const events = byRun.get(r.run_id) ?? [];
    return {
      runId: r.run_id,
      startedAt: r.started_at.toISOString(),
      lastEventAt: r.last_at.toISOString(),
      trigger: r.trigger_type === null ? null : { type: r.trigger_type, ref: r.trigger_ref },
      task: r.task,
      status: r.status,
      finishedAt: r.finished_at === null ? null : r.finished_at.toISOString(),
      eventCount: r.event_count,
      undoableCount: r.undoable_count,
      undoneCount: r.undone_count,
      ...runFlags(r.undoable_count, r.undone_count),
      events,
      eventsTruncated: r.event_count > events.length,
    };
  });
  const last = shown.at(-1);
  return { items, next: more && last !== undefined ? { id: Number(last.first_id) } : null };
}
