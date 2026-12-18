import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { AuthService } from '../auth/hook.js';
import {
  hashPassword,
  PASSWORD_MAX_LENGTH,
  validatePassword,
  verifyDummy,
  verifyPassword,
} from '../auth/password.js';
import {
  changeOwnPassword,
  listOwnSessions,
  revokeOwnSession,
  updateOwnProfile,
} from '../auth/users.js';
import { clearSessionCookies } from '../security/cookies.js';
import { routeLimit } from '../security/rate-limit.js';
import { fieldProblems, noStore } from './auth.js';
import { sendCommandError } from './errors.js';
import { isUuid, paramOf } from './links.js';
import { adminFields } from './setup.js';

const noNul = (v: string): boolean => !v.includes(String.fromCharCode(0));

const passwordBody = z.strictObject({
  currentPassword: z.string().min(1).max(1024).refine(noNul),
  // Length is checked by `validatePassword` (10 to 128); this bound keeps a huge string from being hashed.
  newPassword: z
    .string()
    .max(PASSWORD_MAX_LENGTH * 4)
    .refine(noNul),
});

// Strict: `role` and every other key is refused (422), so nobody changes their own role here.
const profileBody = z
  .strictObject({
    displayName: adminFields.shape.displayName.optional(),
    username: adminFields.shape.username.optional(),
    // An empty string or null clears the address.
    email: adminFields.shape.email.nullable(),
  })
  .partial()
  .refine((v) => Object.values(v).some((x) => x !== undefined), 'no change');

function validationFailed(error: z.ZodError) {
  return commandError('validation_failed', 'The request is not valid.', {
    fields: fieldProblems(error),
  });
}

/**
 * Own-account endpoints (design 5.2, REQ-ACC-10): `POST /api/auth/password`,
 * `PATCH /api/auth/account`, `GET /api/auth/sessions`, `POST /api/auth/sessions/:id/revoke`.
 * All need a session and the CSRF token.
 */
export function registerAccountRoutes(app: FastifyInstance, auth: AuthService): void {
  const { pool, clock } = auth;

  app.post(
    '/api/auth/password',
    { config: routeLimit('passwordChange') },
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
      const body = passwordBody.safeParse(request.body);
      if (!body.success) return sendCommandError(request, reply, validationFailed(body.error));
      const { currentPassword, newPassword } = body.data;
      const valid = validatePassword(newPassword);
      if (!valid.ok) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', valid.error.message, {
            fields: [{ path: 'newPassword', message: 'Use 10 to 128 characters.' }],
          }),
        );
      }

      const { rows } = await pool.query<{ password_hash: string | null }>(
        `SELECT password_hash FROM users WHERE id = $1 AND kind = 'human'`,
        [session.user.id],
      );
      const currentHash = rows[0]?.password_hash ?? null;
      // One Argon2id verification either way, so timing says nothing.
      const matches =
        currentHash === null
          ? await verifyDummy(currentPassword)
          : await verifyPassword(currentHash, currentPassword);
      if (currentHash === null || !matches) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', 'The current password is wrong.', {
            fields: [{ path: 'currentPassword', message: 'Wrong password.' }],
          }),
        );
      }
      const hashed = await hashPassword(newPassword);
      if (!hashed.ok) return sendCommandError(request, reply, hashed.error);

      const changed = await changeOwnPassword(
        pool,
        {
          userId: session.user.id,
          sessionId: session.id,
          currentHash,
          newHash: hashed.value,
        },
        clock,
      );
      if (!changed.ok) return sendCommandError(request, reply, changed.error);
      return { ok: true, otherSessionsRevoked: changed.value.otherSessionsRevoked };
    },
  );

  app.patch('/api/auth/account', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const body = profileBody.safeParse(request.body);
    if (!body.success) return sendCommandError(request, reply, validationFailed(body.error));
    const { displayName, username, email } = body.data;
    const updated = await updateOwnProfile(
      pool,
      session.user.id,
      {
        ...(displayName === undefined ? {} : { displayName }),
        ...(username === undefined ? {} : { username }),
        ...(email === undefined ? {} : { email: email === '' || email === null ? null : email }),
      },
      clock,
    );
    if (!updated.ok) return sendCommandError(request, reply, updated.error);
    return { user: updated.value };
  });

  app.get('/api/auth/sessions', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const sessions = await listOwnSessions(pool, session.user.id, session.id, clock);
    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        createdAt: s.createdAt.toISOString(),
        idleExpiresAt: s.idleExpiresAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        current: s.current,
      })),
    };
  });

  app.post('/api/auth/sessions/:id/revoke', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    const id = paramOf(request, 'id');
    if (!isUuid(id)) {
      return sendCommandError(request, reply, commandError('not_found', 'Session not found.'));
    }
    const revoked = await revokeOwnSession(pool, session.user.id, id, clock);
    if (!revoked.ok) return sendCommandError(request, reply, revoked.error);
    // Revoking the session in use signs this browser out.
    if (id === session.id) void reply.header('set-cookie', clearSessionCookies());
    return { ok: true };
  });
}
