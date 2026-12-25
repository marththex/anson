import { undoRunInput } from '../../shared/commands/undo.js';
import { commandError } from '../../shared/errors.js';
import type { FieldError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { mergeRuns } from './apply.js';
import { defineCommand } from './define.js';
import { undoing, undoStoredEvent } from './undo.js';
import type { UndoneEvent } from './undo.js';
import {
  plainReason,
  readRunEventRefs,
  readRunEvents,
  undoConflict,
  usersOf,
} from './undo-inverse.js';
import type { RunEventRef, StoredEvent } from './undo-inverse.js';
import { eventActorFields, insertEvents } from './events.js';
import type { InsertedEvent } from './events.js';
import type { CommandRun, RunContext } from './types.js';

/**
 * `undo.run` (design 4.4, REQ-CMD-07#3, REQ-AUTO-05#1): a person reverses every undoable event of
 * one Anson run, newest first, in one transaction. All or nothing:
 *
 * - **Who and what.** Only a member (an Owner, or an Admin who acts as one) may call it; Anson may
 *   not (`ansonAllowed` is false). The events come from the run id *on this board* and Anson's own
 *   actor type, so another board's run is simply not found, and the reversal only reaches the
 *   entities those events name. A person is acting, so no autonomy resolver, pause or budget check
 *   applies; the events it writes name the person (trigger `manual`, no reason, no run id) and
 *   carry `undo_of` = the original event. Each reversal is an ordinary command applied through
 *   `applyCommand` for the acting person, so it needs the role of the command that undoes the
 *   original change (today `member` for every undoable command, as the original was). A refusal on
 *   role (`forbidden`) is returned as it is and applies nothing. (No undoable command needs more
 *   than `member` today, so that branch is covered by the `settleRun` unit test, not end to end.)
 * - **Field level versus event level.** Following 4.4 and `undo.event`: inside one event, a field
 *   that a person (or a later event outside the run) changed again is left alone and reported in
 *   `skipped`; the rest of that event is restored. An event with nothing left to restore, or that
 *   the current rules refuse (the item was archived, the sprint completed, ...) is a conflict, and
 *   any conflict applies nothing: the answer is `undo_conflict` listing every conflicting event
 *   (`events.<id>` and a plain reason). Each event is tried in its own savepoint, so one conflict
 *   does not hide the next. Later (older) events are judged on the state the newer undos leave:
 *   the rows, and also the `events` table, because each reversal is written as soon as it is
 *   applied (`CommandRun.written`, same `command_id`), so the guards that read events (a live
 *   undo, the net effect since a sprint start) see it exactly as after a separate `undo.event`.
 *   The list of conflicts is the set of events that would stop the run, not a promise that fixing
 *   one fixes all. A conflict rolls the whole transaction back, written events included.
 * - **Left out, and said so.** Events of the run that cannot be undone (proposal lifecycle events,
 *   reports, decisions, retro events, ...), events that were undone already (at any depth of undo
 *   of undo, `domain/undone.ts`) and cascade children covered by their root are not reversed; they
 *   are reported in `skippedEvents`. A run with nothing to reverse is an `undo_conflict`. A pending
 *   proposal of the run stays pending (a proposal is not a change), and the call is allowed while
 *   the run is still `running` (design 4.4).
 * - **Undo of an undo.** The events written here are undoable like any other, so a person can undo
 *   them with `undo.event` (newest first) and the original events become undoable again.
 */

/** Why an event of the run was not reversed. */
export type SkippedEventReason = 'not_undoable' | 'already_undone' | 'via_parent';

export interface SkippedEvent {
  eventId: number;
  type: string;
  reason: SkippedEventReason;
}

export interface UndoRunValue {
  runId: string;
  /** The events that were undone, newest first. */
  undoneEventIds: number[];
  /** Events that were undone only in part: the fields left alone because they changed again. */
  skipped: { eventId: number; fields: string[] }[];
  /** Events of the run that were not reversed at all, newest first. */
  skippedEvents: SkippedEvent[];
}

/** How the events of a run split: those to reverse, and those left out with the reason. */
export function sortRunEvents(refs: readonly RunEventRef[]): {
  pending: number[];
  skippedEvents: SkippedEvent[];
} {
  const pending: number[] = [];
  const skippedEvents: SkippedEvent[] = [];
  for (const ref of refs) {
    if (!ref.undoable)
      skippedEvents.push({ eventId: ref.id, type: ref.type, reason: 'not_undoable' });
    else if (ref.undone) {
      skippedEvents.push({ eventId: ref.id, type: ref.type, reason: 'already_undone' });
    } else pending.push(ref.id);
  }
  return { pending, skippedEvents };
}

/** Splits off the events a cascade root covers: a child archived (or unarchived) together with its
 * parent in one command has its own event (`extra.viaParentId`), but the parent's reversal brings
 * the children back with it, exactly as one `undo.event` on the root does: it restores the children
 * named by the cascade's own events (`undo.itemUnarchive`), never ones found by `command_id`, which
 * every reversal of this call shares. Reversing the child's event on its own as well would restore
 * the children first and leave the parent's reversal without `childCount`, which breaks undoing the
 * undo. Only a child whose root
 * event is also among `events` is covered; a child archived by another command is its own change.
 * Pure. */
export function splitCovered(events: readonly StoredEvent[]): {
  own: StoredEvent[];
  covered: SkippedEvent[];
} {
  const roots = new Set(
    events
      .filter((e) => Number(e.extra.childCount ?? 0) > 0)
      .map((e) => `${e.commandId}|${e.type}|${e.entityId}`),
  );
  const own: StoredEvent[] = [];
  const covered: SkippedEvent[] = [];
  for (const e of events) {
    const parent = e.extra.viaParentId;
    if (typeof parent === 'string' && roots.has(`${e.commandId}|${e.type}|${parent}`)) {
      covered.push({ eventId: e.id, type: e.type, reason: 'via_parent' });
    } else own.push(e);
  }
  return { own, covered };
}

/** What `undo.run` says when nothing is left to reverse. */
export function nothingToUndo(refs: readonly RunEventRef[]): string {
  if (refs.length === 0)
    return 'There is nothing to undo: no changes by Anson were found for this run.';
  if (refs.some((r) => r.undoable))
    return 'There is nothing left to undo: this run was undone already.';
  return 'There is nothing to undo: none of the changes of this run can be undone.';
}

/** One event's attempt, for `settleRun`. */
export interface EventAttempt {
  eventId: number;
  result: Result<UndoneEvent>;
}

/**
 * Decides a whole run from its per-event attempts: all reversed, or an error that applies nothing.
 * A refusal on role (`forbidden`, `unauthenticated`) is the whole answer, because the person may
 * not do it at all; any other failure is a conflict of its event, and every conflict is listed.
 */
export function settleRun(attempts: readonly EventAttempt[]): Result<UndoneEvent[]> {
  const done: UndoneEvent[] = [];
  const conflicts: FieldError[] = [];
  for (const { eventId, result } of attempts) {
    if (result.ok) done.push(result.value);
    else if (result.error.code === 'forbidden' || result.error.code === 'unauthenticated') {
      return err(result.error);
    } else conflicts.push({ path: `events.${eventId}`, message: plainReason(result.error) });
  }
  if (conflicts.length > 0) {
    return err(
      commandError(
        'undo_conflict',
        `${conflicts.length} of ${attempts.length} changes cannot be undone, so nothing was undone.`,
        { fields: conflicts },
      ),
    );
  }
  return ok(done);
}

/**
 * Undoes the run in the caller's transaction (the board lock is held). On any error the caller's
 * transaction must roll back, which the pipeline does for an error result.
 */
export async function undoRunEvents(
  tx: Tx,
  ctx: RunContext,
  runId: string,
): Promise<Result<CommandRun<UndoRunValue>>> {
  const refs = await readRunEventRefs(tx, ctx.board.id, runId);
  const { pending, skippedEvents } = sortRunEvents(refs);
  if (pending.length === 0) return undoConflict(nothingToUndo(refs));
  const wanted = new Set(pending);
  const { own: events, covered } = splitCovered(
    (await readRunEvents(tx, ctx.board.id, runId)).filter((e) => wanted.has(e.id)),
  );
  skippedEvents.push(...covered);
  skippedEvents.sort((a, b) => b.eventId - a.eventId);

  const attempts: EventAttempt[] = [];
  const reversals: CommandRun<null>[] = [];
  const written: InsertedEvent[] = [];
  for (const [n, ev] of events.entries()) {
    await tx.query(`SAVEPOINT undo_event_${n}`);
    const result = await undoStoredEvent(tx, ctx, ev);
    if (result.ok) {
      // The reversal is written now, not when the command returns: the guards of the next
      // (older) event read the `events` table (a live undo, the net effect since a sprint start),
      // so they must see what this one undid, exactly as after a separate `undo.event`.
      const merged = mergeRuns(null, result.value.runs, undoing(result.value));
      written.push(
        ...(await insertEvents(tx, {
          boardId: ctx.board.id,
          commandId: ctx.commandId,
          now: ctx.now,
          actor: eventActorFields(ctx.actor),
          events: merged.events,
        })),
      );
      reversals.push({ ...merged, events: [] });
    }
    await tx.query(
      result.ok ? `RELEASE SAVEPOINT undo_event_${n}` : `ROLLBACK TO SAVEPOINT undo_event_${n}`,
    );
    attempts.push({ eventId: ev.id, result });
    // A person who may not do this at all gets that answer at once, not a list.
    if (
      !result.ok &&
      (result.error.code === 'forbidden' || result.error.code === 'unauthenticated')
    ) {
      break;
    }
  }
  const settled = settleRun(attempts);
  if (!settled.ok) return settled;
  const done = settled.value;
  const value: UndoRunValue = {
    runId,
    undoneEventIds: done.map((d) => d.eventId),
    skipped: done
      .filter((d) => d.skippedFields.length > 0)
      .map((d) => ({ eventId: d.eventId, fields: d.skippedFields })),
    skippedEvents,
  };
  // The events are already written (in order, each naming the original it undoes); the pipeline
  // adds their ids to the outcome and notifies. The audit rows and notifications of the steps join.
  return ok({ ...mergeRuns(value, reversals), written });
}

/** `undo.run` (member). Value `{runId, undoneEventIds, skipped, skippedEvents}`; the new events are
 * in the outcome's `eventIds`. */
export const undoRun = defineCommand({
  name: 'undo.run',
  input: undoRunInput,
  minRole: 'member',
  versionOf: null,
  lockUserIdsFrom: async (tx, boardId, input) =>
    (await readRunEvents(tx, boardId, input.runId)).flatMap(usersOf),
  run: (tx, ctx, input) => undoRunEvents(tx, ctx, input.runId),
});
