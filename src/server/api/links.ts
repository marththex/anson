import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import type { OriginPolicy } from '../security/origin.js';
import { sendCommandError } from './errors.js';

/** What the invite and reset routes need to build a link. */
export interface LinkOptions {
  policy: OriginPolicy;
  /** `ANSON_PUBLIC_URL`: the fallback origin. */
  publicUrl: string;
}

/**
 * The origin a link is built on: the request's `Origin` (else its `Referer`'s origin) when it
 * passes the origin rules (REQ-ACC-04#3), otherwise the public URL. A request that sends neither
 * header (a script, not a browser) gets the public URL.
 */
export function linkOrigin(request: FastifyRequest, options: LinkOptions): string {
  const info = { protocol: request.protocol, host: request.host };
  const candidates: string[] = [];
  const origin = request.headers.origin;
  if (typeof origin === 'string') candidates.push(origin);
  const referer = request.headers.referer;
  if (typeof referer === 'string') {
    try {
      candidates.push(new URL(referer).origin);
    } catch {
      // not a URL: no candidate
    }
  }
  for (const candidate of candidates) {
    if (options.policy.isOriginAllowed(candidate, info)) return new URL(candidate).origin;
  }
  try {
    return new URL(options.publicUrl).origin;
  } catch {
    return options.publicUrl.replace(/\/+$/, '');
  }
}

/** The signed-in admin's id, or a 403 reply (already sent) and undefined. */
export function requireAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  message: string,
): string | undefined {
  const session = request.session;
  if (session === null || session.user.role !== 'admin') {
    void sendCommandError(request, reply, commandError('forbidden', message));
    return undefined;
  }
  return session.user.id;
}

const uuid = z.uuid();

/** True for a canonical UUID text, so a malformed id never reaches a query (it would be a 500). */
export function isUuid(value: unknown): value is string {
  return uuid.safeParse(value).success;
}

/** The path parameter `:name` as a string, or empty. */
export function paramOf(request: FastifyRequest, name: string): string {
  const params = request.params as Record<string, unknown> | undefined;
  const value = params?.[name];
  return typeof value === 'string' ? value : '';
}
