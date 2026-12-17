import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { commandError } from '../../shared/errors.js';
import { errorBody } from '../api/errors.js';
import type { OriginPolicy } from './origin.js';

export const CSRF_HEADER = 'x-csrf-token';

export interface PreSessionEndpoint {
  method: string;
  /** The route pattern as registered with Fastify. */
  url: string;
}

/**
 * The four endpoints used before a session exists. They carry no CSRF token, so they need a
 * same-origin `Origin` (or `Referer`) instead (design 5.3, REQ-ACC-04#2).
 */
export const PRE_SESSION_ENDPOINTS: readonly PreSessionEndpoint[] = [
  { method: 'POST', url: '/api/setup/admin' },
  { method: 'POST', url: '/api/auth/login' },
  { method: 'POST', url: '/api/invites/:token/accept' },
  { method: 'POST', url: '/api/auth/reset/:token' },
];

/** Methods that never change state. Everything else is checked, so an unknown verb fails closed. */
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Route `config` for the four pre-session endpoints: `{ config: PRE_SESSION_CONFIG }`. This is
 * the only way to be exempt from the token, and it still demands a same-origin Origin or
 * Referer. It is honoured only when the routed method and pattern are in
 * `PRE_SESSION_ENDPOINTS`; any other route carrying it is treated as an ordinary protected one.
 */
export const PRE_SESSION_CONFIG = { csrf: 'pre-session' } as const;

export interface CsrfOptions {
  /**
   * The session's CSRF token, or undefined when the request has no session.
   *
   * Contract for the auth task (P1-18): its session hook is registered after `buildApp` returns,
   * so it runs after this hook and cannot hand this hook a result through `request`. Write one
   * lookup `loadSession(request)`, wrap it in `perRequest`, and use that same function for
   * `csrfTokenFor` (here), the rate-limit `identify` option, and the session hook itself. The
   * database is then read once per request whichever of them runs first.
   */
  csrfTokenFor?: (request: FastifyRequest) => string | undefined | Promise<string | undefined>;
  policy: OriginPolicy;
}

/** Memoizes an async per-request lookup, so several hooks share one database read. */
export function perRequest<T>(
  load: (request: FastifyRequest) => Promise<T>,
): (request: FastifyRequest) => Promise<T> {
  const cache = new WeakMap<FastifyRequest, Promise<T>>();
  return (request) => {
    let result = cache.get(request);
    if (result === undefined) {
      result = load(request);
      cache.set(request, result);
    }
    return result;
  };
}

/** Constant-time string compare (hashing first hides the length too). */
export function tokensMatch(expected: string, given: string): boolean {
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(given).digest();
  return timingSafeEqual(a, b);
}

function isPreSession(request: FastifyRequest): boolean {
  const config = request.routeOptions.config as { csrf?: unknown } | undefined;
  if (config?.csrf !== PRE_SESSION_CONFIG.csrf) return false;
  const route = request.routeOptions.url;
  return PRE_SESSION_ENDPOINTS.some((e) => e.method === request.method && e.url === route);
}

/**
 * CSRF hook. Every unsafe method on every request is checked, whatever the path: the URL
 * string is never used to decide (encoded or odd spellings reach the same route), and an
 * unmatched route is checked like any other. With a session the request needs `X-CSRF-Token`
 * equal to the session's token (else 403 `csrf_failed`). A route that opts in with
 * `PRE_SESSION_CONFIG` needs a same-origin `Origin` or `Referer` instead. GET and HEAD (and so
 * SSE) are exempt. Register it after the security-headers hook.
 */
export function registerCsrf(app: FastifyInstance, options: CsrfOptions): void {
  app.addHook('onRequest', async (request, reply) => {
    if (SAFE_METHODS.has(request.method)) return;
    if (isPreSession(request)) {
      if (!options.policy.hasAllowedOrigin(request)) {
        return reply
          .status(403)
          .send(
            errorBody(
              commandError('csrf_failed', 'A same-origin Origin or Referer is required.'),
              request.id,
            ),
          );
      }
      return;
    }
    const expected = await options.csrfTokenFor?.(request);
    // No session: the auth layer answers 401, and there is nothing to forge against.
    if (expected === undefined) return;
    const given = request.headers[CSRF_HEADER];
    if (typeof given !== 'string' || !tokensMatch(expected, given)) {
      return reply
        .status(403)
        .send(
          errorBody(commandError('csrf_failed', 'The CSRF token is missing or wrong.'), request.id),
        );
    }
  });
}
