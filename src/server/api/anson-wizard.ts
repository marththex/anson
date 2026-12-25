import { PassThrough } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { commandError } from '../../shared/errors.js';
import type { WizardService } from '../anson/wizard.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { routeLimit } from '../security/rate-limit.js';
import { ansonContext, messageBody, sendStream, UUID } from './anson-stream.js';
import { fieldProblems } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';

/**
 * The routes of wizard step 5, "Tell Anson about the project" (design 5.2, 7.4; REQ-DRAFT-05,
 * REQ-ACC-09; `anson/wizard.ts` holds the rules):
 *
 * - `GET /api/boards/:key/anson/wizard`: `{available, paused, conversationId, questions}`; the step
 *   is offered only when `available` (a planner model is connected).
 * - `POST .../wizard/conversation`: the person's interview thread (made on the first call).
 * - `GET .../wizard/conversations/:id`: the thread with its tool lines.
 * - `POST .../wizard/conversations/:id/messages` `{text, source?}`: stores the message and streams
 *   the run's events (the same frames as the chat). Without a model the answer is the "connect a
 *   model" notice and no model is called. Limited like the chat: 20 a minute per user.
 * - `POST .../wizard/runs/:id/cancel`: stops the run.
 *
 * Who may run it: a board Owner, and so an instance Admin (who acts as Owner on every board). The
 * interview proposes work for the board; people who cannot approve it have no use for it. A member
 * who is not an Owner gets 403, a stranger the 404 of a missing board. The body has no field that
 * could change what the run does: the proposal-only rule and the question cap come from the task.
 */
export function registerAnsonWizardRoutes(
  app: FastifyInstance,
  auth: AuthService,
  wizard: WizardService,
): void {
  const db = poolQueryable(auth.pool);
  const open = new Set<PassThrough>();

  app.addHook('preClose', async () => {
    await wizard.close();
    for (const out of open) out.end();
  });

  const context = async (
    request: Parameters<typeof ansonContext>[0],
    reply: Parameters<typeof ansonContext>[1],
  ) => {
    const ctx = await ansonContext(request, reply, db);
    if (ctx === undefined) return undefined;
    if (ctx.role !== 'owner') {
      void sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only a board Owner can tell Anson about the project.'),
      );
      return undefined;
    }
    return ctx;
  };

  const notFound = (
    request: Parameters<typeof ansonContext>[0],
    reply: Parameters<typeof ansonContext>[1],
  ) => sendCommandError(request, reply, commandError('not_found', 'Not found.'));

  app.get('/api/boards/:key/anson/wizard', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    return reply.send(await wizard.status(ctx.board, ctx.user));
  });

  app.post('/api/boards/:key/anson/wizard/conversation', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const made = await wizard.start(ctx.board, ctx.user);
    if (!made.ok) return sendCommandError(request, reply, made.error);
    // 201 for a new interview, 200 for the one that was already there.
    return reply
      .status(made.value.created ? 201 : 200)
      .send({ conversation: made.value.conversation });
  });

  app.get('/api/boards/:key/anson/wizard/conversations/:id', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!UUID.test(id)) return notFound(request, reply);
    const thread = await wizard.getConversation(ctx.board, ctx.user, id);
    if (!thread.ok) return sendCommandError(request, reply, thread.error);
    if (thread.value.conversation.kind !== 'wizard') return notFound(request, reply);
    return reply.send(thread.value);
  });

  app.post(
    '/api/boards/:key/anson/wizard/conversations/:id/messages',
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
      const started = await wizard.sendMessage(ctx.board, ctx.user, id, body.data);
      if (!started.ok) return sendCommandError(request, reply, started.error);
      return sendStream(reply, started.value, open);
    },
  );

  app.post('/api/boards/:key/anson/wizard/runs/:id/cancel', async (request, reply) => {
    const ctx = await context(request, reply);
    if (ctx === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!UUID.test(id)) return notFound(request, reply);
    const result = await wizard.cancelRun(ctx.board, ctx.user, id);
    if (!result.ok) return sendCommandError(request, reply, result.error);
    return reply.send(result.value);
  });
}
