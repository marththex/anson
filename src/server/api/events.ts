import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { decodeCursor, encodeCursor, filterHash } from '../domain/cursor.js';
import { eventCursorShape, findItemId, listEvents } from '../domain/queries.js';
import { sendCommandError } from './errors.js';
import {
  DEFAULT_PAGE,
  MAX_PAGE,
  boardFor,
  csvParam,
  cursorParam,
  itemKeyText,
  limitParam,
  parseQuery,
} from './read-support.js';

const feedQuery = z.strictObject({
  after: z
    .string()
    .regex(/^[0-9]{1,15}$/)
    .transform(Number)
    .optional(),
  actor: z.union([z.enum(['user', 'anson', 'system']), z.uuid()]).optional(),
  itemKey: itemKeyText.pipe(z.string().regex(/^[A-Z][A-Z0-9]{1,5}-[1-9][0-9]*$/)).optional(),
  type: csvParam(z.string().regex(/^[A-Za-z][A-Za-z0-9.]{0,63}$/), 10).optional(),
  limit: limitParam(MAX_PAGE, DEFAULT_PAGE),
  cursor: cursorParam,
});

/**
 * `GET /api/boards/:key/events` (REQ-CMD-10): the board's events, newest first, with filters for
 * the actor (a type or a user id), an item key and event types. `after` keeps only events with a
 * higher id than the one given. A member sees every event of their board; the feed names the
 * fields that changed, the item history route carries the before and after values.
 */
export function registerEventRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/events', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const q = parseQuery(request, reply, feedQuery);
    if (q === undefined) return reply;
    const scope = {
      kind: 'events',
      boardId: board.id,
      filter: filterHash({
        after: q.after,
        actor: q.actor,
        itemKey: q.itemKey,
        type: q.type,
      }),
    } as const;
    let before;
    if (q.cursor !== undefined) {
      const decoded = decodeCursor(q.cursor, scope, eventCursorShape);
      if (!decoded.ok) return sendCommandError(request, reply, decoded.error);
      before = decoded.value;
    }
    let itemId: string | undefined;
    if (q.itemKey !== undefined) {
      itemId = await findItemId(db, board.id, q.itemKey);
      if (itemId === undefined) {
        return sendCommandError(request, reply, commandError('not_found', 'Item not found.'));
      }
    }
    const result = await listEvents(
      db,
      board,
      {
        ...(q.after !== undefined && { after: q.after }),
        ...(q.actor !== undefined && { actor: q.actor }),
        ...(itemId !== undefined && { itemId }),
        ...(q.type && { types: q.type }),
      },
      { limit: q.limit, ...(before && { before }) },
      false,
    );
    return {
      items: result.items,
      nextCursor: result.next === null ? null : encodeCursor(scope, result.next),
    };
  });
}
