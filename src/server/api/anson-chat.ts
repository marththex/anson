import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { ChatService } from '../anson/chat.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { routeLimit } from '../security/rate-limit.js';
import { ansonContext, messageBody, sendStream, UUID } from './anson-stream.js';
import { fieldProblems } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';
import { boardFor, parseQuery } from './read-support.js';

const listQuery = z.strictObject({ kind: z.enum(['board']).optional() });

/**
 * The Anson chat routes (design 5.2, 7.1, 7.9; `anson/chat.ts` holds the rules):
 *
 * - `GET /api/boards/:key/anson/conversations[?kind=board]`: the person's own threads, or the
 *   board channel.
 * - `POST .../conversations`: a new, empty thread of the signed-in person.
 * - `GET .../conversations/:id`: the whole thread with its tool lines (own threads and the board
 *   channel; any other thread is 404).
 * - `POST .../conversations/:id/messages` `{text, source?}`: stores the message and streams the
 *   run's events as `text/event-stream` (`run`, `delta`, `tool`, `card`, `proposal`, `notice`,
 *   `retract`, `message`, `done`). A client that goes away does not stop the run. Limited to 20
 *   a minute per user.
 * - `POST .../runs/:id/cancel`: stops the run (the owner of its thread only).
 * - `GET .../prompts`: the suggested prompts and whether a model is connected.
 *
 * Every route is board scoped through `loadBoardContext` (a stranger gets the 404 of a missing
 * board). Any member, a Viewer included, may chat: what a run may change is decided by the
 * command pipeline, not here.
 */
export function registerAnsonChatRoutes(
  app: FastifyInstance,
  auth: AuthService,
  chat: ChatService,
): void {
  const db = poolQueryable(auth.pool);
  const open = new Set<PassThrough>();

  // Shutdown: stop the runs (their rows are closed while the pool is still open), end the streams.
  app.addHook('preClose', async () => {
    // The runs first: each tells its client `done` (cancelled) before its stream ends.
    await chat.close();
    for (const out of open) out.end();
  });

  const context = (
    request: Parameters<typeof boardFor>[0],
    reply: Parameters<typeof boardFor>[1],
  ) => ansonContext(request, reply, db);

  const notFound = (
    request: Parameters<typeof boardFor>[0],
    reply: Parameters<typeof boardFor>[1],
  ) => sendCommandError(request, reply, commandError('not_found', 'Not found.'));

  app.get('/api/boards/:key/anson/conversations', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const q = parseQuery(request, reply, listQuery);
    if (q === undefined) return reply;
    return reply.send({
      items: await chat.listConversations(ctx.board, ctx.user, q.kind),
    });
  });

  app.post('/api/boards/:key/anson/conversations', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const made = await chat.createConversation(ctx.board, ctx.user);
    if (!made.ok) return sendCommandError(request, reply, made.error);
    return reply.status(201).send({ conversation: made.value });
  });

  app.get('/api/boards/:key/anson/conversations/:id', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!UUID.test(id)) return notFound(request, reply);
    const thread = await chat.getConversation(ctx.board, ctx.user, id);
    if (!thread.ok) return sendCommandError(request, reply, thread.error);
    return reply.send(thread.value);
  });

  app.post(
    '/api/boards/:key/anson/conversations/:id/messages',
    { config: routeLimit('ansonMessage') },
    async (request, reply) => {
      const ctx = await context(request, reply);
      if (ctx === undefined) return reply;
      const id = paramOf(request, 'id');
      if (!UUID.test(id)) return notFound(request, reply);
      const body = messageBody.safeParse(request.body ?? {});
      if (!body.success) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', 'The request is not valid.', {
            fields: fieldProblems(body.error),
          }),
        );
      }
      const started = await chat.sendMessage(ctx.board, ctx.user, id, body.data);
      if (!started.ok) return sendCommandError(request, reply, started.error);

      return sendStream(reply, started.value, open);
    },
  );

  app.post('/api/boards/:key/anson/runs/:id/cancel', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!UUID.test(id)) return notFound(request, reply);
    const result = await chat.cancelRun(ctx.board, ctx.user, id);
    if (!result.ok) return sendCommandError(request, reply, result.error);
    return reply.send(result.value);
  });

  app.get('/api/boards/:key/anson/prompts', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    return reply.send(await chat.prompts(ctx.board));
  });
}
