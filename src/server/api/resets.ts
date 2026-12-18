import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import { LINK_GONE_MESSAGE } from '../auth/link-token.js';
import { hashPassword, PASSWORD_MAX_LENGTH } from '../auth/password.js';
import { createReset, isResetOpen, useReset } from '../auth/resets.js';
import { PRE_SESSION_CONFIG } from '../security/csrf.js';
import { routeLimit } from '../security/rate-limit.js';
import { fieldProblems, noStore, startSessionCookies } from './auth.js';
import { sendCommandError } from './errors.js';
import { isUuid, linkOrigin, paramOf, requireAdmin } from './links.js';
import type { LinkOptions } from './links.js';

const resetBody = z.strictObject({
  // Length is checked by `hashPassword` (10 to 128); this bound keeps a huge string from being hashed.
  password: z
    .string()
    .max(PASSWORD_MAX_LENGTH * 4)
    .refine((v) => !v.includes(String.fromCharCode(0))),
});

/**
 * Password-reset links (design 5.2, 6; REQ-ACC-06): the admin endpoint that makes a 24 h link,
 * and the pre-session endpoint that uses it.
 */
export function registerResetRoutes(
  app: FastifyInstance,
  auth: AuthService,
  links: LinkOptions,
): void {
  const { pool, clock, failures } = auth;
  const gone = commandError('gone', LINK_GONE_MESSAGE);

  app.post('/api/admin/users/:id/reset-link', async (request, reply) => {
    noStore(reply);
    const actorId = requireAdmin(request, reply, 'Only an admin can create a reset link.');
    if (actorId === undefined) return reply;
    const userId = paramOf(request, 'id');
    if (!isUuid(userId)) {
      return sendCommandError(request, reply, commandError('not_found', 'User not found.'));
    }
    const reset = await createReset(pool, userId, actorId, clock);
    if (!reset.ok) return sendCommandError(request, reply, reset.error);
    // The only response that ever holds the token.
    return reply.status(201).send({
      link: `${linkOrigin(request, links)}/reset/${reset.value.token}`,
      expiresAt: reset.value.expiresAt.toISOString(),
    });
  });

  app.post(
    '/api/auth/reset/:token',
    { config: { ...PRE_SESSION_CONFIG, ...routeLimit('tokenUse') } },
    async (request, reply) => {
      noStore(reply);
      const token = paramOf(request, 'token');
      // A dead token answers 410 before the body is looked at, so no body can tell the cases apart.
      if (!(await isResetOpen(pool, token, clock))) {
        return sendCommandError(request, reply, gone);
      }
      const body = resetBody.safeParse(request.body);
      if (!body.success) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', 'The request is not valid.', {
            fields: fieldProblems(body.error),
          }),
        );
      }
      const hashed = await hashPassword(body.data.password);
      if (!hashed.ok) return sendCommandError(request, reply, hashed.error);

      const previous = await auth.loadSession(request);
      const used = await useReset(
        pool,
        token,
        hashed.value,
        clock,
        previous === undefined ? undefined : { id: previous.id, userId: previous.user.id },
      );
      if (!used.ok) return sendCommandError(request, reply, used.error);
      // The reset is also the way back in after a lockout.
      failures.clear('user', used.value.user.id);
      startSessionCookies(auth, request, reply, used.value.session);
      return {
        user: used.value.user,
        csrfToken: used.value.session.csrfToken,
      };
    },
  );
}
