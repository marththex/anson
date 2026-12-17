import helmet from '@fastify/helmet';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

/** The Content-Security-Policy of design 5.3 (voice additions arrive with Phase 7). */
export const CSP_DIRECTIVES: Readonly<Record<string, string[]>> = {
  'default-src': ["'self'"],
  'script-src': ["'self'"],
  'style-src': ["'self'"],
  // Inline style attributes set by the drag library.
  'style-src-attr': ["'unsafe-inline'"],
  // data: and blob: images are needed for PNG export.
  'img-src': ["'self'", 'data:', 'blob:'],
  'font-src': ["'self'"],
  'connect-src': ["'self'"],
  'worker-src': ["'self'"],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
  'frame-ancestors': ["'none'"],
  'form-action': ["'self'"],
};

export const CSP_HEADER = Object.entries(CSP_DIRECTIVES)
  .map(([name, values]) => `${name} ${values.join(' ')}`)
  .join('; ');

export const HSTS_VALUE = 'max-age=15552000; includeSubDomains';

/**
 * Registers @fastify/helmet (`global: false`, which only supplies `reply.helmet()`) with the
 * design CSP, `X-Content-Type-Options`, `Referrer-Policy: same-origin` and
 * `X-Frame-Options: DENY`. A first `onRequest` hook applies them, so they are already set when
 * a later hook (Host rule, CSRF) rejects the request. Register this before those hooks.
 * HSTS is added only on https (`request.protocol`, which honours a trusted proxy only):
 * plain-HTTP loopback and LAN use must never be pinned to HTTPS. CORS is not enabled.
 */
export function registerSecurityHeaders(app: FastifyInstance): void {
  void app.register(helmet, {
    global: false,
    contentSecurityPolicy: { useDefaults: false, directives: { ...CSP_DIRECTIVES } },
    referrerPolicy: { policy: 'same-origin' },
    frameguard: { action: 'deny' },
    strictTransportSecurity: false,
    // Cross-origin isolation headers would block nothing we serve and can break PDF/print flows.
    crossOriginEmbedderPolicy: false,
  });
  app.addHook('onRequest', (request, reply, done) => {
    applySecurityHeaders(request, reply);
    done();
  });
}

/** Sets the security headers on one reply, through helmet. */
export function applySecurityHeaders(request: FastifyRequest, reply: FastifyReply): void {
  void reply.helmet();
  if (request.protocol === 'https') void reply.header('strict-transport-security', HSTS_VALUE);
}

/**
 * The REQ-SEC-02 headers set directly, for answers produced before any plugin or hook runs
 * (a bad URL handled by `frameworkErrors`, where `reply.helmet` does not exist).
 */
export function applyBaseSecurityHeaders(request: FastifyRequest, reply: FastifyReply): void {
  void reply.header('content-security-policy', CSP_HEADER);
  void reply.header('x-content-type-options', 'nosniff');
  void reply.header('referrer-policy', 'same-origin');
  void reply.header('x-frame-options', 'DENY');
  if (request.protocol === 'https') void reply.header('strict-transport-security', HSTS_VALUE);
}
