import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AutonomyActionType, AutonomyLevel, AutonomyMode } from '../../shared/autonomy.js';
import { AUTONOMY_ACTION_TYPES } from '../../shared/autonomy.js';
import { commandError } from '../../shared/errors.js';
import { warmupProgress } from '../anson/warmup.js';
import type { WarmupProgress } from '../anson/warmup.js';
import type { AuthService } from '../auth/hook.js';
import { storedLevel } from '../commands/autonomy.js';
import { loadAutonomyState } from '../commands/autonomy-commands.js';
import { poolQueryable } from '../commands/context.js';
import { roleAtLeast } from '../commands/permissions.js';
import { sendCommandError } from './errors.js';
import { boardFor, parseQuery } from './read-support.js';

const noQuery = z.strictObject({});

/** `GET /api/boards/:key/autonomy` (Owner): what the Autonomy tab shows. */
export interface AutonomyView {
  mode: AutonomyMode;
  /** A single cell was edited after the mode was chosen (REQ-AUTO-01#2). */
  custom: boolean;
  paused: boolean;
  /** The level of every action type as the resolver reads it: a missing row is `ask`. */
  matrix: Record<AutonomyActionType, AutonomyLevel>;
  budget: { runTokens: number; dayTokens: number };
  warmup: WarmupProgress & { done: boolean; applies: boolean };
}

/**

 * flag, the whole matrix, the budgets, the pause flag and the drafting warm-up status. Owners read
 * it (an instance Admin acts as Owner); a Member or Viewer gets 403 and a stranger the 404 of a
 * missing board (they read the mode, pause and budget share from `.../anson/status`). Writes are
 * `autonomy.setMode`, `autonomy.setLevel`, `budget.set`, `anson.pause` and `anson.resume` on the
 * generic command route.
 */
export function registerAutonomyRoute(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/autonomy', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    if (!roleAtLeast(board.role, 'owner')) {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only an Owner can see the autonomy settings.'),
      );
    }
    // After the role check, so a Member with a bad query learns 403, not what the query allows.
    if (parseQuery(request, reply, noQuery) === undefined) return reply;
    const state = await loadAutonomyState(db, board.id);
    const matrix = Object.fromEntries(
      AUTONOMY_ACTION_TYPES.map((t) => [t, storedLevel(t, state.settings)]),
    ) as AutonomyView['matrix'];
    const view: AutonomyView = {
      mode: state.board.autonomyMode,
      custom: state.custom,
      paused: state.board.ansonPaused,
      matrix,
      budget: state.budget,
      warmup: {
        ...(await warmupProgress(db, board.id)),
        done: !state.board.draftingWarmup,
        // Warm-up changes what the resolver does only while it runs and the row is not `never`.
        applies: state.board.draftingWarmup && matrix.draft_story !== 'never',
      },
    };
    return reply.send(view);
  });
}
