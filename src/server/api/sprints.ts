import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { decodeCursor, encodeCursor, filterHash } from '../domain/cursor.js';
import { getSprintDetail, listSprints, sprintCursorShape } from '../domain/queries.js';
import { sendCommandError } from './errors.js';
import { isUuid, paramOf } from './links.js';
import {
  DEFAULT_PAGE,
  MAX_PAGE,
  boardFor,
  csvParam,
  cursorParam,
  limitParam,
  parseQuery,
} from './read-support.js';

const listQuery = z.strictObject({
  state: csvParam(z.enum(['planned', 'active', 'completed']), 3).optional(),
  limit: limitParam(MAX_PAGE, DEFAULT_PAGE),
  cursor: cursorParam,
});

/**
 * Sprint reads: the list (newest first, archived sprints left out) and one sprint with its items,
 * commitments and capacity. A sprint id that is malformed, unknown, archived or from another board
 * is the same 404.
 */
export function registerSprintRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/sprints', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const q = parseQuery(request, reply, listQuery);
    if (q === undefined) return reply;
    const scope = {
      kind: 'sprints',
      boardId: board.id,
      filter: filterHash({ state: q.state }),
    } as const;
    let after;
    if (q.cursor !== undefined) {
      const decoded = decodeCursor(q.cursor, scope, sprintCursorShape);
      if (!decoded.ok) return sendCommandError(request, reply, decoded.error);
      after = decoded.value;
    }
    const result = await listSprints(
      db,
      board,
      { ...(q.state && { states: q.state }) },
      { limit: q.limit, ...(after && { after }) },
    );
    return {
      items: result.items,
      nextCursor: result.next === null ? null : encodeCursor(scope, result.next),
    };
  });

  app.get('/api/boards/:key/sprints/:id', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const id = paramOf(request, 'id');
    const sprint = isUuid(id) ? await getSprintDetail(db, board.id, id) : undefined;
    if (sprint === undefined) {
      return sendCommandError(request, reply, commandError('not_found', 'Sprint not found.'));
    }
    return { sprint };
  });
}
