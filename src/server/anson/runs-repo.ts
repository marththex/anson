/**
 * The run writer (design 3.2 "Anson", 7.3, 7.7, 7.9): the only code that writes `anson_runs`,
 * `model_calls` and `anson_messages`. Plain functions over the runtime pool; every statement is one
 * short transaction with no model call inside it (a `withTx` callback may be re-run after a
 * deadlock, so these callbacks only read and write rows).
 *
 * Lock order (AGENTS.md): none of these transactions writes board data in the sense of the
 * per-board lock, and none takes a board lock. `appendMessage` locks the `anson_conversations`
 * row (the runtime role can lock that table, but not `anson_messages` or `model_calls` rows) and
 * assigns `seq` under it; nothing here locks another table's row before it.
 *
 * Time comes from the caller's clock, never from the database default, so a test clock moves the
 * day of the daily budget.
 */
import type { CommandError } from '../../shared/errors.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Queryable } from '../commands/context.js';
import type { Pool } from '../db/pool.js';
import { withTx } from '../db/tx.js';
import type { ModelTier } from '../providers/types.js';
import type { BudgetLimits, ChargedUsage } from './budget.js';
import type { RunStatus } from './run-types.js';
import type { StoredPart } from './history.js';

export interface BoardRunInfo {
  id: string;
  archived: boolean;
}

/** The board a run is for, by key; undefined when there is none. */
export async function loadBoardRunInfo(
  db: Queryable,
  boardKey: string,
): Promise<BoardRunInfo | undefined> {
  const rows = await db.query<{ id: string; archived: boolean }>(
    'SELECT id, archived_at IS NOT NULL AS archived FROM boards WHERE key = $1',
    [boardKey],
  );
  return rows[0];
}

export interface StoredConversation {
  id: string;
  /** The person the thread belongs to; null for the board channel. */
  userId: string | null;
  kind: 'chat' | 'wizard' | 'board';
  archived: boolean;
}

export async function loadConversation(
  db: Queryable,
  boardId: string,
  conversationId: string,
): Promise<StoredConversation | undefined> {
  const rows = await db.query<{
    id: string;
    user_id: string | null;
    kind: StoredConversation['kind'];
    archived: boolean;
  }>(
    `SELECT id, user_id, kind, archived_at IS NOT NULL AS archived
       FROM anson_conversations WHERE board_id = $1 AND id = $2`,
    [boardId, conversationId],
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : { id: row.id, userId: row.user_id, kind: row.kind, archived: row.archived };
}

/** The live board channel of a board (the post office of runs that have no thread), if there is one. */
export async function loadBoardChannelId(db: Queryable, boardId: string): Promise<string | null> {
  const rows = await db.query<{ id: string }>(
    `SELECT id FROM anson_conversations
      WHERE board_id = $1 AND kind = 'board' AND archived_at IS NULL`,
    [boardId],
  );
  return rows[0]?.id ?? null;
}

export interface NewRun {
  boardId: string;
  conversationId: string | null;
  triggerType: 'request' | 'schedule' | 'event' | 'manual';
  triggerRef: string;
  task: string;
  /** The starting tier (`anson_runs.tier`); the tier of each call is on `model_calls`. */
  tier: ModelTier;
  startedAt: Date;
}

/** Writes the run row (status `running`) and returns its id. The loop does this before anything else. */
export async function insertRun(pool: Pool, run: NewRun): Promise<Result<string, CommandError>> {
  return withTx(pool, async (tx) => {
    const rows = await tx.tryQuery<{ id: string }>(
      `INSERT INTO anson_runs (board_id, conversation_id, trigger_type, trigger_ref, task, tier,
                               started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [
        run.boardId,
        run.conversationId,
        run.triggerType,
        run.triggerRef,
        run.task,
        run.tier,
        run.startedAt,
      ],
    );
    if (!rows.ok) return rows;
    const id = rows.value[0]?.id;
    return id === undefined ? err(commandError('internal', 'The run was not stored.')) : ok(id);
  });
}

/** What the guard of one step needs (design 7.7): the budgets, the pause flag and what is spent. */
export interface GuardInputs {
  limits: BudgetLimits;
  paused: boolean;
  /** `tokens_in + tokens_out` of this run, committed. */
  runUsed: number;
  /** Sum of the board's `model_calls` of today in the board's time zone. */
  dayUsed: number;
}

/**
 * One read of everything the guard needs, at `now`. "Today" starts at local midnight of the board's
 * time zone; a day with 23 or 25 hours (daylight saving) is handled by PostgreSQL.
 */
export async function loadGuardInputs(
  db: Queryable,
  boardId: string,
  runId: string,
  now: Date,
): Promise<GuardInputs | undefined> {
  const rows = await db.query<{
    budget_run_tokens: number;
    budget_day_tokens: number;
    paused: boolean;
    run_used: string;
    day_used: string;
  }>(
    `SELECT b.budget_run_tokens, b.budget_day_tokens,
            COALESCE(s.anson_paused, false) AS paused,
            COALESCE((SELECT r.tokens_in + r.tokens_out FROM anson_runs r
                       WHERE r.board_id = b.id AND r.id = $2), 0)::text AS run_used,
            COALESCE((SELECT sum(c.tokens_in + c.tokens_out) FROM model_calls c
                       WHERE c.board_id = b.id
                         AND c.occurred_at >=
                             (date_trunc('day', $3::timestamptz AT TIME ZONE b.timezone)
                                AT TIME ZONE b.timezone)), 0)::text AS day_used
       FROM boards b LEFT JOIN board_state s ON s.board_id = b.id
      WHERE b.id = $1`,
    [boardId, runId, now],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  return {
    limits: { runTokens: row.budget_run_tokens, dayTokens: row.budget_day_tokens },
    paused: row.paused,
    runUsed: Number(row.run_used),
    dayUsed: Number(row.day_used),
  };
}

/** One `model_calls` row. */
export interface CallRow {
  tier: ModelTier;
  providerId: string;
  model: string;
  usage: ChargedUsage;
  latencyMs: number;
  /** `cancelled`: the person cancelled the call; never an error, and not a provider failure. */
  status: 'ok' | 'error' | 'cancelled';
  /** A lower-case code; only with status `error`. */
  errorCode: string | null;
}

/**
 * Records the rows of one model call and adds their tokens to the run, in one transaction (the
 * budget reads both): called after every call, so a stop or a crash after it loses nothing.
 * `step` is the number of model calls the run has made so far.
 */
export async function recordModelCalls(
  pool: Pool,
  call: { boardId: string; runId: string; rows: readonly CallRow[]; step: number; now: Date },
): Promise<Result<void, CommandError>> {
  if (call.rows.length === 0) return ok(undefined);
  return withTx(pool, async (tx) => {
    let input = 0;
    let output = 0;
    let cached = 0;
    for (const row of call.rows) {
      const inserted = await tx.tryQuery(
        `INSERT INTO model_calls (board_id, run_id, tier, provider_id, model, tokens_in, tokens_out,
                                  tokens_cached, latency_ms, usage_estimated, status, error_code,
                                  occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [
          call.boardId,
          call.runId,
          row.tier,
          row.providerId,
          row.model,
          row.usage.input,
          row.usage.output,
          row.usage.cached,
          Math.max(0, Math.round(row.latencyMs)),
          row.usage.estimated,
          row.status,
          row.status === 'error' ? row.errorCode : null,
          call.now,
        ],
      );
      if (!inserted.ok) return inserted;
      input += row.usage.input;
      output += row.usage.output;
      cached += row.usage.cached;
    }
    const updated = await tx.tryQuery<{ id: string }>(
      `UPDATE anson_runs
          SET tokens_in = tokens_in + $3, tokens_out = tokens_out + $4,
              tokens_cached = tokens_cached + $5, steps = GREATEST(steps, $6)
        WHERE board_id = $1 AND id = $2 RETURNING id`,
      [call.boardId, call.runId, input, output, cached, call.step],
    );
    if (!updated.ok) return updated;
    return updated.value.length === 0
      ? err(commandError('not_found', 'The run does not exist.'))
      : ok(undefined);
  });
}

/** Adds the board changes a tool call made to the run's `writes`. */
export async function addRunWrites(
  pool: Pool,
  boardId: string,
  runId: string,
  writes: number,
): Promise<void> {
  if (writes <= 0) return;
  await withTx(pool, async (tx) => {
    await tx.query('UPDATE anson_runs SET writes = writes + $3 WHERE board_id = $1 AND id = $2', [
      boardId,
      runId,
      writes,
    ]);
    return ok(undefined);
  });
}

/**
 * Adds the tokens a sub-task run spent to the run that called it, so the caller's per-run budget
 * (design 7.7) counts them. The sub-task's own `model_calls` rows already count for the day; this
 * only moves the run's total (`tokens_in`, `tokens_out`, `tokens_cached`).
 */
export async function addRunUsage(
  pool: Pool,
  boardId: string,
  runId: string,
  usage: { input: number; output: number; cached: number },
): Promise<void> {
  if (usage.input + usage.output + usage.cached <= 0) return;
  await withTx(pool, async (tx) => {
    await tx.query(
      `UPDATE anson_runs
          SET tokens_in = tokens_in + $3, tokens_out = tokens_out + $4,
              tokens_cached = tokens_cached + $5
        WHERE board_id = $1 AND id = $2`,
      [boardId, runId, usage.input, usage.output, usage.cached],
    );
    return ok(undefined);
  });
}

/**
 * Closes the run once (a run that is no longer `running` is left alone): `closed`, `not_running`
 * (it was closed before), or `error` when the transaction failed and the row may still say `running`.
 */
export async function closeRun(
  pool: Pool,
  close: {
    boardId: string;
    runId: string;
    status: RunStatus;
    errorCode: string | null;
    now: Date;
  },
): Promise<'closed' | 'not_running' | 'error'> {
  try {
    const res = await withTx(pool, async (tx) => {
      const rows = await tx.query<{ id: string }>(
        `UPDATE anson_runs SET status = $3, finished_at = $4, error_code = $5
          WHERE board_id = $1 AND id = $2 AND status = 'running' RETURNING id`,
        [close.boardId, close.runId, close.status, close.now, close.errorCode],
      );
      return ok(rows.length > 0);
    });
    if (!res.ok) return 'error';
    return res.value ? 'closed' : 'not_running';
  } catch {
    return 'error';
  }
}

export interface StoredRow {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  content: unknown;
}

/** The newest `limit` messages of a thread, oldest first. */
export async function loadHistoryRows(
  db: Queryable,
  boardId: string,
  conversationId: string,
  limit: number,
): Promise<StoredRow[]> {
  const rows = await db.query<StoredRow>(
    `SELECT id, seq, role, content FROM anson_messages
      WHERE board_id = $1 AND conversation_id = $2 ORDER BY seq DESC LIMIT $3`,
    [boardId, conversationId, limit],
  );
  return rows.reverse();
}

/** A stored message and the person its thread belongs to, for `requestMessageFromStoredUserMessage`. */
export interface StoredTrigger {
  id: string;
  role: StoredRow['role'];
  content: unknown;
  /** `anson_conversations.user_id` of the thread. */
  userId: string | null;
}

/** The message `messageId` of this thread, or undefined (another thread's or board's message is not found). */
export async function loadTriggerMessage(
  db: Queryable,
  boardId: string,
  conversationId: string,
  messageId: string,
): Promise<StoredTrigger | undefined> {
  const rows = await db.query<{
    id: string;
    role: StoredRow['role'];
    content: unknown;
    user_id: string | null;
  }>(
    `SELECT m.id, m.role, m.content, c.user_id
       FROM anson_messages m
       JOIN anson_conversations c ON c.board_id = m.board_id AND c.id = m.conversation_id
      WHERE m.board_id = $1 AND m.conversation_id = $2 AND m.id = $3`,
    [boardId, conversationId, messageId],
  );
  const row = rows[0];
  return row === undefined
    ? undefined
    : { id: row.id, role: row.role, content: row.content, userId: row.user_id };
}

/** A lone surrogate (not half of a pair); `toWellFormed` is ES2024 and the build targets ES2023. */
const LONE_SURROGATE = /\p{Cs}/gu;

/**
 * A copy of a JSON value that PostgreSQL's `jsonb` accepts: NUL characters and lone surrogates (in
 * strings and in keys) are the two things it refuses, and a model or a person can send either.
 */
export function jsonbSafe(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '').replace(LONE_SURROGATE, '');
  if (typeof value !== 'object' || value === null || depth > 64) return value;
  if (Array.isArray(value)) return (value as unknown[]).map((v) => jsonbSafe(v, depth + 1));
  // fromEntries defines own properties, so a "__proto__" key stays data instead of setting a prototype.
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      jsonbSafe(key) as string,
      jsonbSafe(item, depth + 1),
    ]),
  );
}

export interface NewMessage {
  boardId: string;
  conversationId: string;
  role: StoredRow['role'];
  source: 'text' | 'voice' | 'cmdk' | 'system';
  content: readonly StoredPart[];
  /** The run that wrote it. It must be a run of this conversation (checked here). */
  runId: string | null;
  now: Date;
}

/**
 * Appends a message to a thread. Takes the conversation row `FOR NO KEY UPDATE` first, so two writers of
 * one thread cannot both pick the same `seq` (`anson_app` can lock `anson_conversations` rows but
 * not `anson_messages` ones; NO KEY UPDATE, not UPDATE, so it never blocks the foreign-key share of a
 * concurrent `insertRun` on the same thread), then checks that `runId` is a run of this very conversation and
 * numbers the message after the last. A run that belongs to another conversation (or to none) is
 * `invalid_state`: the composite foreign key only proves the run is on the board.
 */
export async function appendMessage(
  pool: Pool,
  message: NewMessage,
): Promise<Result<{ id: string; seq: number }, CommandError>> {
  return withTx(pool, async (tx) => {
    const locked = await tx.query<{ id: string }>(
      'SELECT id FROM anson_conversations WHERE board_id = $1 AND id = $2 FOR NO KEY UPDATE',
      [message.boardId, message.conversationId],
    );
    if (locked.length === 0) return err(commandError('not_found', 'Conversation not found.'));
    if (message.runId !== null) {
      const run = await tx.query(
        'SELECT 1 FROM anson_runs WHERE board_id = $1 AND id = $2 AND conversation_id = $3',
        [message.boardId, message.runId, message.conversationId],
      );
      if (run.length === 0) {
        return err(commandError('invalid_state', 'The run does not belong to this conversation.'));
      }
    }
    const next = await tx.query<{ seq: number }>(
      'SELECT COALESCE(max(seq) + 1, 0)::int AS seq FROM anson_messages WHERE conversation_id = $1',
      [message.conversationId],
    );
    const seq = next[0]?.seq ?? 0;
    const inserted = await tx.tryQuery<{ id: string }>(
      `INSERT INTO anson_messages (board_id, conversation_id, seq, role, source, content, run_id,
                                  created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING id`,
      [
        message.boardId,
        message.conversationId,
        seq,
        message.role,
        message.source,
        JSON.stringify(jsonbSafe(message.content)),
        message.runId,
        message.now,
      ],
    );
    if (!inserted.ok) return inserted;
    const id = inserted.value[0]?.id;
    return id === undefined
      ? err(commandError('internal', 'The message was not stored.'))
      : ok({ id, seq });
  });
}
