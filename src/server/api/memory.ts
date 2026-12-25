import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { canReadMemory, listMemory } from '../domain/memory.js';
import { sendCommandError } from './errors.js';
import { boardFor, parseQuery } from './read-support.js';

const noQuery = z.strictObject({});

/**
 * `GET /api/boards/:key/memory` (design 5.2, REQ-TOOL-09#4): the active entries of Anson's memory,
 * `{items:[{id, kind, text, source, approvedBy, sourceRunId, createdAt, version}], limit}`, oldest
 * first. Members and Owners read it (an instance Admin acts as Owner), like the Settings tab that
 * shows it (REQ-UI-09#2: the API enforces the limits of the tabs); a Viewer gets 403 and a
 * stranger the 404 of a missing board. Entries are added and forgotten through the generic command
 * route (`memory.remember`, `memory.forget`), never here.
 */
export function registerMemoryRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/memory', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    if (!canReadMemory(board.role)) {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', "Only a Member or an Owner can see Anson's memory."),
      );
    }
    // After the role check, so a Viewer with a bad query learns 403, not what the query allows.
    if (parseQuery(request, reply, noQuery) === undefined) return reply;
    return reply.send(await listMemory(db, board.id));
  });
}
