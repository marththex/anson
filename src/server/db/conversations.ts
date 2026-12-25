/**
 * The writes to `anson_conversations` (design 3.2, 7.9): a personal thread is made for the person
 * who starts it, and gets a title from its first message. A conversation is Anson's own log, not
 * board content: no event is written and no board lock is taken (a person starts a thread on a
 * board they may read; the thread holds only their own words and Anson's replies). Messages are
 * written by `anson/runs-repo.ts`, which locks the conversation row to number them.
 */
import { commandError } from '../../shared/errors.js';
import type { CommandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Pool } from './pool.js';
import { withTx } from './tx.js';

/** `anson_conversations.title` is at most 200 characters. */
export const MAX_TITLE_LENGTH = 200;

export interface NewConversation {
  boardId: string;
  userId: string;
  /** Empty until the first message names the thread. */
  title?: string;
}

/** Inserts a personal chat thread of `userId` and returns its id and creation time. */
export async function insertConversation(
  pool: Pool,
  input: NewConversation,
): Promise<Result<{ id: string; createdAt: Date }, CommandError>> {
  return withTx(pool, async (tx) => {
    const rows = await tx.tryQuery<{ id: string; created_at: Date }>(
      `INSERT INTO anson_conversations (board_id, user_id, kind, title)
       VALUES ($1, $2, 'chat', $3) RETURNING id, created_at`,
      [input.boardId, input.userId, (input.title ?? '').slice(0, MAX_TITLE_LENGTH)],
    );
    if (!rows.ok) return rows;
    const row = rows.value[0];
    return row === undefined
      ? err(commandError('internal', 'The conversation was not stored.'))
      : ok({ id: row.id, createdAt: row.created_at });
  });
}

/** Names a thread that has no title yet; a thread that has one keeps it. */
export async function setTitleIfEmpty(
  pool: Pool,
  boardId: string,
  conversationId: string,
  title: string,
): Promise<void> {
  await withTx(pool, async (tx) => {
    await tx.query(
      `UPDATE anson_conversations SET title = $3
        WHERE board_id = $1 AND id = $2 AND title = ''`,
      [boardId, conversationId, title.slice(0, MAX_TITLE_LENGTH)],
    );
    return ok(undefined);
  });
}
