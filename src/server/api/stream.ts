import type { FastifyInstance } from 'fastify';
import { commandError } from '../../shared/errors.js';
import { loadBoardContext, poolQueryable } from '../commands/context.js';
import type { AuthService } from '../auth/hook.js';
import type { SseHub } from '../sse/hub.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';

const LAST_EVENT_ID = /^[0-9]{1,15}$/;

/** `Last-Event-ID` as a number; anything that is not a plain non-negative integer means "none". */
export function parseLastEventId(header: string | string[] | undefined): number | undefined {
  if (typeof header !== 'string') return undefined;
  const trimmed = header.trim();
  return LAST_EVENT_ID.test(trimmed) ? Number(trimmed) : undefined;
}

/**
 * `GET /api/boards/:key/stream` (design 4.5, REQ-LIVE-01/02): a `text/event-stream` of the board's
 * events for members. The session hook has already required a live session (401 otherwise); a
 * non-member gets the same 404 as a missing board. The hub closes the stream when the client goes,
 * on a control message, or when the 60 s re-check finds the session or membership gone, and
 * `preClose` ends every stream so shutdown never waits for a client.
 */
export function registerStreamRoute(app: FastifyInstance, auth: AuthService, hub: SseHub): void {
  app.addHook('preClose', () => {
    hub.closeAll();
  });

  app.get('/api/boards/:key/stream', async (request, reply) => {
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const userId = session.user.id;
    const context = await loadBoardContext(poolQueryable(auth.pool), paramOf(request, 'key'), {
      kind: 'user',
      userId,
      isAdmin: session.user.role === 'admin',
    });
    if (!context.ok) return sendCommandError(request, reply, context.error);

    // The client may leave while the replay is read: remember it, and end the stream if so.
    let gone = false;
    const open: { body?: { destroy(): void } } = {};
    reply.raw.once('close', () => {
      gone = true;
      open.body?.destroy();
    });
    const lastEventId = parseLastEventId(request.headers['last-event-id']);
    const opened = await hub.open({
      boardId: context.value.id,
      boardKey: context.value.key,
      userId,
      sessionId: session.id,
      ...(lastEventId === undefined ? {} : { lastEventId }),
    });
    if (!opened.ok) return sendCommandError(request, reply, opened.error);
    open.body = opened.value;
    if (gone) {
      opened.value.destroy();
      return reply.status(204).send();
    }
    void reply
      .header('content-type', 'text/event-stream; charset=utf-8')
      // no-transform and X-Accel-Buffering keep proxies from buffering or compressing the stream.
      .header('cache-control', 'no-cache, no-transform')
      .header('x-accel-buffering', 'no');
    return reply.send(opened.value);
  });
}
