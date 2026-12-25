import { PassThrough } from 'node:stream';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { MAX_MESSAGE_LENGTH } from '../anson/chat.js';
import type { ChatBoard, ChatStream, ChatStreamEvent, ChatUser } from '../anson/chat.js';
import type { Queryable } from '../commands/context.js';
import { boardFor } from './read-support.js';

/**
 * What the Anson chat routes and the wizard interview routes share: the body of a message, the
 * board and person of a request, and the `text/event-stream` answer of a started message
 * (design 5.2, 7.1).
 */

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A lone surrogate (not half of a pair): PostgreSQL's `jsonb` refuses it. */
const LONE_SURROGATE = /\p{Cs}/u;

export const messageBody = z.strictObject({
  text: z
    .string()
    .max(MAX_MESSAGE_LENGTH)
    .refine((v) => v.trim() !== '', 'must not be empty')
    .refine((v) => !v.includes('\u0000') && !LONE_SURROGATE.test(v), 'has unusable characters'),
  source: z.enum(['text', 'voice', 'cmdk']).default('text'),
});

/** Keep-alive comment interval of the message stream. */
const PING_MS = 15_000;

const frame = (event: ChatStreamEvent): string =>
  `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

/** The board and the signed-in person of a request; replies 401 or 404 and returns undefined. */
export async function ansonContext(
  request: Parameters<typeof boardFor>[0],
  reply: Parameters<typeof boardFor>[1],
  db: Queryable,
): Promise<{ board: ChatBoard; user: ChatUser; role: 'owner' | 'member' | 'viewer' } | undefined> {
  const found = await boardFor(request, reply, db);
  const session = request.session;
  if (found === undefined || session === null) return undefined;
  return {
    board: {
      id: found.id,
      key: found.key,
      archived: found.archived,
      ansonPaused: found.ansonPaused,
    },
    user: { userId: session.user.id, isAdmin: session.user.role === 'admin' },
    role: found.role,
  };
}

/** Streams a started message's events to the client. `open` holds the live streams (shutdown ends them). */
export function sendStream(
  reply: FastifyReply,
  started: ChatStream,
  open: Set<PassThrough>,
): FastifyReply {
  // The client may have left while the message was stored: the run goes on, nobody listens.
  if (reply.raw.destroyed) return reply.status(204).send();
  const out = new PassThrough();
  open.add(out);
  const detach = started.attach((event) => {
    if (!out.destroyed && !out.writableEnded) out.write(frame(event));
  });
  const ping = setInterval(() => {
    // A stalled client gets no more pings; events are always written (the answer is bounded
    // by the message limit), so only the keep-alives are dropped while the buffer is full.
    if (!out.destroyed && !out.writableEnded && !out.writableNeedDrain) out.write(': ping\n\n');
  }, PING_MS);
  const release = (): void => {
    clearInterval(ping);
    detach();
    open.delete(out);
  };
  // The client leaving ends only its stream; the run goes on and stores its answer.
  reply.raw.once('close', () => {
    release();
    out.destroy();
  });
  void started.finished.then(() => {
    release();
    out.end();
  });
  void reply
    .header('content-type', 'text/event-stream; charset=utf-8')
    .header('cache-control', 'no-cache, no-transform')
    .header('x-accel-buffering', 'no');
  return reply.send(out);
}
