import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import { writeAudit } from '../audit/audit.js';
import type { AuthService } from '../auth/hook.js';
import { hashPassword, needsRehash, verifyDummy, verifyPassword } from '../auth/password.js';
import { createSession, revokeSession, revokeSessionIn } from '../auth/sessions.js';
import type { NewSession, SessionUser } from '../auth/sessions.js';
import { lockUsers } from '../auth/users.js';
import { withTx } from '../db/tx.js';
import { clearSessionCookies, cookieSecure, sessionSetCookies } from '../security/cookies.js';
import { PRE_SESSION_CONFIG } from '../security/csrf.js';
import { routeLimit } from '../security/rate-limit.js';
import { sendCommandError } from './errors.js';

/** The same words for every failed login: unknown user, wrong password, Anson, deactivated. */
const LOGIN_FAILED = 'Wrong username or password.';

// NUL and other control characters cannot be in a username or an email, and PostgreSQL rejects NUL
// in a text parameter, so they are refused here (422) instead of reaching the query (500).
export function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
const loginBody = z.object({
  username: z
    .string()
    .trim()
    .min(1)
    .max(320)
    .refine((v) => !hasControlCharacter(v)),
  // Long enough to reject abuse, short of the policy so a bad guess is a 401, not a 422.
  // A password is used exactly as typed (no Unicode normalisation); NUL is refused.
  password: z
    .string()
    .min(1)
    .max(1024)
    .refine((v) => !v.includes(String.fromCharCode(0))),
});

interface LoginUserRow {
  id: string;
  kind: 'human' | 'anson';
  username: string;
  email: string | null;
  display_name: string;
  role: 'admin' | 'user';
  password_hash: string | null;
  is_active: boolean;
}

export function noStore(reply: FastifyReply): void {
  void reply.header('cache-control', 'no-store');
}

export function fieldProblems(error: z.ZodError): { path: string; message: string }[] {
  // Paths only: a Zod message can quote the rejected value, and this body holds a password.
  return error.issues.map((i) => ({
    path: i.path.map(String).join('.'),
    message: 'Invalid value.',
  }));
}

/** The session user as the API shows it. */
function userBody(user: SessionUser): SessionUser {
  return {
    id: user.id,
    username: user.username,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
  };
}

/**
 * Sets the cookie pair for a session made by `createSession`. Shared by every route that starts a
 * session (login now; setup, invite accept and reset use later). Call it after the commit.
 */
export function startSessionCookies(
  auth: AuthService,
  request: FastifyRequest,
  reply: FastifyReply,
  session: NewSession,
): void {
  const maxAgeSeconds = Math.max(
    1,
    Math.floor((session.expiresAt.getTime() - auth.clock.now().getTime()) / 1000),
  );
  void reply.header(
    'set-cookie',
    sessionSetCookies(session.token, {
      secure: cookieSecure(request, auth.cookieSecureMode),
      maxAgeSeconds,
    }),
  );
}

/**
 * `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/session` (design 5.2, 6).
 * Login is one of the four pre-session endpoints: no CSRF token, a same-origin Origin instead.
 */
export function registerAuthRoutes(app: FastifyInstance, auth: AuthService): void {
  const { pool, clock, failures } = auth;

  const lockedOut = (request: FastifyRequest, reply: FastifyReply, retryAfterMs: number) =>
    sendCommandError(
      request,
      reply,
      commandError('rate_limited', 'Too many failed attempts. Try again later.', { retryAfterMs }),
    );

  app.post(
    '/api/auth/login',
    { config: { ...PRE_SESSION_CONFIG, ...routeLimit('login') } },
    async (request, reply) => {
      noStore(reply);
      const body = loginBody.safeParse(request.body);
      if (!body.success) {
        return sendCommandError(
          request,
          reply,
          commandError('validation_failed', 'The request is not valid.', {
            fields: fieldProblems(body.error),
          }),
        );
      }
      const { username: typed, password } = body.data;

      const rows = (
        await pool.query<LoginUserRow>(
          `SELECT id::text AS id, kind, username, email, display_name, role, password_hash, is_active
             FROM users
            WHERE lower(username) = lower($1) OR lower(email) = lower($1)
            ORDER BY (lower(username) = lower($1)) DESC
            LIMIT 1`,
          [typed],
        )
      ).rows;
      const found = rows[0];
      // The Anson user is a row but never a login: it counts as no user at all.
      const user = found !== undefined && found.kind === 'human' ? found : undefined;

      const kind = user === undefined ? 'name' : 'user';
      const key = user === undefined ? typed.toLowerCase() : user.id;
      // Count the attempt now, before the slow check below, so parallel requests cannot all pass.
      const reservation = failures.reserve(kind, key, clock.now().getTime());
      if (!reservation.allowed) return lockedOut(request, reply, reservation.retryAfterMs);
      const count = reservation.count;

      // One Argon2id verification on every path, so timing does not tell the cases apart.
      const passwordOk =
        user !== undefined && user.is_active && user.password_hash !== null
          ? await verifyPassword(user.password_hash, password)
          : await verifyDummy(password);

      if (user === undefined || !user.is_active || !passwordOk) {
        if (failures.reachesLimit(count)) {
          await withTx(pool, async (tx) => {
            await writeAudit(
              tx,
              'login_locked',
              { actorId: null },
              user === undefined
                ? { failureCount: count }
                : { userId: user.id, failureCount: count },
            );
            return ok(undefined);
          });
        }
        return sendCommandError(request, reply, commandError('unauthenticated', LOGIN_FAILED));
      }

      failures.clear(kind, key);
      // A sign-in replaces the session this browser already holds, if any.
      const previous = await auth.loadSession(request);
      const upgraded =
        user.password_hash !== null && needsRehash(user.password_hash)
          ? await hashPassword(password)
          : undefined;
      const session = await withTx(pool, async (tx) => {
        // Lock rule: the user (and the owner of the session being replaced) before any session row.
        // A password upgrade updates the user row, so then the lock is the exclusive one.
        const locked = await lockUsers(
          tx,
          [user.id, previous?.user.id],
          upgraded?.ok === true ? 'update' : 'share',
        );
        // Deactivated since the password check above: same answer as a wrong password.
        if (locked.get(user.id)?.isActive !== true) {
          return err(commandError('unauthenticated', LOGIN_FAILED));
        }
        if (upgraded?.ok === true) {
          // Guarded by the old hash, so a password changed meanwhile is never overwritten.
          await tx.query(
            'UPDATE users SET password_hash = $2, updated_at = $4 WHERE id = $1 AND password_hash = $3',
            [user.id, upgraded.value, user.password_hash, clock.now()],
          );
        }
        if (previous !== undefined) await revokeSessionIn(tx, previous.id, clock);
        return ok(await createSession(tx, user.id, clock));
      });
      if (!session.ok) return sendCommandError(request, reply, session.error);

      startSessionCookies(auth, request, reply, session.value);
      return {
        user: userBody({
          id: user.id,
          username: user.username,
          email: user.email,
          displayName: user.display_name,
          role: user.role,
        }),
        csrfToken: session.value.csrfToken,
      };
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    await revokeSession(pool, session.id, clock);
    void reply.header('set-cookie', clearSessionCookies());
    return { ok: true };
  });

  app.get('/api/auth/session', async (request, reply) => {
    noStore(reply);
    const session = request.session;
    if (session === null) {
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    // Boards arrive in Phase 2.
    return { user: userBody(session.user), boards: [], csrfToken: session.csrfToken };
  });
}
