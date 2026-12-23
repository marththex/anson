import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import { PUBLIC_ROUTE_CONFIG } from '../auth/hook.js';
import type { AuthService } from '../auth/hook.js';
import {
  acceptInvite,
  createInvite,
  findOpenInvite,
  INVITE_DEFAULT_DAYS,
  INVITE_MAX_DAYS,
  joinBoardWithInvite,
  listOpenInstanceInvites,
  revokeInvite,
} from '../auth/invites.js';
import { LINK_GONE_MESSAGE } from '../auth/link-token.js';
import { hashPassword } from '../auth/password.js';
import { poolQueryable } from '../commands/context.js';
import { withTx } from '../db/tx.js';
import { PRE_SESSION_CONFIG } from '../security/csrf.js';
import { routeLimit } from '../security/rate-limit.js';
import { fieldProblems, noStore, startSessionCookies } from './auth.js';
import { sendCommandError } from './errors.js';
import { isUuid, linkOrigin, paramOf, requireAdmin } from './links.js';
import type { LinkOptions } from './links.js';
import { adminFields } from './setup.js';

// Strict on purpose: `boardId` and `boardRole` are refused here; board invites are created by an
// Owner at POST /api/boards/:key/invites (api/board-invites.ts).
const createBody = z.strictObject({
  role: z.enum(['admin', 'user']).optional(),
  expiresInDays: z.int().min(1).max(INVITE_MAX_DAYS).optional(),
});

/**
 * Invite links (design 5.2, 6; REQ-ACC-05): the admin create and revoke endpoints, and the public
 * preview and accept endpoints (accept is one of the four pre-session endpoints).
 */
export function registerInviteRoutes(
  app: FastifyInstance,
  auth: AuthService,
  links: LinkOptions,
): void {
  const { pool, clock } = auth;
  const gone = commandError('gone', LINK_GONE_MESSAGE);

  app.post('/api/admin/invites', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can create an invite.');
    if (actorId === undefined) return reply;
    const body = createBody.safeParse(request.body ?? {});
    if (!body.success) {
      return sendCommandError(
        request,
        reply,
        commandError('validation_failed', 'The request is not valid.', {
          fields: fieldProblems(body.error),
        }),
      );
    }
    const invite = await withTx(pool, async (tx) =>
      createInvite(
        tx,
        {
          createdBy: actorId,
          role: body.data.role ?? 'user',
          days: body.data.expiresInDays ?? INVITE_DEFAULT_DAYS,
        },
        clock,
      ),
    );
    if (!invite.ok) return sendCommandError(request, reply, invite.error);
    const { id, token, role, expiresAt } = invite.value;
    // The only response that ever holds the token.
    return reply.status(201).send({
      invite: { id, role, expiresAt: expiresAt.toISOString() },
      link: `${linkOrigin(request, links)}/invite/${token}`,
    });
  });

  // The open instance invites, so an Admin can revoke a link after a reload. Never the token.
  app.get('/api/admin/invites', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can list invites.');
    if (actorId === undefined) return reply;
    const invites = await listOpenInstanceInvites(poolQueryable(pool), clock.now());
    return {
      items: invites.map(({ id, role, createdBy, createdAt, expiresAt }) => ({
        id,
        role,
        createdBy,
        createdAt: createdAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      })),
      nextCursor: null,
    };
  });

  app.post('/api/admin/invites/:id/revoke', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can revoke an invite.');
    if (actorId === undefined) return reply;
    const id = paramOf(request, 'id');
    if (!isUuid(id)) {
      return sendCommandError(request, reply, commandError('not_found', 'Invite not found.'));
    }
    const revoked = await revokeInvite(pool, id, actorId, clock);
    if (!revoked.ok) return sendCommandError(request, reply, revoked.error);
    return { ok: true };
  });

  app.get(
    '/api/invites/:token',
    { config: { ...PUBLIC_ROUTE_CONFIG, ...routeLimit('tokenPreview') } },
    async (request, reply) => {
      noStore(reply);
      const invite = await findOpenInvite(pool, paramOf(request, 'token'), clock);
      if (invite === undefined) return sendCommandError(request, reply, gone);
      return {
        invite: {
          role: invite.role,
          expiresAt: invite.expiresAt.toISOString(),
          board: invite.board,
        },
      };
    },
  );

  // A signed-in user uses a board invite with the account they already have (session and CSRF
  // token as for any protected route). The accept route below is for creating a new account.
  app.post(
    '/api/invites/:token/join',
    { config: routeLimit('tokenUse') },
    async (request, reply) => {
      noStore(reply);
      const session = request.session;
      if (session === null) {
        return sendCommandError(
          request,
          reply,
          commandError('unauthenticated', 'Sign in to continue.'),
        );
      }
      const joined = await joinBoardWithInvite(
        pool,
        paramOf(request, 'token'),
        session.user.id,
        clock,
      );
      if (!joined.ok) return sendCommandError(request, reply, joined.error);
      return { board: { key: joined.value.key, name: joined.value.name }, role: joined.value.role };
    },
  );

  app.post(
    '/api/invites/:token/accept',
    { config: { ...PRE_SESSION_CONFIG, ...routeLimit('tokenUse') } },
    async (request, reply) => {
      noStore(reply);
      const token = paramOf(request, 'token');
      // A dead token answers 410 before the body is looked at, so no body can tell the cases apart.
      if ((await findOpenInvite(pool, token, clock)) === undefined) {
        return sendCommandError(request, reply, gone);
      }
      const body = adminFields.safeParse(request.body);
      if (!body.success) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', 'The request is not valid.', {
            fields: fieldProblems(body.error),
          }),
        );
      }
      const { displayName, username, password } = body.data;
      const email =
        body.data.email === undefined || body.data.email === '' ? null : body.data.email;
      // Hashed before the transaction: Argon2 is slow and the row lock must be short.
      const hashed = await hashPassword(password);
      if (!hashed.ok) return sendCommandError(request, reply, hashed.error);

      const previous = await auth.loadSession(request);
      const accepted = await acceptInvite(
        pool,
        token,
        { username, email, displayName, passwordHash: hashed.value },
        clock,
        previous === undefined ? undefined : { id: previous.id, userId: previous.user.id },
      );
      if (!accepted.ok) return sendCommandError(request, reply, accepted.error);
      startSessionCookies(auth, request, reply, accepted.value.session);
      return reply.status(201).send({
        user: accepted.value.user,
        csrfToken: accepted.value.session.csrfToken,
      });
    },
  );
}
