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
  /** Default `chat`; the wizard's project interview is `wizard`. */
  kind?: 'chat' | 'wizard';
}

/** Inserts a personal thread of `userId` and returns its id and creation time. */
export async function insertConversation(
  pool: Pool,
  input: NewConversation,
): Promise<Result<{ id: string; createdAt: Date }, CommandError>> {
  return withTx(pool, async (tx) => {
    const rows = await tx.tryQuery<{ id: string; created_at: Date }>(
      `INSERT INTO anson_conversations (board_id, user_id, kind, title)
       VALUES ($1, $2, $4, $3) RETURNING id, created_at`,
      [
        input.boardId,
        input.userId,
        (input.title ?? '').slice(0, MAX_TITLE_LENGTH),
        input.kind ?? 'chat',
      ],
    );
    if (!rows.ok) return rows;
    const row = rows.value[0];
    return row === undefined
      ? err(commandError('internal', 'The conversation was not stored.'))
      : ok({ id: row.id, createdAt: row.created_at });
  });
}

/**
 * The person's live wizard interview on a board, made if there is none. The partial unique index
 * `anson_conversations_wizard_live_key` makes two starts at the same moment make one row: the loser
 * conflicts, does nothing and reads the winner's. `created` tells which one this call was.
 */
export async function insertWizardConversation(
  pool: Pool,
  input: { boardId: string; userId: string },
): Promise<Result<{ id: string; created: boolean }, CommandError>> {
  return withTx(
    pool,
    async (tx): Promise<Result<{ id: string; created: boolean }, CommandError>> => {
      const made = await tx.tryQuery<{ id: string }>(
        `INSERT INTO anson_conversations (board_id, user_id, kind, title)
       VALUES ($1, $2, 'wizard', '')
       ON CONFLICT (board_id, user_id) WHERE kind = 'wizard' AND archived_at IS NULL DO NOTHING
       RETURNING id`,
        [input.boardId, input.userId],
      );
      if (!made.ok) return made;
      const row = made.value[0];
      if (row !== undefined) return ok({ id: row.id, created: true });
      const live = await tx.tryQuery<{ id: string }>(
        `SELECT id FROM anson_conversations
        WHERE board_id = $1 AND user_id = $2 AND kind = 'wizard' AND archived_at IS NULL`,
        [input.boardId, input.userId],
      );
      if (!live.ok) return live;
      const found = live.value[0];
      return found === undefined
        ? err(commandError('internal', 'The conversation was not stored.'))
        : ok({ id: found.id, created: false });
    },
  );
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
