import { z } from 'zod';
import { ANSON_USER_ID } from '../../shared/anson.js';
import { Id, ItemRef } from '../../shared/commands/common.js';
import { MEMORY_MAX_ACTIVE } from '../../shared/commands/memory.js';
import { ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { countsAsCompleted, validateSprintOverlap } from '../domain/rules.js';
import { undoneSql } from '../domain/undone.js';
import { defineCommand } from './define.js';
import { loadComment, updateComment } from './comments.js';
import type { CommentRecord } from './comments.js';
import { loadFamily, unarchiveFamily } from './item-archive.js';
import { activeDuplicate, activeMemoryCount, archiveMemory, loadMemoryEntry } from './memory.js';
import type { MemoryRecord } from './memory.js';
import { itemVersion, loadItems, touch } from './items.js';
import type { ItemRecord } from './items.js';
import { itemSnap } from './snap.js';
import { loadSprint, openSprintRanges } from './sprint-planning.js';
import type { SprintRecord } from './sprint-planning.js';
import { readEvent, undoConflict } from './undo-inverse.js';
import type { StoredEvent } from './undo-inverse.js';
import type { NewEvent, RunContext } from './types.js';

/**
 * Internal-only inverses (design 4.3 and 4.4, P2-12). They exist because some events are undoable
 * although no public command does the opposite (`comment.archived`, a `comment.edited` by someone
 * else, a created sprint, a sprint start, a completion, a capacity row). `undo.ts` applies them
 * through `applyCommand`; they are NOT in `COMMAND_DEFINITIONS`, so no REST route, no user and no
 * Anson tool can reach them (`ansonAllowed` stays false, and the registry has no entry to look up).
 * Each refuses with `undo_conflict` and a plain reason when the state is not what the event left.
 */

// ---------------------------------------------------------------------------------------------
// Items
// ---------------------------------------------------------------------------------------------

/**
 * Brings back an item that a cascade archive took along with its children, and exactly the
 * children `childIds` names (the ones the cascade's own events list that are archived now). The
 * public `item.unarchive` with `archiveChildren` finds the children again from the `command_id`
 * of each one's latest archive event, which is right for a person but wrong in an undo: an earlier
 * reversal of the same `undo.run` may have archived the root and another item with the call's
 * `command_id`, so they would look as if they went together. A child that is not under the item,
 * or not archived, is ignored. Undo of `item.archived` with `childCount`.
 */
export const undoItemUnarchive = defineCommand({
  name: 'undo.itemUnarchive',
  input: ItemRef.extend({ childIds: z.array(Id).max(1000) }),
  minRole: 'member',
  versionOf: itemVersion,
  load: (tx, ctx, input) => loadFamily(tx, ctx.board.id, input.itemId, new Set(input.childIds)),
  run: (tx, ctx, _input, state) => unarchiveFamily(tx, ctx, state, true),
});

// ---------------------------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------------------------

/** Who may undo a change to a comment: its author, an Owner (an instance Admin acts as one), or
 * any member when Anson wrote it, because a person must be able to reverse what Anson did. */
export function maySetBackComment(who: {
  actorId: string | null;
  isOwner: boolean;
  authorId: string;
}): boolean {
  return who.isOwner || who.actorId === who.authorId || who.authorId === ANSON_USER_ID;
}

const commentInput = z.strictObject({ commentId: Id });
const commentEditInput = z.strictObject({
  commentId: Id,
  body: z.string().min(1).max(5000),
  expectedBody: z.string().max(5000),
});

async function loadCommentForUndo(
  tx: Tx,
  ctx: RunContext,
  commentId: string,
): Promise<Result<{ comment: CommentRecord }>> {
  const comment = await loadComment(tx, ctx.board.id, commentId);
  if (comment === null) return undoConflict('The comment no longer exists.');
  if (
    !maySetBackComment({
      actorId: ctx.actorUserId,
      isOwner: ctx.board.role === 'owner',
      authorId: comment.authorId,
    })
  ) {
    return undoConflict('Only the author or an Owner can undo a change to this comment.');
  }
  return ok({ comment });
}

/** Archives a comment (the undo of `comment.added` and of `comment.unarchived`). */
export const undoCommentArchive = defineCommand({
  name: 'undo.commentArchive',
  input: commentInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadCommentForUndo(tx, ctx, input.commentId),
  async run(tx, ctx, _input, { comment }) {
    if (comment.archived) return undoConflict('This comment was removed already.');
    const version = await updateComment(tx, ctx, comment, 'archived_at = $3', []);
    return ok({
      value: { commentId: comment.id, version },
      events: [
        {
          entityType: 'comment',
          entityId: comment.id,
          itemId: comment.itemId,
          entityVersion: version,
          type: 'comment.archived',
          undoable: true,
          payload: { before: { archived: false }, after: { archived: true } },
        },
      ],
    });
  },
});

/** Brings an archived comment back (the undo of `comment.archived`). There is no public command for
 * it: removing a comment is final for users, undo is the only way back. */
export const undoCommentRestore = defineCommand({
  name: 'undo.commentRestore',
  input: commentInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadCommentForUndo(tx, ctx, input.commentId),
  async run(tx, ctx, _input, { comment }) {
    if (!comment.archived) return undoConflict('This comment is not removed any more.');
    const rows = await tx.query<{ version: number }>(
      `UPDATE comments SET archived_at = NULL, version = version + 1
        WHERE board_id = $1 AND id = $2 RETURNING version`,
      [ctx.board.id, comment.id],
    );
    const version = rows[0]?.version;
    if (version === undefined) throw new Error('comment restore returned no row');
    return ok({
      value: { commentId: comment.id, version },
      events: [
        {
          entityType: 'comment',
          entityId: comment.id,
          itemId: comment.itemId,
          entityVersion: version,
          type: 'comment.unarchived',
          undoable: true,
          payload: { before: { archived: true }, after: { archived: false } },
        },
      ],
    });
  },
});

/** Puts the earlier text back (the undo of `comment.edited`), not limited to the author (see
 * `maySetBackComment`), and only while the text is still the one the edit wrote. */
export const undoCommentEdit = defineCommand({
  name: 'undo.commentEdit',
  input: commentEditInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadCommentForUndo(tx, ctx, input.commentId),
  async run(tx, ctx, input, { comment }) {
    if (comment.archived) return undoConflict('This comment was removed.');
    if (comment.body !== input.expectedBody) {
      return undoConflict('The comment was edited again since.');
    }
    const version = await updateComment(tx, ctx, comment, 'body = $4, edited_at = $3', [
      input.body,
    ]);
    return ok({
      value: { commentId: comment.id, version },
      events: [
        {
          entityType: 'comment',
          entityId: comment.id,
          itemId: comment.itemId,
          entityVersion: version,
          type: 'comment.edited',
          undoable: true,
          payload: { before: { body: comment.body }, after: { body: input.body } },
        },
      ],
    });
  },
});

// ---------------------------------------------------------------------------------------------
// Sprints: archive and restore (undo of sprint.created and of the auto-created next sprint)
// ---------------------------------------------------------------------------------------------

const sprintArchiveInput = z.strictObject({ sprintId: Id, ifEmpty: z.boolean().optional() });

/** The unarchived items that still point at the sprint. */
async function itemCount(tx: Tx, boardId: string, sprintId: string): Promise<number> {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM items
      WHERE board_id = $1 AND sprint_id = $2 AND archived_at IS NULL`,
    [boardId, sprintId],
  );
  return rows[0]?.n ?? 0;
}

/** Sets `archived_at` on a planned, empty sprint (`sprints_archived_planned_check`). With `ifEmpty`
 * a sprint that has been started, or that holds items, is left alone and the step succeeds with no
 * event: the undo of a completion archives the sprint it created only when nothing lives there. */
export const undoSprintArchive = defineCommand({
  name: 'undo.sprintArchive',
  input: sprintArchiveInput,
  minRole: 'member',
  versionOf: null,
  async load(tx, ctx, input) {
    const sprint = await loadSprint(tx, ctx.board.id, input.sprintId);
    return sprint.ok
      ? ok({ sprint: sprint.value })
      : undoConflict('The sprint was removed already.');
  },
  async run(tx, ctx, input, { sprint }) {
    const empty =
      sprint.state === 'planned' && (await itemCount(tx, ctx.board.id, sprint.id)) === 0;
    if (!empty) {
      if (input.ifEmpty === true)
        return ok({ value: { sprintId: sprint.id, archived: false }, events: [] });
      return undoConflict(
        sprint.state === 'planned'
          ? 'The sprint has items now. Move them out first.'
          : 'The sprint was started, so it cannot be removed.',
      );
    }
    const rows = await tx.query<{ version: number }>(
      `UPDATE sprints SET archived_at = $3, version = version + 1
        WHERE board_id = $1 AND id = $2 AND archived_at IS NULL RETURNING version`,
      [ctx.board.id, sprint.id, ctx.now],
    );
    const version = rows[0]?.version;
    if (version === undefined) throw new Error('sprint archive returned no row');
    return ok({
      value: { sprintId: sprint.id, archived: true },
      events: [
        {
          entityType: 'sprint',
          entityId: sprint.id,
          sprintId: sprint.id,
          entityVersion: version,
          type: 'sprint.archived',
          undoable: true,
          payload: { before: { archived: false }, after: { archived: true } },
        },
      ],
    });
  },
});

/** Brings an archived planned sprint back (the undo of `sprint.archived`), if its dates still do
 * not overlap another planned or active sprint. */
export const undoSprintRestore = defineCommand({
  name: 'undo.sprintRestore',
  input: z.strictObject({ sprintId: Id }),
  minRole: 'member',
  versionOf: null,
  async load(tx, ctx, input) {
    const rows = await tx.query<{
      id: string;
      state: string;
      start_date: string;
      end_date: string;
      archived: boolean;
    }>(
      `SELECT id, state, start_date::text AS start_date, end_date::text AS end_date,
              archived_at IS NOT NULL AS archived
         FROM sprints WHERE board_id = $1 AND id = $2 FOR NO KEY UPDATE`,
      [ctx.board.id, input.sprintId],
    );
    const row = rows[0];
    if (row === undefined) return undoConflict('The sprint no longer exists.');
    return ok({ row });
  },
  async run(tx, ctx, _input, { row }) {
    if (!row.archived) return undoConflict('The sprint is not removed any more.');
    const clash = validateSprintOverlap(
      await openSprintRanges(tx, ctx.board.id),
      { startDate: row.start_date, endDate: row.end_date },
      row.id,
    );
    if (!clash.ok) return undoConflict('The sprint dates now overlap another sprint.');
    const rows = await tx.query<{ version: number }>(
      `UPDATE sprints SET archived_at = NULL, version = version + 1
        WHERE board_id = $1 AND id = $2 RETURNING version`,
      [ctx.board.id, row.id],
    );
    const version = rows[0]?.version;
    if (version === undefined) throw new Error('sprint restore returned no row');
    return ok({
      value: { sprintId: row.id },
      events: [
        {
          entityType: 'sprint',
          entityId: row.id,
          sprintId: row.id,
          entityVersion: version,
          type: 'sprint.unarchived',
          undoable: true,
          payload: { before: { archived: true }, after: { archived: false } },
        },
      ],
    });
  },
});

// ---------------------------------------------------------------------------------------------
// Sprints: capacity
// ---------------------------------------------------------------------------------------------

const capacityRestoreInput = z.strictObject({
  sprintId: Id,
  userId: Id,
  daysOff: z.number(),
  focusFactor: z.number(),
  expectedDaysOff: z.number(),
  expectedFocusFactor: z.number(),
});

/**
 * Restores a capacity row to the values `sprint.capacitySet` stored in `before` (the undo of
 * `sprint.capacitySet`). It does not re-run the working-day validation of `daysOff`: the sprint
 * dates or the board's working days may have changed since, and the stored values were valid when
 * they were set. A row the event created goes back to 0 days off and focus 0.8 (rows are never
 * deleted). Only while the row still holds what the event set.
 */
export const undoCapacityRestore = defineCommand({
  name: 'undo.capacityRestore',
  input: capacityRestoreInput,
  minRole: 'member',
  versionOf: null,
  async load(tx, ctx, input) {
    const sprint = await loadSprint(tx, ctx.board.id, input.sprintId);
    if (!sprint.ok) return undoConflict('The sprint was removed.');
    const rows = await tx.query<{ days_off: string; focus_factor: string }>(
      `SELECT days_off::text AS days_off, focus_factor::text AS focus_factor
         FROM sprint_capacity WHERE board_id = $1 AND sprint_id = $2 AND user_id = $3
          FOR NO KEY UPDATE`,
      [ctx.board.id, input.sprintId, input.userId],
    );
    const row = rows[0];
    return ok({
      sprint: sprint.value,
      current:
        row === undefined
          ? null
          : { daysOff: Number(row.days_off), focusFactor: Number(row.focus_factor) },
    });
  },
  async run(tx, ctx, input, { sprint, current }) {
    if (sprint.state === 'completed') {
      return undoConflict('A completed sprint cannot be changed.');
    }
    if (
      current === null ||
      current.daysOff !== input.expectedDaysOff ||
      current.focusFactor !== input.expectedFocusFactor
    ) {
      return undoConflict('The capacity was changed again since.');
    }
    await tx.query(
      `UPDATE sprint_capacity SET days_off = $4, focus_factor = $5, updated_at = $6
        WHERE board_id = $1 AND sprint_id = $2 AND user_id = $3`,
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
        before: current,
        after: { daysOff: input.daysOff, focusFactor: input.focusFactor },
        extra: { userId: input.userId },
      },
    };
    return ok({ value: { sprintId: sprint.id }, events: [event] });
  },
});

// ---------------------------------------------------------------------------------------------
// Sprints: undo of start and complete
// ---------------------------------------------------------------------------------------------

const eventInput = z.strictObject({ eventId: z.int().min(1) });

interface EventState {
  event: StoredEvent;
  sprint: SprintRecord;
}

async function loadEventAndSprint(
  tx: Tx,
  ctx: RunContext,
  eventId: number,
  type: string,
): Promise<Result<EventState>> {
  const event = await readEvent(tx, ctx.board.id, eventId);
  if (event === null || event.type !== type || event.entityId === null) {
    return undoConflict('This change cannot be undone.');
  }
  const sprint = await loadSprint(tx, ctx.board.id, event.entityId);
  return sprint.ok ? ok({ event, sprint: sprint.value }) : undoConflict('The sprint was removed.');
}

/** Leaves out the events of the window after the start that cancelled out: a change that is undone
 * (`undoneSql`, the one definition, at any depth), the undo events of a change inside the window,
 * and the carry-over `item.sprintSet` events of a completion that was undone (the completion's
 * undo restores them under its own events). An undo of a change from before the start
 * (`undo_of <= $2`) is a real change and stays. Uses the alias `e` and the parameter `$2`. */
const NET_EFFECT = `(e.undo_of IS NULL OR e.undo_of <= $2)
  AND NOT ${undoneSql('e')}
  AND NOT (
    e.type = 'item.sprintSet' AND e.payload #> '{extra,carryOver}' IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM events c
       WHERE c.board_id = e.board_id AND c.command_id = e.command_id AND c.type = 'sprint.completed'
         AND ${undoneSql('c')}))`;

/** Whether anything after the start moved items into or out of the sprint, or created or archived
 * one there (item events carry the sprint in `snap`, and `item.sprintSet` in `before`/`after`). */
async function scopeChangedSince(tx: Tx, boardId: string, sprintId: string, afterEventId: number) {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM events e
      WHERE e.board_id = $1 AND e.id > $2 AND (
        (e.type = 'item.sprintSet'
           AND (e.payload #>> '{before,sprintId}' = $3 OR e.payload #>> '{after,sprintId}' = $3))
        OR (e.type IN ('item.created', 'item.archived', 'item.unarchived')
           AND e.payload #>> '{snap,sprintId}' = $3))
        AND ${NET_EFFECT}`,
    [boardId, afterEventId, sprintId],
  );
  return (rows[0]?.n ?? 0) > 0;
}

/** Whether an item of the sprint entered a Done column after the start (design 4.4): an
 * `item.moved` event whose `snap` puts it in the sprint's Done group from a column that is not
 * Done. A re-rank inside Done, or of an item that was already Done at the start, does not count. */
async function movedToDoneSince(tx: Tx, boardId: string, sprintId: string, afterEventId: number) {
  const rows = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM events e
       LEFT JOIN columns c
         ON c.board_id = e.board_id AND c.id::text = e.payload #>> '{before,columnId}'
      WHERE e.board_id = $1 AND e.id > $2 AND e.type = 'item.moved'
        AND e.payload #>> '{snap,group}' = 'done' AND e.payload #>> '{snap,sprintId}' = $3
        AND c.status_group IS DISTINCT FROM 'done' AND ${NET_EFFECT}`,
    [boardId, afterEventId, sprintId],
  );
  return (rows[0]?.n ?? 0) > 0;
}

/** The same test from the rows, with the shared `countsAsCompleted` notion of `sprint.complete`:
 * a Done item of the sprint that was committed at the start (so it finished after) or whose
 * `done_at` is strictly after the start. Catches a Done item the events do not show. */
async function finishedSinceStart(
  tx: Tx,
  boardId: string,
  sprintId: string,
  startedAt: Date,
): Promise<boolean> {
  const rows = await tx.query<{ done_at: Date | null; committed: boolean }>(
    `SELECT i.done_at, c.item_id IS NOT NULL AS committed
       FROM items i
       JOIN columns col ON col.board_id = i.board_id AND col.id = i.column_id
       JOIN sprints s ON s.board_id = i.board_id AND s.id = i.sprint_id
       LEFT JOIN sprint_commitments c
         ON c.sprint_id = s.id AND c.start_no = s.start_no AND c.item_id = i.id
      WHERE i.board_id = $1 AND i.sprint_id = $2 AND i.archived_at IS NULL
        AND col.status_group = 'done'`,
    [boardId, sprintId],
  );
  return rows.some((r) =>
    countsAsCompleted({ committed: r.committed, doneAt: r.done_at }, startedAt),
  );
}

/**
 * Undoes `sprint.started` (design 4.4): back to `planned`, `started_at`, `committed_points` and
 * `committed_item_count` null, version + 1. The commitment rows stay as audit under their
 * `start_no`, and `start_no` is kept, so the next start writes `start_no + 1` and metrics read the
 * new set. Refused with `undo_conflict` unless the sprint is still active, this start is its latest
 * (`start_no`), nothing later added, removed or archived items of its scope, and no item moved
 * into Done after the start. Event `sprint.startReverted` (not undoable: start the sprint again).
 */
export const undoStartRevert = defineCommand({
  name: 'undo.startRevert',
  input: eventInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadEventAndSprint(tx, ctx, input.eventId, 'sprint.started'),
  async run(tx, ctx, _input, { event, sprint }) {
    if (sprint.state !== 'active') return undoConflict('The sprint is not active any more.');
    const rows = await tx.query<{
      start_no: number;
      started_at: Date;
      committed_points: string | null;
      committed_item_count: number | null;
    }>(
      `SELECT start_no, started_at, committed_points::text, committed_item_count
         FROM sprints WHERE board_id = $1 AND id = $2`,
      [ctx.board.id, sprint.id],
    );
    const row = rows[0];
    if (row === undefined) throw new Error('sprint row is missing');
    if (row.start_no !== Number(event.extra.startNo)) {
      return undoConflict('The sprint was started again since.');
    }
    if (await scopeChangedSince(tx, ctx.board.id, sprint.id, event.id)) {
      return undoConflict('Items were added to or removed from the sprint since it started.');
    }
    if (
      (await movedToDoneSince(tx, ctx.board.id, sprint.id, event.id)) ||
      (await finishedSinceStart(tx, ctx.board.id, sprint.id, row.started_at))
    ) {
      return undoConflict('Work was finished in the sprint since it started.');
    }
    const updated = await tx.query<{ version: number }>(
      `UPDATE sprints
          SET state = 'planned', started_at = NULL, committed_points = NULL,
              committed_item_count = NULL, version = version + 1
        WHERE board_id = $1 AND id = $2 AND state = 'active' RETURNING version`,
      [ctx.board.id, sprint.id],
    );
    const version = updated[0]?.version;
    if (version === undefined) throw new Error('sprint start revert updated no row');
    return ok({
      value: { sprintId: sprint.id, version, startNo: row.start_no },
      events: [
        {
          entityType: 'sprint',
          entityId: sprint.id,
          sprintId: sprint.id,
          entityVersion: version,
          type: 'sprint.startReverted',
          undoable: false,
          payload: {
            before: {
              state: 'active',
              startedAt: row.started_at.toISOString(),
              committedPoints: row.committed_points === null ? null : Number(row.committed_points),
              committedItemCount: row.committed_item_count,
            },
            after: {
              state: 'planned',
              startedAt: null,
              committedPoints: null,
              committedItemCount: null,
            },
            extra: { startNo: row.start_no },
          },
        },
      ],
    });
  },
});

interface Carried {
  itemId: string;
  /** Where the item was before the completion (the completed sprint). */
  fromSprintId: string;
  /** Where the completion put it (a planned sprint, or null for the backlog). */
  toSprintId: string | null;
}

interface CompleteRevertState extends EventState {
  carried: Carried[];
  items: Map<string, ItemRecord>;
}

/**
 * Undoes `sprint.completed` (design 4.4): every item the completion carried over goes back into the
 * sprint (rows written directly, as `item.setSprint` refuses a completed sprint's items), the sprint
 * is `active` again with `completed_*` null, version + 1. Refused with `undo_conflict` unless the
 * sprint is still completed by this event, no other sprint is active, and every carried item still
 * sits where the completion put it. Archiving the sprint the completion created is a separate step
 * (`undo.sprintArchive` with `ifEmpty`). Events: one `item.sprintSet` per restored item
 * (`extra.completionReverted`) and `sprint.completionReverted`, none undoable.
 */
export const undoCompleteRevert = defineCommand({
  name: 'undo.completeRevert',
  input: eventInput,
  minRole: 'member',
  versionOf: null,
  async load(tx, ctx, input): Promise<Result<CompleteRevertState>> {
    const base = await loadEventAndSprint(tx, ctx, input.eventId, 'sprint.completed');
    if (!base.ok) return base;
    const rows = await tx.query<{ item_id: string; from_sprint: string; to_sprint: string | null }>(
      `SELECT item_id, payload #>> '{before,sprintId}' AS from_sprint,
              payload #>> '{after,sprintId}' AS to_sprint
         FROM events
        WHERE board_id = $1 AND command_id = $2 AND type = 'item.sprintSet'
          AND payload #> '{extra,carryOver}' IS NOT NULL
        ORDER BY id`,
      [ctx.board.id, base.value.event.commandId],
    );
    const carried = rows.map((r) => ({
      itemId: r.item_id,
      fromSprintId: r.from_sprint,
      toSprintId: r.to_sprint,
    }));
    const items = await loadItems(
      tx,
      ctx.board.id,
      carried.map((c) => c.itemId),
    );
    return ok({ ...base.value, carried, items });
  },
  async run(tx, ctx, _input, { event, sprint, carried, items }) {
    const boardId = ctx.board.id;
    if (sprint.state !== 'completed') return undoConflict('The sprint is not completed any more.');
    const row = (
      await tx.query<{
        completed_at: Date;
        completed_points: string | null;
        completed_item_count: number | null;
      }>(
        `SELECT completed_at, completed_points::text, completed_item_count
           FROM sprints WHERE board_id = $1 AND id = $2`,
        [boardId, sprint.id],
      )
    )[0];
    if (row === undefined) throw new Error('sprint row is missing');
    if (row.completed_at.getTime() !== Date.parse(String(event.after.completedAt))) {
      return undoConflict('The sprint was completed again since.');
    }
    // "Only if no newer sprint has started" (design 4.4): another sprint that is active, or whose
    // live start is at or after this completion, or that completed after it, makes the sprint
    // history newer than this event. A started-then-reverted sprint has no `started_at` and the
    // planned sprint this completion created never had one, so neither counts.
    const others = await tx.query<{
      state: string;
      started_at: Date | null;
      completed_at: Date | null;
    }>(
      `SELECT state, started_at, completed_at FROM sprints
        WHERE board_id = $1 AND archived_at IS NULL AND id <> $2
        ORDER BY id FOR NO KEY UPDATE`,
      [boardId, sprint.id],
    );
    if (others.some((o) => o.state === 'active')) {
      return undoConflict('Another sprint is active. Complete it first.');
    }
    const doneAt = row.completed_at.getTime();
    if (
      others.some(
        (o) =>
          (o.started_at !== null && o.started_at.getTime() >= doneAt) ||
          (o.completed_at !== null && o.completed_at.getTime() > doneAt),
      )
    ) {
      return undoConflict(
        'A later sprint was started, so this completion can no longer be undone.',
      );
    }

    // Completed sprints are outside the overlap rule, so a sprint may have been created over this
    // one's dates since; reactivating it would break the rule for planned and active sprints.
    const clash = validateSprintOverlap(
      await openSprintRanges(tx, boardId),
      { startDate: sprint.startDate, endDate: sprint.endDate },
      sprint.id,
    );
    if (!clash.ok) return undoConflict('The sprint dates now overlap another sprint.');

    const events: NewEvent[] = [];
    for (const c of carried) {
      const item = items.get(c.itemId);
      if (item === undefined || item.sprintId !== c.toSprintId) {
        return undoConflict(
          `${item?.key ?? 'An item'} was moved to another sprint since the completion.`,
        );
      }
    }
    for (const c of carried) {
      const item = items.get(c.itemId) as ItemRecord;
      const version = await touch(tx, boardId, item, ctx.now, 'sprint_id = $4', [c.fromSprintId]);
      events.push({
        entityType: 'item',
        entityId: item.id,
        sprintId: sprint.id,
        entityVersion: version,
        type: 'item.sprintSet',
        undoable: false,
        payload: {
          before: { sprintId: c.toSprintId },
          after: { sprintId: c.fromSprintId },
          snap: itemSnap({
            group: item.group,
            points: item.points,
            sprintId: c.fromSprintId,
            archived: item.archived,
            columnId: item.columnId,
          }),
          extra: { completionReverted: { sprintId: sprint.id } },
        },
      });
    }
    const updated = await tx.query<{ version: number }>(
      `UPDATE sprints
          SET state = 'active', completed_at = NULL, completed_points = NULL,
              completed_item_count = NULL, version = version + 1
        WHERE board_id = $1 AND id = $2 AND state = 'completed' RETURNING version`,
      [boardId, sprint.id],
    );
    const version = updated[0]?.version;
    if (version === undefined) throw new Error('sprint completion revert updated no row');
    events.push({
      entityType: 'sprint',
      entityId: sprint.id,
      sprintId: sprint.id,
      entityVersion: version,
      type: 'sprint.completionReverted',
      undoable: false,
      payload: {
        before: {
          state: 'completed',
          completedAt: row.completed_at.toISOString(),
          completedPoints: row.completed_points === null ? null : Number(row.completed_points),
          completedItemCount: row.completed_item_count,
        },
        after: {
          state: 'active',
          completedAt: null,
          completedPoints: null,
          completedItemCount: null,
        },
        extra: { restoredItemCount: carried.length },
      },
    });
    return ok({ value: { sprintId: sprint.id, version, restored: carried.length }, events });
  },
});

// ---------------------------------------------------------------------------------------------
// Anson memory
// ---------------------------------------------------------------------------------------------

const memoryInput = z.strictObject({ memoryId: Id });

async function loadMemoryForUndo(
  tx: Tx,
  ctx: RunContext,
  memoryId: string,
): Promise<Result<{ entry: MemoryRecord }>> {
  const entry = await loadMemoryEntry(tx, ctx.board.id, memoryId);
  return entry === null ? undoConflict('The memory note no longer exists.') : ok({ entry });
}

/** Forgets an entry (the undo of `memory.added` and of `memory.unarchived`). Any member may: a
 * person must be able to reverse what Anson's accepted proposal added, and any member may forget. */
export const undoMemoryArchive = defineCommand({
  name: 'undo.memoryArchive',
  input: memoryInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadMemoryForUndo(tx, ctx, input.memoryId),
  async run(tx, ctx, _input, { entry }) {
    const version = await archiveMemory(tx, ctx.board.id, entry.id, ctx.now);
    if (version === null) return undoConflict('This note was forgotten already.');
    return ok({
      value: { memoryId: entry.id, version },
      events: [
        {
          entityType: 'memory',
          entityId: entry.id,
          entityVersion: version,
          type: 'memory.archived',
          undoable: true,
          payload: {
            before: { archived: false },
            after: { archived: true },
            extra: { kind: entry.kind },
          },
        },
      ],
    });
  },
});

/** Brings a forgotten entry back (the undo of `memory.archived`), while the board has room (the
 * cap of 50 holds here too) and no active entry has the same text. */
export const undoMemoryRestore = defineCommand({
  name: 'undo.memoryRestore',
  input: memoryInput,
  minRole: 'member',
  versionOf: null,
  load: (tx, ctx, input) => loadMemoryForUndo(tx, ctx, input.memoryId),
  async run(tx, ctx, _input, { entry }) {
    if (!entry.archived) return undoConflict('This note is not forgotten any more.');
    if ((await activeMemoryCount(tx, ctx.board.id)) >= MEMORY_MAX_ACTIVE) {
      return undoConflict(
        `Anson's memory is full (${MEMORY_MAX_ACTIVE} notes). Forget one first, then undo this.`,
      );
    }
    if ((await activeDuplicate(tx, ctx.board.id, entry.text, entry.id)) !== null) {
      return undoConflict('The same note was added again, so this one stays forgotten.');
    }
    const rows = await tx.query<{ version: number }>(
      `UPDATE anson_memory SET archived_at = NULL, version = version + 1
        WHERE board_id = $1 AND id = $2 AND archived_at IS NOT NULL RETURNING version`,
      [ctx.board.id, entry.id],
    );
    const version = rows[0]?.version;
    if (version === undefined) throw new Error('memory restore returned no row');
    return ok({
      value: { memoryId: entry.id, version },
      events: [
        {
          entityType: 'memory',
          entityId: entry.id,
          entityVersion: version,
          type: 'memory.unarchived',
          undoable: true,
          payload: {
            before: { archived: true },
            after: { archived: false },
            extra: { kind: entry.kind },
          },
        },
      ],
    });
  },
});

/** Every internal-only inverse, by the name the plans use. Never registered as a public command. */
export const INTERNAL_UNDO_COMMANDS = [
  undoItemUnarchive,
  undoCommentArchive,
  undoCommentRestore,
  undoCommentEdit,
  undoMemoryArchive,
  undoMemoryRestore,
  undoSprintArchive,
  undoSprintRestore,
  undoCapacityRestore,
  undoStartRevert,
  undoCompleteRevert,
] as const;
