// Test helpers for Anson runs (P3-20). `anson_runs` owns every run id: an event, a proposal, a model
// call or a message that names a run needs its row on the same board, and an Anson write whose run
// has no row (or no longer runs) fails closed. Tests that stamp a run id on a command therefore
// insert the row through these helpers instead of making an id up.
import { createHash, randomUUID } from 'node:crypto';
import type { Actor } from '../../src/server/commands/types';
import type { TestDb } from './db';

export interface EnsureRunOptions {
  conversationId?: string | null;
  tier?: 'triage' | 'writer' | 'planner';
  task?: string;
  triggerType?: 'request' | 'schedule' | 'event' | 'manual';
  triggerRef?: string;
  status?: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'budget_exceeded' | 'paused';
  tokensIn?: number;
  tokensOut?: number;
}

/** Makes sure the run row exists on the board (a no-op when the id is already there). */
export async function ensureRun(
  db: Pick<TestDb, 'owner'>,
  boardId: string,
  runId: string,
  options: EnsureRunOptions = {},
): Promise<void> {
  const status = options.status ?? 'running';
  await db.owner.query(
    `insert into anson_runs (id, board_id, conversation_id, trigger_type, trigger_ref, task, tier,
       status, finished_at, tokens_in, tokens_out)
     values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'running' then null else now() end, $9, $10)
     on conflict (id) do nothing`,
    [
      runId,
      boardId,
      options.conversationId ?? null,
      options.triggerType ?? 'request',
      options.triggerRef ?? 'msg-1',
      options.task ?? 'chat',
      options.tier ?? 'planner',
      status,
      options.tokensIn ?? 0,
      options.tokensOut ?? 0,
    ],
  );
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** First board (by key) that used each run id in this test file; a run id belongs to one board. */
const claimed = new Map<string, string>();

/**
 * The run id to use on a board. A test file often shares one constant run id across many boards,
 * but `anson_runs.id` is unique over the instance, so the first board keeps the id and every other
 * board gets an id derived from the board key and the original (stable inside the file, so asserts
 * can name it with this function).
 */
export function runIdOn(boardKey: string, runId: string): string {
  const owner = claimed.get(runId);
  if (owner === undefined) {
    claimed.set(runId, boardKey);
    return runId;
  }
  if (owner === boardKey) return runId;
  const h = createHash('sha1').update(`${boardKey}:${runId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * For an Anson actor on a board: inserts the actor's run row on that board and returns the actor
 * with the run id to use (see `runIdOn`). Any other actor, and a board that does not exist, are
 * returned unchanged (the command then fails as it would have).
 */
export async function withRun(
  db: Pick<TestDb, 'owner'>,
  actor: Actor,
  boardKey: string,
  options: EnsureRunOptions = {},
): Promise<Actor> {
  // A run id that is not a UUID is a validation case of its own: leave it for the command to refuse.
  if (actor.type !== 'anson' || boardKey === '' || !UUID.test(actor.runId)) return actor;
  const runId = runIdOn(boardKey, actor.runId);
  const board = await db.owner.query<{ id: string }>('select id from boards where key = $1', [
    boardKey,
  ]);
  const boardId = board.rows[0]?.id;
  if (boardId !== undefined) await ensureRun(db, boardId, runId, options);
  return runId === actor.runId ? actor : { ...actor, runId };
}

/** A fresh run id. */
export const newRunId = (): string => randomUUID();
