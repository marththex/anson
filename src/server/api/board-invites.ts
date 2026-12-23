import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { BoardRole } from '../../shared/commands/common.js';
import { commandError } from '../../shared/errors.js';
import {
  createBoardInvite,
  listOpenBoardInvites,
  revokeBoardInvite,
} from '../auth/board-invites.js';
import type { AuthService } from '../auth/hook.js';
import { INVITE_DEFAULT_DAYS, INVITE_MAX_DAYS } from '../auth/invites.js';
import { poolQueryable } from '../commands/context.js';
import { roleAtLeast } from '../commands/permissions.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { isUuid, linkOrigin, paramOf } from './links.js';
import type { LinkOptions } from './links.js';
import { boardFor } from './read-support.js';

const createBody = z.strictObject({
  role: BoardRole,
  expiresInDays: z.int().min(1).max(INVITE_MAX_DAYS).optional(),
});

/** The signed-in user's id, or a 401 reply (already sent) and undefined. */
function sessionUserId(request: FastifyRequest, reply: FastifyReply): string | undefined {
  const session = request.session;
  if (session === null) {
    void sendCommandError(request, reply, commandError('unauthenticated', 'Sign in to continue.'));
    return undefined;
  }
  return session.user.id;
}

/**
 * Board invites (design 5.2, REQ-ACC-05): an Owner (or an Admin) creates a link that adds the
 * person to the board with a board role, and the creating Owner or an Admin revokes it. Both
 * need a session and the CSRF token. A non-member gets 404, a member who is not an Owner 403.
 */
export function registerBoardInviteRoutes(
  app: FastifyInstance,
  auth: AuthService,
  links: LinkOptions,
): void {
  const { pool, clock } = auth;
  const db = poolQueryable(pool);

  // The open invites, so an Owner can revoke a link after a reload. Owner or Admin only: a
  // member who is not an Owner gets 403 (they can see the board, so 403 gives nothing away), a
  // non-member the same 404 as for an unknown board (boardFor). Never the token or its hash.
  app.get('/api/boards/:key/invites', async (request, reply) => {
    const board = await boardFor(request, reply, db);
    if (board === undefined) return reply;
    if (!roleAtLeast(board.role, 'owner')) {
      return sendCommandError(
        request,
        reply,
        commandError('forbidden', 'Only an Owner can see the invites of a board.'),
      );
    }
    const invites = await listOpenBoardInvites(db, board.id, clock.now());
    return {
      items: invites.map(({ id, boardRole, createdBy, createdAt, expiresAt }) => ({
        id,
        boardRole,
        createdBy,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      })),
      nextCursor: null,
    };
  });

  app.post('/api/boards/:key/invites', async (request, reply) => {
    noStore(reply);
    const actorId = sessionUserId(request, reply);
    if (actorId === undefined) return reply;
    const body = createBody.safeParse(request.body);
    if (!body.success) {
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(body.error),
        }),
      );
    }
    const invite = await createBoardInvite(
      pool,
      {
        boardKey: paramOf(request, 'key'),
        actorId,
        boardRole: body.data.role,
        days: body.data.expiresInDays ?? INVITE_DEFAULT_DAYS,
      },
      clock,
    );
    if (!invite.ok) return sendCommandError(request, reply, invite.error);
    const { id, token, boardRole, expiresAt } = invite.value;
    // The only response that ever holds the token.
    return reply.status(201).send({
      invite: { id, boardRole, expiresAt: expiresAt.toISOString() },
      link: `${linkOrigin(request, links)}/invite/${token}`,
    });
  });

  app.post('/api/boards/:key/invites/:id/revoke', async (request, reply) => {
    noStore(reply);
    const actorId = sessionUserId(request, reply);
    if (actorId === undefined) return reply;
    const inviteId = paramOf(request, 'id');
    if (!isUuid(inviteId)) {
      return sendCommandError(request, reply, commandError('not_found', 'Invite not found.'));
    }
    const revoked = await revokeBoardInvite(
      pool,
      { boardKey: paramOf(request, 'key'), inviteId, actorId },
      clock,
    );
    if (!revoked.ok) return sendCommandError(request, reply, revoked.error);
    return { ok: true };
  });
}
