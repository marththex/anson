import type { FastifyInstance, FastifyRequest } from 'fastify';
import { systemClock } from '../../shared/clock.js';
import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { sendCommandError } from '../api/errors.js';
import type { CookieSecure } from '../config.js';
import type { Pool } from '../db/pool.js';
import { readSessionCookie } from '../security/cookies.js';
import { PRE_SESSION_CONFIG, PRE_SESSION_ENDPOINTS, perRequest } from '../security/csrf.js';
import type { CsrfOptions } from '../security/csrf.js';
import type { RateLimitOptions } from '../security/rate-limit.js';
import { createLoginFailureTracker } from './login-failures.js';
import type { LoginFailureTracker } from './login-failures.js';
import { findSession } from './sessions.js';
import type { LoadedSession } from './sessions.js';

/**
 * Route `config` for an `/api` route that needs no session (health, setup status, invite
 * preview). Without it every `/api` route requires a live session (fail closed). It does not
 * lift the CSRF rules: an unsafe method must use `PRE_SESSION_CONFIG` instead.
 */
export const PUBLIC_ROUTE_CONFIG = { auth: 'public' } as const;

declare module 'fastify' {
  interface FastifyRequest {
    /** The live session on a route that requires one; null elsewhere. */
    session: LoadedSession | null;
  }
}

export interface AuthDeps {
  pool: Pool;
  clock?: Clock;
  cookieSecure?: CookieSecure;
  failures?: LoginFailureTracker;
}

/** Everything the auth layer shares between the app wiring, the hooks and the routes. */
export interface AuthService {
  pool: Pool;
  clock: Clock;
  cookieSecureMode: CookieSecure;
  failures: LoginFailureTracker;
  /** The one session lookup per request: shared by CSRF, rate-limit keys and the session hook. */
  loadSession: (request: FastifyRequest) => Promise<LoadedSession | undefined>;
  csrfTokenFor: NonNullable<CsrfOptions['csrfTokenFor']>;
  identify: NonNullable<RateLimitOptions['identify']>;
}

export function createAuth(deps: AuthDeps): AuthService {
  const clock = deps.clock ?? systemClock;
  const loadSession = perRequest(async (request: FastifyRequest) => {
    const token = readSessionCookie(request.headers.cookie);
    return token === undefined ? undefined : findSession(deps.pool, token, clock);
  });
  return {
    pool: deps.pool,
    clock,
    cookieSecureMode: deps.cookieSecure ?? 'auto',
    failures: deps.failures ?? createLoginFailureTracker(),
    loadSession,
    csrfTokenFor: async (request) => (await loadSession(request))?.csrfToken,
    identify: async (request) => {
      const session = await loadSession(request);
      return session === undefined ? {} : { sessionId: session.id, userId: session.user.id };
    },
  };
}

function requiresSession(request: FastifyRequest): boolean {
  const url = request.routeOptions.url;
  // Unmatched requests reach the 404 handler, which needs no session.
  if (url === undefined || !(url === '/api' || url.startsWith('/api/'))) return false;
  const config = request.routeOptions.config as { auth?: unknown; csrf?: unknown } | undefined;
  if (config?.auth === PUBLIC_ROUTE_CONFIG.auth) return false;
  if (config?.csrf === PRE_SESSION_CONFIG.csrf) {
    return !PRE_SESSION_ENDPOINTS.some((e) => e.method === request.method && e.url === url);
  }
  return true;
}

/**
 * The session hook. Every matched `/api` route needs a live session unless it carries
 * `PUBLIC_ROUTE_CONFIG` or is one of the four pre-session endpoints (`PRE_SESSION_CONFIG`);
 * a missing, expired, revoked or deactivated-user session gets 401. Register it after the CSRF
 * hook, so a session request with a bad token is answered 403 before anything else.
 */
export function registerSessionHook(app: FastifyInstance, auth: AuthService): void {
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (request, reply) => {
    if (!requiresSession(request)) return;
    const session = await auth.loadSession(request);
    if (session === undefined) {
      void reply.header('cache-control', 'no-store');
      return sendCommandError(
        request,
        reply,
        commandError('unauthenticated', 'Sign in to continue.'),
      );
    }
    request.session = session;
  });
}
