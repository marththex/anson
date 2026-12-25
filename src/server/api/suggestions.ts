import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { roleAtLeast } from '../commands/permissions.js';
import { listSuggestions } from '../domain/suggestions.js';
import { sendCommandError } from './errors.js';
import { boardFor, limitParam, parseQuery } from './read-support.js';

const listQuery = z.strictObject({
  status: z.enum(['open', 'accepted', 'dismissed']).optional(),
  limit: limitParam(200, 100),
});

/**
 * `GET /api/boards/:key/suggestions?status=&limit=` (design 5.2, REQ-AUTO-11): the earned-autonomy
 * suggestions of the board, newest first, `{items:[{id, actionType, toLevel, stats, status,
 * createdAt, decidedBy, decidedAt, snoozeUntil}]}`. Owners read it (an instance Admin acts as
 * Owner); a Member or Viewer gets 403 and a stranger the 404 of a missing board. The suggestions
 * are decided with `suggestion.decide` on the generic command route, never here.
 */
export function registerSuggestionRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/suggestions', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    if (!roleAtLeast(board.role, 'owner')) {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only an Owner can see earned-autonomy suggestions.'),
      );
    }
    // After the role check, so a Member with a bad query learns 403, not what the query allows.
    const q = parseQuery(request, reply, listQuery);
    if (q === undefined) return reply;
    return reply.send({
      items: await listSuggestions(db, board.id, {
        limit: q.limit,
        ...(q.status === undefined ? {} : { status: q.status }),
      }),
    });
  });
}
