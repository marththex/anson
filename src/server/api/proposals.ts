import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  proposalAcceptBatchInput,
  proposalRejectBatchInput,
} from '../../shared/commands/proposals.js';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { poolQueryable } from '../commands/context.js';
import { decodeCursor, encodeCursor, filterHash } from '../domain/cursor.js';
import { canReadMemory } from '../domain/memory.js';
import {
  acceptBatch,
  listProposalsPage,
  rejectBatch,
  withSnapshot,
} from '../commands/proposal-service.js';
import type { BatchCall, BatchResult, ProposalCursor } from '../commands/proposal-service.js';
import type { Result } from '../../shared/result.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { paramOf } from './links.js';
import { boardFor, cursorParam, limitParam, parseQuery } from './read-support.js';

const listQuery = z.strictObject({
  status: z.enum(['pending', 'accepted', 'rejected', 'superseded', 'expired']).optional(),
  limit: limitParam(200, 100),
  cursor: cursorParam,
});

/** `created_at::text` as Postgres writes it: `YYYY-MM-DD HH:MM:SS(.ffffff)?±HH(:MM)?`, and a real date. */
const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?([+-]\d{2})(:\d{2})?$/;
const cursorShape = z.strictObject({
  at: z.string().refine((text) => {
    const m = TIMESTAMP.exec(text);
    if (m === null) return false;
    const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    const date = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
    return (
      date.getUTCFullYear() === y &&
      date.getUTCMonth() === mo - 1 &&
      date.getUTCDate() === d &&
      h < 24 &&
      mi < 60 &&
      se < 60 &&
      Number(m[8]?.slice(1)) < 24 &&
      (m[9] === undefined || Number(m[9].slice(1)) < 60)
    );
  }),
  id: z.uuid(),
});

const envelope = z.strictObject({ input: z.unknown() });

/**
 * The proposal routes (design 5.2, 8.3):
 *
 * - `GET /api/boards/:key/proposals?status=&limit=&cursor=`: any member; oldest first, at most
 *   200 a page (100 by default), `{items, nextCursor}`; a pending proposal whose item moved on
 *   carries `conflict`, one whose item was archived `stale`, and an `item.archive` with
 *   `archiveChildren` its current `childCount`. The cursor is a keyset position
 *   (`created_at`, `id`) bound to the board and the status filter.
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
    const scope = {
      kind: 'proposals',
      boardId: board.id,
      filter: filterHash({ status: q.status }),
    } as const;
    let after: ProposalCursor | undefined;
    if (q.cursor !== undefined) {
      const decoded = decodeCursor(q.cursor, scope, cursorShape);
      if (!decoded.ok) return sendCommandError(request, reply, decoded.error);
      after = decoded.value;
    }
    const page = await withSnapshot(auth.pool, (snapshot) =>
      listProposalsPage(snapshot, board.id, {
        limit: q.limit,
        ...(after === undefined ? {} : { after }),
        // A Viewer may not read Anson's memory, so a memory proposal's text is left out for them.
        hideMemoryText: !canReadMemory(board.role),
        ...(q.status === undefined ? {} : { status: q.status }),
      }),
    );
    return reply.send({
      items: page.items,
      nextCursor:
        page.next === null ? null : encodeCursor(scope, { at: page.next.at, id: page.next.id }),
    });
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
