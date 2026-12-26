import type { FastifyInstance } from 'fastify';
import { systemClock } from '../../shared/clock.js';
import type { Clock } from '../../shared/clock.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { roleAtLeast } from '../commands/permissions.js';
import { boardFor } from './read-support.js';

/** What the sidebar's Anson status block shows (REQ-UI-02#1, REQ-AUTO-12#3). */
export interface AnsonStatusView {
  mode: 'autopilot' | 'supervised';
  paused: boolean;
  /** The caller may pause and resume (a Member or better; `anson.pause` is checked again there). */
  canPause: boolean;
  budget: {
    /** The board's daily token budget. */
    dayTokens: number;
    /** Tokens of every `model_calls` row of today in the board's time zone. */
    usedTokens: number;
    /** Whole percent of the daily budget used, never above 100; 0 when the budget is 0. */
    percent: number;
  };
}

/** Whole percent of `limit` that `used` is, clamped to 0 to 100 (0 when there is no budget). */
export function usagePercent(used: number, limit: number): number {
  if (limit <= 0) return 0;
  return Math.min(100, Math.max(0, Math.floor((used * 100) / limit)));
}

/**
 * `GET /api/boards/:key/anson/status` (design 5.2, 16.3): `{mode, paused, budget}` for any member
 * (a Viewer included; the full matrix and budgets stay Owner-only on `.../autonomy`). The day's use
 * is summed from `model_calls` with the same "today in the board's time zone" rule as the run guard
 * (`loadGuardInputs`), never from `anson_runs`, whose child runs would count twice.
 */
export function registerAnsonStatusRoute(
  app: FastifyInstance,
  auth: AuthService,
  clock: Clock = systemClock,
): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/anson/status', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const rows = await db.query<{
      autonomy_mode: 'autopilot' | 'supervised';
      budget_day_tokens: number;
      day_used: string;
    }>(
      `SELECT b.autonomy_mode, b.budget_day_tokens,
              COALESCE((SELECT sum(c.tokens_in + c.tokens_out) FROM model_calls c
                         WHERE c.board_id = b.id
                           AND c.occurred_at >=
                               (date_trunc('day', $2::timestamptz AT TIME ZONE b.timezone)
                                  AT TIME ZONE b.timezone)), 0)::text AS day_used
         FROM boards b WHERE b.id = $1`,
      [board.id, clock.now()],
    );
    const row = rows[0];
    const used = Number(row?.day_used ?? 0);
    const limit = row?.budget_day_tokens ?? 0;
    const view: AnsonStatusView = {
      mode: row?.autonomy_mode ?? 'supervised',
      paused: board.ansonPaused,
      canPause: roleAtLeast(board.role, 'member'),
      budget: { dayTokens: limit, usedTokens: used, percent: usagePercent(used, limit) },
    };
    return reply.send(view);
  });
}
