import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { withSnapshot } from '../commands/proposal-service.js';
import { activityCursorShape, listActivity } from '../domain/activity.js';
import type { ActivityCursor } from '../domain/activity.js';
import { decodeCursor, encodeCursor } from '../domain/cursor.js';
import { sendCommandError } from './errors.js';
import { boardFor, cursorParam, limitParam, parseQuery } from './read-support.js';

const activityQuery = z.strictObject({
  limit: limitParam(50, 20),
  cursor: cursorParam,
});

/**
 * The right-panel reads (design 5.2, 12): "What Anson did" and the notices half of "Needs you".
 *
 * - `GET /api/boards/:key/activity?limit=&cursor=`: any member, a Viewer too. Anson's runs newest
 *   first (20 a page, up to 50), each with its events newest first: `{items:[{runId, startedAt,
 *   lastEventAt, trigger, task, status, finishedAt, eventCount, undoableCount, undoneCount,
 *   undoable, undone, eventsTruncated, events:[...]}], nextCursor}`. An event has the shape of the
 *   board feed (`/events`): type, entity ids, item key, time, Anson's `reason` and `trigger`,
 *   `approvedBy`, `undoable`, `undone`, `changedFields`; no before and after values, no prompt and
 *   no model reply. The run is undone with `undo.run`, one change with `undo.event`, both through
 *   the generic command route. The two reads of a page share one snapshot.
 * - `GET /api/boards/:key/notices`: any member. A placeholder until the `notices` table and the
 *   rules that fill it land (Phase 4): it answers an empty list in the paged shape, so the client
 *   can call it now. Pending proposals, the other half of "Needs you", are
 *   `GET .../proposals?status=pending`.
 */
export function registerActivityRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/activity', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const q = parseQuery(request, reply, activityQuery);
    if (q === undefined) return reply;
    const scope = { kind: 'activity', boardId: board.id } as const;
    let before: ActivityCursor | undefined;
    if (q.cursor !== undefined) {
      const decoded = decodeCursor(q.cursor, scope, activityCursorShape);
      if (!decoded.ok) return sendCommandError(request, reply, decoded.error);
      before = decoded.value;
    }
    const result = await withSnapshot(auth.pool, (snapshot) =>
      listActivity(snapshot, board, { limit: q.limit, ...(before && { before }) }),
    );
    return {
      items: result.items,
      nextCursor: result.next === null ? null : encodeCursor(scope, result.next),
    };
  });

  app.get('/api/boards/:key/notices', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    return { items: [], nextCursor: null };
  });
}
