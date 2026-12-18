import rateLimit from '@fastify/rate-limit';
import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import { isHealthRoute } from './origin.js';

const MINUTE = 60_000;

export interface Limit {
  max: number;
  /** Window in milliseconds. */
  windowMs: number;
}

/** The limits of design 5.3. In-memory, so they are per process (single instance). */
export const LIMITS = {
  global: { max: 300, windowMs: MINUTE },
  /** Per IP and username. */
  login: { max: 10, windowMs: 15 * MINUTE },
  /** Per IP. */
  setupAdmin: { max: 5, windowMs: 15 * MINUTE },
  /** Per user. */
  ansonMessage: { max: 20, windowMs: MINUTE },
  /** Per user. */
  transcribe: { max: 10, windowMs: MINUTE },
  /** Reset and invite accept, per IP. */
  tokenUse: { max: 10, windowMs: 15 * MINUTE },
  /** Invite preview, per IP, in a bucket of its own so page loads never spend the accept budget. */
  tokenPreview: { max: 60, windowMs: 15 * MINUTE },
  /** Own-password change (it checks the current password), per user. */
  passwordChange: { max: 10, windowMs: 15 * MINUTE },
} as const satisfies Record<string, Limit>;

export type LimitName = Exclude<keyof typeof LIMITS, 'global'>;

export interface RequestIdentity {
  /** An authenticated session's id. Never a raw cookie value, which an attacker can vary. */
  sessionId?: string;
  userId?: string;
}

/** May be async: it can share the per-request session lookup (see `perRequest` in csrf.ts). */
export type IdentifyRequest = (
  request: FastifyRequest,
) => RequestIdentity | Promise<RequestIdentity>;

export interface RateLimitOptions {
  /** Resolves the verified session and user for a request. Default: anonymous. */
  identify?: IdentifyRequest;
  /** Overrides the global limit (tests). */
  global?: Limit;
}

/** Route `config` object that applies a named limit to one route. */
export interface RouteRateLimit {
  ansonLimit: LimitName;
}

/**
 * Spread into a route's options: `{ config: routeLimit('login') }`. The hook below reads it
 * at request time, so it works however and whenever the route was registered.
 */
export function routeLimit(name: LimitName): RouteRateLimit {
  return { ansonLimit: name };
}

/** A 429 error that the app's error handler maps to the design body and `Retry-After`. */
export interface RateLimitedError extends FastifyError {
  retryAfterMs: number;
}

/** The username from a login body, lower-cased; anything else counts as empty. */
function usernameOf(request: FastifyRequest): string {
  const body = request.body;
  if (typeof body !== 'object' || body === null) return '';
  const username = (body as Record<string, unknown>)['username'];
  return typeof username === 'string' ? username.trim().toLowerCase().slice(0, 128) : '';
}

function namedLimitOf(request: FastifyRequest): LimitName | undefined {
  const config = request.routeOptions.config as { ansonLimit?: unknown } | undefined;
  const name = config?.ansonLimit;
  return typeof name === 'string' && name in LIMITS && name !== 'global'
    ? (name as LimitName)
    : undefined;
}

/**
 * In-memory limits (`@fastify/rate-limit`'s local store; single instance): 300/min per IP for
 * every request (an `onRequest` hook, so it counts requests that the CSRF check, the session
 * hook or validation refuse later, and runs before any database read), plus the named per-route
 * limits of design 5.3 (a `preHandler` hook, where the parsed body and the identity are
 * available). Hooks cover every route and the 404 handler whatever order routes were added in.
 * `request.ip` is the socket address unless `trustProxy` lists the sender, so a spoofed
 * `X-Forwarded-For` does not change a key. `GET /api/health` is never limited.
 */
export function registerRateLimit(app: FastifyInstance, options: RateLimitOptions = {}): void {
  const identify: IdentifyRequest = options.identify ?? (() => ({}));
  const ip = (request: FastifyRequest): string => `ip:${request.ip}`;
  const user = async (request: FastifyRequest): Promise<string> => {
    const { userId } = await identify(request);
    return userId === undefined ? ip(request) : `user:${userId}`;
  };
  const keys: Record<LimitName | 'global', (request: FastifyRequest) => string | Promise<string>> =
    {
      global: ip,
      login: (request) => `${ip(request)}|user:${usernameOf(request)}`,
      setupAdmin: ip,
      ansonMessage: user,
      transcribe: user,
      tokenUse: ip,
      // A prefix keeps this bucket apart from `tokenUse`, which is keyed by the same address.
      tokenPreview: (request) => `preview|${ip(request)}`,
      passwordChange: user,
    };
  const limits: Record<LimitName | 'global', Limit> = {
    ...LIMITS,
    global: options.global ?? LIMITS.global,
  };

  // The plugin only supplies the store and `createRateLimit`; our hook decides what applies.
  void app.register(rateLimit, { global: false });

  type Check = ReturnType<FastifyInstance['createRateLimit']>;
  const checks = new Map<LimitName | 'global', Check>();
  const checkFor = (name: LimitName | 'global'): Check => {
    let check = checks.get(name);
    if (check === undefined) {
      check = app.createRateLimit({
        max: limits[name].max,
        timeWindow: limits[name].windowMs,
        keyGenerator: keys[name],
      });
      checks.set(name, check);
    }
    return check;
  };

  const enforce = async (request: FastifyRequest, name: LimitName | 'global'): Promise<void> => {
    const result = await checkFor(name)(request);
    if (!result.isAllowed && result.isExceeded) {
      const error = new Error('Too many requests.') as RateLimitedError;
      error.statusCode = 429;
      error.code = 'FST_ERR_RATE_LIMITED';
      error.retryAfterMs = result.ttl;
      throw error;
    }
  };

  // The IP limit counts every request, so it runs first (right after the Host rule, before CSRF
  // and the session lookup): a flood of requests that are later refused with 401, 403 or 422 is
  // counted too, and costs no database read once the limit is hit.
  app.addHook('onRequest', async (request) => {
    if (isHealthRoute(request)) return;
    await enforce(request, 'global');
  });
  // The named limits key on the parsed body (login) or the identity, so they run in preHandler.
  app.addHook('preHandler', async (request) => {
    if (isHealthRoute(request)) return;
    const name = namedLimitOf(request);
    if (name !== undefined) await enforce(request, name);
  });
}
