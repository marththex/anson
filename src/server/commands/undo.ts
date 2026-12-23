import { undoEventInput, undoRunInput } from '../../shared/commands/undo.js';
import { commandError } from '../../shared/errors.js';
import type { FieldError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { applyCommand, mergeRuns } from './apply.js';
import { defineCommand } from './define.js';
import { itemArchive, itemUnarchive } from './item-archive.js';
import { itemMove, itemRank, itemSetSprint } from './item-moves.js';
import { itemAssign, itemToggleCriterion, itemUpdate } from './items.js';
import { itemLink, itemUnlink } from './links.js';
import { sprintUpdate } from './sprint-planning.js';
import { INTERNAL_UNDO_COMMANDS } from './undo-commands.js';
import {
  asUndoConflict,
  hasLiveUndo,
  planUndo,
  plainReason,
  readEvent,
  readRunEvents,
  undoConflict,
  usersOf,
} from './undo-inverse.js';
import type { StoredEvent } from './undo-inverse.js';
import type { AnyCommandDef, CommandRun, RunContext } from './types.js';

/**
 * Undo as a new command (design 4.4, REQ-CMD-07). `undo.event` builds the inverse of one event
 * (`undo-inverse.ts`) and applies its steps inside its own transaction through `applyCommand`, so
 * the inverse goes through the same permission check, version check and event writing as any
 * command; every event it writes carries `undo_of` = the original event id. The acting person is
 * the actor, and the events keep that person's trigger (a manual click), so an undo of a change
 * made by Anson needs no autonomy check (a person is acting).
 *
 * The steps are public commands (`item.update`, `item.move`, ...) and the internal-only inverses of
 * `undo-commands.ts`. The internal ones are looked up in this module's own table, never in the
 * registry, so nothing outside an undo can run them.
 */

/** The commands a plan may name. The public ones keep their own rules (a Viewer or an archived item
 * is refused by them); the internal ones are not in the registry. */
const STEP_DEFS: ReadonlyMap<string, AnyCommandDef> = new Map(
  [
    itemUpdate,
    itemToggleCriterion,
    itemAssign,
    itemMove,
    itemRank,
    itemSetSprint,
    itemArchive,
    itemUnarchive,
    itemLink,
    itemUnlink,
    sprintUpdate,
    ...INTERNAL_UNDO_COMMANDS,
  ].map((def) => [def.name, def]),
);

/** The result of undoing one event: the runs of its steps, to be merged by the caller. */
export interface UndoneEvent {
  eventId: number;
  runs: CommandRun<unknown>[];
  /** Fields left alone because they changed again since the event. */
  skippedFields: string[];
}

/**
 * Undoes one stored event in the caller's transaction (the board lock is held). The event must be
 * undoable and not already undone (an undo that was itself undone does not count). Returns the
 * runs of the inverse steps, or an `undo_conflict` with a plain reason: not undoable, already
 * undone, nothing restorable, or a replay the current rules refuse (an assignee who left, an
 * archived parent, an archived end of a link, a completed or archived sprint, an archived column).
 * Reusable: `undo.run` calls it once per event (Phase 3 undoes Anson runs through it).
 */
export async function undoStoredEvent(
  tx: Tx,
  ctx: RunContext,
  ev: StoredEvent,
): Promise<Result<UndoneEvent>> {
  if (!ev.undoable) return undoConflict('This change cannot be undone.');
  if (await hasLiveUndo(tx, ctx.board.id, ev.id)) {
    return undoConflict('This change was undone already.');
  }
  const planned = await planUndo(tx, ctx, ev);
  if (!planned.ok) return planned;
  const runs: CommandRun<unknown>[] = [];
  for (const step of planned.value.steps) {
    const def = STEP_DEFS.get(step.command);
    if (def === undefined) throw new Error(`undo step names an unknown command: ${step.command}`);
    const ran = await applyCommand(tx, def, step.input, ctx);
    if (!ran.ok) return err(asUndoConflict(ran.error));
    runs.push(ran.value);
  }
  if (runs.every((r) => r.events.length === 0)) {
    return undoConflict('There is nothing left to undo.');
  }
  return ok({ eventId: ev.id, runs, skippedFields: planned.value.skippedFields });
}

/** Every event an undo writes names the event it undoes. */
const undoing =
  (eventId: number) =>
  <E extends { undoOf?: number | null }>(event: E): E => ({ ...event, undoOf: eventId });

/**
 * `undo.event` (member): undoes one event. Value `{eventId, skippedFields}`; the new events are in
 * the outcome's `eventIds`. Errors: `not_found` for an event of another board, `undo_conflict` for
 * everything described at `undoStoredEvent`.
 */
export const undoEvent = defineCommand({
  name: 'undo.event',
  input: undoEventInput,
  minRole: 'member',
  versionOf: null,
  lockUserIdsFrom: async (tx, boardId, input) => {
    const ev = await readEvent(tx, boardId, input.eventId);
    return ev === null ? [] : usersOf(ev);
  },
  async run(tx, ctx, input) {
    const ev = await readEvent(tx, ctx.board.id, input.eventId);
    if (ev === null) return err(commandError('not_found', 'Event not found.'));
    const undone = await undoStoredEvent(tx, ctx, ev);
    if (!undone.ok) return undone;
    const { runs, skippedFields } = undone.value;
    return ok(mergeRuns({ eventId: ev.id, skippedFields }, runs, undoing(ev.id)));
  },
});

export interface UndoRunValue {
  runId: string;
  /** The events that were undone, newest first. */
  undoneEventIds: number[];
  skipped: { eventId: number; fields: string[] }[];
}

/**
 * Undoes every undoable event of one run, newest first, in the caller's transaction: all or
 * nothing. An event that was undone already is left out. Each event is tried under a savepoint, so
 * one conflict does not hide the next: when any event conflicts the result is an `undo_conflict`
 * whose `fields` list every conflicting event (`events.<id>` and the reason), and the caller's
 * transaction rolls back, so nothing is applied. Phase 3 calls this for an Anson run.
 */
export async function undoRunEvents(
  tx: Tx,
  ctx: RunContext,
  runId: string,
): Promise<Result<CommandRun<UndoRunValue>>> {
  const events = await readRunEvents(tx, ctx.board.id, runId);
  const pending: StoredEvent[] = [];
  for (const ev of events) {
    if (!(await hasLiveUndo(tx, ctx.board.id, ev.id))) pending.push(ev);
  }
  if (pending.length === 0) return undoConflict('There is nothing to undo in this run.');

  const done: UndoneEvent[] = [];
  const conflicts: FieldError[] = [];
  for (const [n, ev] of pending.entries()) {
    await tx.query(`SAVEPOINT undo_event_${n}`);
    const res = await undoStoredEvent(tx, ctx, ev);
    if (res.ok) {
      await tx.query(`RELEASE SAVEPOINT undo_event_${n}`);
      done.push(res.value);
    } else {
      await tx.query(`ROLLBACK TO SAVEPOINT undo_event_${n}`);
      conflicts.push({ path: `events.${ev.id}`, message: plainReason(res.error) });
    }
  }
  if (conflicts.length > 0) {
    return err(
      commandError(
        'undo_conflict',
        `${conflicts.length} of ${pending.length} changes cannot be undone, so nothing was undone.`,
        { fields: conflicts },
      ),
    );
  }
  const value: UndoRunValue = {
    runId,
    undoneEventIds: done.map((d) => d.eventId),
    skipped: done
      .filter((d) => d.skippedFields.length > 0)
      .map((d) => ({ eventId: d.eventId, fields: d.skippedFields })),
  };
  // Each event's steps are merged in order, every event naming the original it undoes.
  const merged = done.map((d) => mergeRuns(null, d.runs, undoing(d.eventId)));
  return ok(mergeRuns(value, merged));
}

/**
 * `undo.run` (member): reverses every undoable event of one run (REQ-CMD-07#3), newest first, in
 * one transaction. Any conflict applies nothing and lists the conflicts (see `undoRunEvents`).
 */
export const undoRun = defineCommand({
  name: 'undo.run',
  input: undoRunInput,
  minRole: 'member',
  versionOf: null,
  lockUserIdsFrom: async (tx, boardId, input) =>
    (await readRunEvents(tx, boardId, input.runId)).flatMap(usersOf),
  run: (tx, ctx, input) => undoRunEvents(tx, ctx, input.runId),
});
