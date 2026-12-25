import { undoEventInput } from '../../shared/commands/undo.js';
import { commandError } from '../../shared/errors.js';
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
  cascadeChildren,
  hasLiveUndo,
  planUndo,
  readEvent,
  restoredExactly,
  undoConflict,
  usersOf,
} from './undo-inverse.js';
import type { StoredEvent } from './undo-inverse.js';
import type { AnyCommandDef, CommandRun, NewEvent, RunContext } from './types.js';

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
  /** For an archive or unarchive that took its children along: item id to the id of that child's
   * own event of the same command, which this undo covers. */
  covers: ReadonlyMap<string, number>;
}

/**
 * Undoes one stored event in the caller's transaction (the board lock is held). The event must be
 * undoable and not already undone (an undo that was itself undone does not count). Returns the
 * runs of the inverse steps, or an `undo_conflict` with a plain reason: not undoable, already
 * undone, nothing restorable, or a replay the current rules refuse (an assignee who left, an
 * archived parent, an archived end of a link, a completed or archived sprint, an archived column).
 * Reusable: `undo.run` (`undo-run.ts`) calls it once per event of an Anson run.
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
  const covers = await cascadeChildren(tx, ctx.board.id, ev);
  const planned = await planUndo(tx, ctx, ev, covers);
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
  // The safety net of a cascade restore: exactly the children the plan named came back.
  const { restores } = planned.value;
  if (
    restores !== undefined &&
    !restoredExactly(
      restores,
      runs.flatMap((r) => r.events),
      ev.entityId ?? '',
    )
  ) {
    return undoConflict(
      'The items archived together with this one are not all under it any more, so it cannot be restored as one.',
    );
  }
  return ok({ eventId: ev.id, runs, skippedFields: planned.value.skippedFields, covers });
}

/** Every event an undo writes names the event it undoes. The event of a child that went with a
 * cascade names the child's own original instead of the root's, so that original counts as undone
 * too (and the feeds, and a second `undo.run`, agree). */
export const undoing =
  (done: Pick<UndoneEvent, 'eventId' | 'covers'>) =>
  <E extends NewEvent>(event: E): E => {
    const viaParent = event.payload?.extra?.viaParentId;
    const item = event.itemId ?? event.entityId;
    const own = typeof viaParent === 'string' && item != null ? done.covers.get(item) : undefined;
    return { ...event, undoOf: own ?? done.eventId };
  };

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
    return ok(mergeRuns({ eventId: ev.id, skippedFields }, runs, undoing(undone.value)));
  },
});
