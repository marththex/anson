import type { FastifyInstance, FastifyRequest } from 'fastify';
import { commandError } from '../../shared/errors.js';
import { errorBody } from '../api/errors.js';

export const LOOPBACK_HOSTS: readonly string[] = ['localhost', '127.0.0.1', '[::1]'];

export interface OriginPolicyConfig {
  /** `ANSON_PUBLIC_URL`. */
  publicUrl: string;
  /** `ANSON_ALLOWED_HOSTS`: extra hostnames (no port). */
  allowedHosts?: readonly string[];
}

/** What the rules need to know about one request. */
export interface RequestOriginInfo {
  /** `http` or `https` (from `request.protocol`, so proxy headers count only when trusted). */
  protocol: string;
  /** The Host header value (`request.host`), with its port if any. */
  host: string | undefined;
}

export interface OriginPolicy {
  /** Host allow-list: public URL host, allowed hosts and loopback. Ports are not compared. */
  isHostAllowed(host: string | undefined): boolean;
  /** The Origin rule: own origin, the public origin, or a loopback alias on the same port. */
  isOriginAllowed(origin: string | undefined, request: RequestOriginInfo): boolean;
  /** Same-origin proof for a request: the `Origin`, else the `Referer`, must pass. */
  hasAllowedOrigin(request: FastifyRequest): boolean;
}

/** A Host header value as a URL, or undefined when it holds anything but host and port. */
function parseHost(host: string | undefined, protocol = 'http'): URL | undefined {
  if (host === undefined || host === '' || /[\s/\\@?#]/.test(host)) return undefined;
  try {
    const url = new URL(`${protocol}://${host}`);
    return url.host === '' ? undefined : url;
  } catch {
    return undefined;
  }
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

export function createOriginPolicy(config: OriginPolicyConfig): OriginPolicy {
  const publicUrl = parseUrl(config.publicUrl);
  const allowedNames = new Set<string>(LOOPBACK_HOSTS);
  if (publicUrl !== undefined) allowedNames.add(publicUrl.hostname.toLowerCase());
  for (const host of config.allowedHosts ?? []) allowedNames.add(host.toLowerCase());
  const publicOrigin = publicUrl?.origin;

  const isHostAllowed = (host: string | undefined): boolean => {
    const parsed = parseHost(host);
    return parsed !== undefined && allowedNames.has(parsed.hostname.toLowerCase());
  };

  const isOriginAllowed = (origin: string | undefined, request: RequestOriginInfo): boolean => {
    if (origin === undefined) return false;
    const given = parseUrl(origin);
    if (given === undefined || (given.protocol !== 'http:' && given.protocol !== 'https:')) {
      return false;
    }
    // A real Origin is only scheme, host and port: reject paths, credentials and queries.
    if (/[?#]/.test(origin) || given.username || given.password) return false;
    if (given.pathname !== '/' || origin.endsWith('/')) return false;
    if (publicOrigin !== undefined && given.origin === publicOrigin) return true;
    const own = parseHost(request.host, request.protocol);
    if (own === undefined) return false;
    if (given.origin === own.origin) return true;
    return (
      LOOPBACK_HOSTS.includes(given.hostname) &&
      LOOPBACK_HOSTS.includes(own.hostname) &&
      given.protocol === own.protocol &&
      given.port === own.port
    );
  };

  const hasAllowedOrigin = (request: FastifyRequest): boolean => {
    const info: RequestOriginInfo = { protocol: request.protocol, host: request.host };
    const origin = request.headers.origin;
    if (typeof origin === 'string') return isOriginAllowed(origin, info);
    const referer = request.headers.referer;
    if (typeof referer === 'string') {
      const parsed = parseUrl(referer);
      return parsed !== undefined && isOriginAllowed(parsed.origin, info);
    }
    return false;
  };

  return { isHostAllowed, isOriginAllowed, hasAllowedOrigin };
}

/**
 * `GET`/`HEAD` of the health route. Decided by the routed pattern, never by the raw URL, so
 * an encoded or odd spelling cannot match (it fails closed, and the exemption is exact).
 */
export function isHealthRoute(request: FastifyRequest): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  return request.routeOptions.url === '/api/health';
}

/**
 * Rejects requests whose Host is not on the allow-list with 403 (DNS-rebinding hardening).
 * `GET /api/health` works by any host so probes by IP or pod name keep working.
 */
export function registerHostRule(app: FastifyInstance, policy: OriginPolicy): void {
  app.addHook('onRequest', (request, reply, done) => {
    if (policy.isHostAllowed(request.host) || isHealthRoute(request)) {
      done();
      return;
    }
    void reply
      .status(403)
      .send(errorBody(commandError('forbidden', 'This host is not allowed.'), request.id));
  });
}
