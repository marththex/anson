import {
  commentAddInput,
  commentArchiveInput,
  commentEditInput,
} from '../../shared/commands/items.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import { archivedItem, itemNotFound, loadItems } from './items.js';
import type { ItemRecord } from './items.js';
import type { RunContext } from './types.js';

/** A comment row as the comment commands see it (locked by `load`). */
export interface CommentRecord {
  id: string;
  itemId: string;
  authorId: string;
  body: string;
  archived: boolean;
  version: number;
}

interface CommentSqlRow {
  id: string;
  item_id: string;
  author_id: string;
  body: string;
  archived: boolean;
  version: number;
}

/** Locks (`FOR NO KEY UPDATE`) one comment of this board. An id of another board is simply absent. */
export async function loadComment(
  tx: Tx,
  boardId: string,
  commentId: string,
): Promise<CommentRecord | null> {
  const rows = await tx.query<CommentSqlRow>(
    `SELECT id, item_id, author_id, body, archived_at IS NOT NULL AS archived, version
       FROM comments WHERE board_id = $1 AND id = $2 FOR NO KEY UPDATE`,
    [boardId, commentId],
  );
  const r = rows[0];
  if (r === undefined) return null;
  return {
    id: r.id,
    itemId: r.item_id,
    authorId: r.author_id,
    body: r.body,
    archived: r.archived,
    version: r.version,
  };
}

/** What a version conflict sends back: the comment as it is now. */
export const commentView = (c: CommentRecord): Record<string, unknown> => ({
  id: c.id,
  itemId: c.itemId,
  authorId: c.authorId,
  body: c.body,
  archived: c.archived,
  version: c.version,
});

const commentNotFound = (): Result<never> => err(commandError('not_found', 'Comment not found.'));

export const commentVersion = (
  input: { expectedVersion: number },
  state: { comment: CommentRecord },
) => ({
  expected: input.expectedVersion,
  actual: state.comment.version,
  current: commentView(state.comment),
});

interface CommentState {
  comment: CommentRecord;
}

const archivedComment = (): Result<never> =>
  err(commandError('invalid_state', 'This comment was removed.'));

/**
 * Adds a comment to an item (REQ-ITM-05#1). Member or Owner (a Viewer is `forbidden`), Anson
 * allowed. The body is stored as written (up to 5000 characters, never blank). The item must be on
 * this board (`not_found` otherwise) and not archived (`invalid_state`, like every item command).
 * The author is the acting user (Anson's own id for Anson). Unversioned: a create. Autonomy:
 * `comment`.
 *
 * Event `comment.added` (entity `comment`, `item_id` = the item, version 1, undoable: the undo
 * archives the comment): `after` holds `itemId` and `body`. The value is
 * `{commentId, itemId, version}`.
 */
export const commentAdd = defineCommand({
  name: 'comment.add',
  input: commentAddInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: { fixed: ['itemId'], groups: [{ name: 'text', keys: ['body'], required: true }] },
  preview: (input) => fieldDiffs([['body', null, input.body]]),
  actionTypes: () => ['comment'],
  versionOf: null,
  async load(tx, ctx, input): Promise<Result<{ item: ItemRecord }>> {
    const item = (await loadItems(tx, ctx.board.id, [input.itemId])).get(input.itemId);
    return item === undefined ? itemNotFound() : ok({ item });
  },
  async run(tx, ctx, input, { item }) {
    if (item.archived) return archivedItem();
    if (ctx.actorUserId === null) throw new Error('comment.add needs an acting user');
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO comments (board_id, item_id, author_id, body, created_at)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [ctx.board.id, item.id, ctx.actorUserId, input.body, ctx.now],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('comment insert returned no row');
    return ok({
      value: { commentId: id, itemId: item.id, version: 1 },
      events: [
        {
          entityType: 'comment',
          entityId: id,
          itemId: item.id,
          entityVersion: 1,
          type: 'comment.added',
          undoable: true,
          payload: { after: { itemId: item.id, body: input.body } },
        },
      ],
    });
  },
});

/**
 * Edits the body of a comment (REQ-ITM-05#2). Only the author may (`forbidden` for anyone else, an
 * Owner and an instance Admin included; the check comes before the version check, so a stranger
 * learns nothing from a conflict). Anson may edit only a comment it wrote. A comment that was
 * removed (archived) is `invalid_state`. The same text is a no-op: no bump, no event. `edited_at`
 * is set to the command time.
 *
 * Event `comment.edited` (undoable): `before.body` is the earlier text and `after.body` the new
 * one, so the history keeps every version. The value is `{commentId, version}`. Autonomy: `comment`.
 */
export const commentEdit = defineCommand({
  name: 'comment.edit',
  overwriteSkipsVersion: true,
  input: commentEditInput,
  minRole: 'member',
  ansonAllowed: true,
  changeKeys: {
    fixed: ['commentId', 'expectedVersion'],
    groups: [{ name: 'text', keys: ['body'], required: true }],
  },
  preview: (input, state: CommentState) => fieldDiffs([['body', state.comment.body, input.body]]),
  actionTypes: () => ['comment'],
  async load(tx, ctx, input): Promise<Result<CommentState>> {
    const comment = await loadComment(tx, ctx.board.id, input.commentId);
    if (comment === null) return commentNotFound();
    if (comment.authorId !== ctx.actorUserId) {
      return err(commandError('forbidden', 'Only the author can edit a comment.'));
    }
    return ok({ comment });
  },
  versionOf: commentVersion,
  async run(tx, ctx, input, { comment }) {
    if (comment.archived) return archivedComment();
    if (comment.body === input.body) {
      return ok({ value: { commentId: comment.id, version: comment.version }, events: [] });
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

/** Updates one comment row and returns its new version. `set` may use `$3` (the command time)
 * and `$4` onwards (`params`). */
export async function updateComment(
  tx: Tx,
  ctx: RunContext,
  comment: CommentRecord,
  set: string,
  params: unknown[],
): Promise<number> {
  const rows = await tx.query<{ version: number }>(
    `UPDATE comments SET ${set}, version = version + 1
      WHERE board_id = $1 AND id = $2 RETURNING version`,
    [ctx.board.id, comment.id, ctx.now, ...params],
  );
  const version = rows[0]?.version;
  if (version === undefined) throw new Error('comment update returned no row');
  return version;
}

/**
 * Archives (removes) a comment (REQ-ITM-05#3): `archived_at` is set and nothing is deleted, so the
 * text stays in the row and in the history. The author or an Owner (an instance Admin acts as
 * Owner) may; any other member is `forbidden`. Already removed is `invalid_state`. Anson cannot
 * archive (`ansonAllowed` is false).
 *
 * Event `comment.archived` (undoable): `before.archived` false, `after.archived` true; who and when
 * are the event's actor and time. The value is `{commentId, version}`. Autonomy: `comment`.
 */
export const commentArchive = defineCommand({
  name: 'comment.archive',
  input: commentArchiveInput,
  minRole: 'member',
  actionTypes: () => ['comment'],
  async load(tx, ctx, input): Promise<Result<CommentState>> {
    const comment = await loadComment(tx, ctx.board.id, input.commentId);
    if (comment === null) return commentNotFound();
    if (comment.authorId !== ctx.actorUserId && ctx.board.role !== 'owner') {
      return err(commandError('forbidden', 'Only the author or an Owner can remove a comment.'));
    }
    return ok({ comment });
  },
  versionOf: commentVersion,
  async run(tx, ctx, _input, { comment }) {
    if (comment.archived) return archivedComment();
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
