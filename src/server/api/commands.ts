import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { loadBoardContext, poolQueryable } from '../commands/context.js';
import { executeCommand } from '../commands/pipeline.js';
import { commandRegistry } from '../commands/registry.js';
import type { AnyCommandDef, CommandContext } from '../commands/types.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';

/**
 * True when a registered command may be called over HTTP on `POST /api/boards/:key/commands/:name`
 * (design 5.1). Commands that act on an existing board and are not system-only. Not reachable:
 * `board.create` (its own route, `POST /api/boards`), system-only commands (`rank.rebalance`,
 * ...), and the internal `undo.*` inverses, which are not registered at all (`undo.ts` keeps its
 * own table), so they answer 404 like any unknown name.
 */
export function isHttpCommand(def: AnyCommandDef): boolean {
  return def.scope === 'board' && def.systemMode !== 'only';
}

const envelope = z.strictObject({ input: z.unknown() });

/** The signed-in user as the acting user of a command, or a 401 reply (already sent). */
function userActor(
  request: FastifyRequest,
  reply: FastifyReply,
): CommandContext['actor'] | undefined {
  const session = request.session;
  if (session === null) {
    void sendCommandError(request, reply, commandError('unauthenticated', 'Sign in to continue.'));
    return undefined;
  }
  return { type: 'user', userId: session.user.id, instanceRole: session.user.role };
}

/**
 * Runs one command for the signed-in user and writes the response: `{status:'applied', value,
 * eventIds}` with `okStatus`, `202 {status:'proposed', proposalId}`, or the design 5.4 error body.
 * `boardKey` is empty for `board.create`. The only HTTP caller of `executeCommand`.
 */
export async function respondToCommand(
  request: FastifyRequest,
  reply: FastifyReply,
  auth: AuthService,
  call: { name: string; boardKey: string; rawInput: unknown; okStatus?: number },
): Promise<FastifyReply> {
  noStore(reply);
  const actor = userActor(request, reply);
  if (actor === undefined) return reply;
  const result = await executeCommand(call.name, call.rawInput, {
    actor,
    boardKey: call.boardKey,
    clock: auth.clock,
    requestId: request.id,
    pool: auth.pool,
    // Name and code only: an exception's text can quote input or SQL.
    logError: (e) => {
      request.log.error(
        {
          command: call.name,
          errorName: e instanceof Error ? e.name : 'unknown',
          errorCode: (e as { code?: unknown } | null)?.code,
        },
        'command failed unexpectedly',
      );
    },
  });
  if (!result.ok) return sendCommandError(request, reply, result.error);
  const outcome = result.value;
  if (outcome.status === 'proposed') {
    return reply.status(202).send({ status: 'proposed', proposalId: outcome.proposalId });
  }
  return reply
    .status(call.okStatus ?? 200)
    .send({ status: 'applied', value: outcome.value, eventIds: outcome.eventIds });
}

/**
 * `POST /api/boards/:key/commands/:name` with body `{ input }` (design 5.1): the one write
 * endpoint for board data. Order, so a stranger learns nothing: the command name must be an
 * HTTP-reachable registry entry (404 otherwise), then the caller must be able to see the board
 * (the same 404 as for a missing board, whatever the input), then the envelope and the command's
 * own validation run inside `executeCommand`. CSRF and the session are checked by the global hooks.
 */
export function registerCommandRoute(app: FastifyInstance, auth: AuthService): void {
  app.post('/api/boards/:key/commands/:name', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const name = paramOf(request, 'name');
    const def = commandRegistry.get(name);
    if (def === undefined || !isHttpCommand(def)) {
      return sendCommandError(request, reply, commandError('not_found', 'Command not found.'));
    }
    const boardKey = paramOf(request, 'key');
    const board = await loadBoardContext(poolQueryable(auth.pool), boardKey, {
      kind: 'user',
      userId: session.user.id,
      isAdmin: session.user.role === 'admin',
    });
    if (!board.ok) return sendCommandError(request, reply, board.error);
    const body = envelope.safeParse(request.body ?? {});
    if (!body.success) {
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(body.error),
        }),
      );
    }
    return respondToCommand(request, reply, auth, { name, boardKey, rawInput: body.data.input });
  });
}
