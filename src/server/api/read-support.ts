import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { Queryable } from '../commands/context.js';
import { loadBoardContext } from '../commands/context.js';
import type { BoardContext } from '../commands/types.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';

/** The signed-in user and, for a board route, the board they may see (404 otherwise). Replies
 * and returns undefined when there is no session or no access; the caller returns the reply. */
export async function boardFor(
  request: FastifyRequest,
  reply: FastifyReply,
  db: Queryable,
): Promise<BoardContext | undefined> {
  noStore(reply);
  const session = request.session;
  if (session === null) {
    void sendCommandError(request, reply, commandError('unauthenticated', 'Sign in to continue.'));
    return undefined;
  }
  const board = await loadBoardContext(db, paramOf(request, 'key'), {
    kind: 'user',
    userId: session.user.id,
    isAdmin: session.user.role === 'admin',
  });
  if (!board.ok) {
    void sendCommandError(request, reply, board.error);
    return undefined;
  }
  return board.value;
}

/** Parses `request.query` against `schema`; a failure replies 422 with field paths and returns
 * undefined. Unknown parameters are refused by the (strict) schemas, so a typo never silently
 * returns an unfiltered list. */
export function parseQuery<S extends z.ZodType>(
  request: FastifyRequest,
  reply: FastifyReply,
  schema: S,
): z.output<S> | undefined {
  const parsed = schema.safeParse(request.query ?? {});
  if (!parsed.success) {
    void sendCommandError(
      request,
      reply,
      commandError('validation_failed', 'The request is not valid.', {
        fields: fieldProblems(parsed.error),
      }),
    );
    return undefined;
  }
  return parsed.data;
}

export const DEFAULT_PAGE = 50;
export const MAX_PAGE = 200;

/** `?limit=`: 1 to `max` digits-only integer, absent means `fallback`. */
export const limitParam = (max: number, fallback: number) =>
  z
    .string()
    .regex(/^[0-9]{1,4}$/, 'must be a whole number')
    .transform(Number)
    .pipe(z.int().min(1).max(max))
    .optional()
    .transform((n) => n ?? fallback);

/** A comma-separated list of 1 to `max` values that each pass `item`. */
export const csvParam = <O>(item: z.ZodType<O, string>, max = 10) =>
  z
    .string()
    .max(600)
    .transform((s) => s.split(','))
    .pipe(z.array(item).min(1).max(max));

/** `true`, `false`, `1` or `0`. */
export const boolParam = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

export const cursorParam = z.string().min(1).max(400).optional();

/** An item key in a URL or query: upper-cased, so `ans-12` finds `ANS-12`. */
export const itemKeyText = z
  .string()
  .max(20)
  .transform((s) => s.toUpperCase());
