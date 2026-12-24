// Test helper for boards that exist to test commands, not Anson's autonomy.
import type { TestDb } from './db';

/**
 * Lets Anson apply everything a command can do on one board: every matrix row (except `remember`,
 * which cannot be `auto`) is set to `auto` and drafting warm-up is over. Without it, a board made
 * by `board.create` asks for approval before Anson drafts stories, archives, commits sprints and
 * so on (design 8.1), and the pipeline would turn those calls into proposals.
 */
export async function ansonMayDoAnything(
  db: Pick<TestDb, 'owner'>,
  boardId: string,
): Promise<void> {
  await db.owner.query(
    `update autonomy_settings set level = 'auto' where board_id = $1 and action_type <> 'remember'`,
    [boardId],
  );
  await db.owner.query('update board_state set drafting_warmup = false where board_id = $1', [
    boardId,
  ]);
}
