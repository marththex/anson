import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  proposalAcceptBatchInput,
  proposalRejectBatchInput,
} from '../../shared/commands/proposals.js';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { canReadMemory } from '../domain/memory.js';
import {
  acceptBatch,
  listProposals,
  rejectBatch,
  withSnapshot,
} from '../commands/proposal-service.js';
import type { BatchCall, BatchResult } from '../commands/proposal-service.js';
import type { Result } from '../../shared/result.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';
import { boardFor, limitParam, parseQuery } from './read-support.js';

const listQuery = z.strictObject({
  status: z.enum(['pending', 'accepted', 'rejected', 'superseded', 'expired']).optional(),
  limit: limitParam(200, 100),
});

const envelope = z.strictObject({ input: z.unknown() });

/**
 * The proposal routes (design 5.2, 8.3):
 *
 * - `GET /api/boards/:key/proposals?status=&limit=`: any member; oldest first; a pending proposal
 *   whose item moved on carries `conflict`.
 * - `POST /api/boards/:key/proposals/accept-batch` and `/reject-batch`, body `{input:
 *   {proposalIds, reason?}}`: one transaction per proposal in creation order, answer `200
 *   {results:[{proposalId, status, error?, eventIds?}]}` with `status` accepted, rejected, conflict
 *   or failure. A single accept or reject is `POST .../commands/proposal.accept` (or `.reject`).
 *
 * Both batch routes call `executeCommand` once per proposal, so the permission, CSRF and audit
 * rules are those of every command. A stranger gets the 404 of a missing board before the body is
 * looked at.
 */
export function registerProposalRoutes(app: FastifyInstance, auth: AuthService): void {
  const db = poolQueryable(auth.pool);

  app.get('/api/boards/:key/proposals', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const q = parseQuery(request, reply, listQuery);
    if (q === undefined) return reply;
    // One snapshot: a proposal's conflict is read from the item row and its events together.
    const items = await withSnapshot(auth.pool, (snapshot) =>
      listProposals(snapshot, board.id, {
        limit: q.limit,
        // A Viewer may not read Anson's memory, so a memory proposal's text is left out for them.
        hideMemoryText: !canReadMemory(board.role),
        ...(q.status === undefined ? {} : { status: q.status }),
      }),
    );
    return reply.send({ items });
  });

  const batch = async (
    request: FastifyRequest,
    reply: FastifyReply,
    run: (call: BatchCall, input: unknown) => Promise<Result<BatchResult[]>>,
    schema: z.ZodType,
  ): Promise<FastifyReply> => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const body = envelope.safeParse(request.body ?? {});
    const input = body.success ? schema.safeParse(body.data.input) : body;
    if (!input.success) {
      noStore(reply);
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(input.error),
        }),
      );
    }
    const results = await run(
      {
        pool: auth.pool,
        clock: auth.clock,
        requestId: request.id,
        boardKey: paramOf(request, 'key'),
        userId: session.user.id,
        instanceRole: session.user.role,
        // Name and code only: an exception's text can quote input or SQL.
        logError: (e) => {
          request.log.error(
            {
              errorName: e instanceof Error ? e.name : 'unknown',
              errorCode: (e as { code?: unknown } | null)?.code,
            },
            'proposal batch failed unexpectedly',
          );
        },
      },
      input.data,
    );
    if (!results.ok) return sendCommandError(request, reply, results.error);
    return reply.send({ results: results.value });
  };

  app.post('/api/boards/:key/proposals/accept-batch', (request, reply) =>
    batch(
      request,
      reply,
      (call, input) => acceptBatch(call, (input as { proposalIds: string[] }).proposalIds),
      proposalAcceptBatchInput,
    ),
  );

  app.post('/api/boards/:key/proposals/reject-batch', (request, reply) =>
    batch(
      request,
      reply,
      (call, input) => {
        const { proposalIds, reason } = input as { proposalIds: string[]; reason?: string };
        return rejectBatch(call, proposalIds, reason);
      },
      proposalRejectBatchInput,
    ),
  );
}
