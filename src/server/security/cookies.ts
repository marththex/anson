import type { FastifyRequest } from 'fastify';
import type { CookieSecure } from '../config.js';
import { LOOPBACK_HOSTS } from './origin.js';

export const SESSION_COOKIE = 'anson_sid';
export const SECURE_SESSION_COOKIE = '__Host-anson_sid';

/** The slice of a Fastify request the cookie rules read. */
export type CookieRequest = Pick<FastifyRequest, 'protocol' | 'host'>;

/**
 * Whether the session cookie gets `Secure`. With `auto`: yes unless the request protocol is
 * `http` and the Host hostname is loopback. The peer address is not used (behind Docker's
 * port mapping it is the bridge gateway). `request.protocol` reads `X-Forwarded-Proto` only
 * from a trusted proxy.
 */
export function cookieSecure(request: CookieRequest, mode: CookieSecure = 'auto'): boolean {
  if (mode === 'always') return true;
  if (mode === 'never') return false;
  if (request.protocol !== 'http') return true;
  return !LOOPBACK_HOSTS.includes(hostnameOf(request.host));
}

function hostnameOf(host: string | undefined): string {
  if (host === undefined) return '';
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function sessionCookieName(secure: boolean): string {
  return secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
}

/** Reads the session token from a Cookie header; the `__Host-` name wins over the plain one. */
export function readSessionCookie(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined || cookieHeader === '') return undefined;
  const cookies = parseCookieHeader(cookieHeader);
  const value = cookies.get(SECURE_SESSION_COOKIE) || cookies.get(SESSION_COOKIE);
  return value === undefined || value === '' ? undefined : value;
}

export interface SessionCookieOptions {
  secure: boolean;
  /** Lifetime in seconds. */
  maxAgeSeconds: number;
}

/** Name to value pairs of a Cookie header; the first occurrence of a name wins. */
function parseCookieHeader(header: string): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name === '' || cookies.has(name)) continue;
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      value = value.slice(1, -1);
    try {
      cookies.set(name, decodeURIComponent(value));
    } catch {
      cookies.set(name, value);
    }
  }
  return cookies;
}

const TOKEN_CHARS = /^[A-Za-z0-9._~+/=-]*$/;

/** One Set-Cookie value with the fixed session attributes (HttpOnly, SameSite=Lax, Path=/). */
function setCookie(name: string, value: string, secure: boolean, maxAge: number): string {
  // Session tokens are base64url; anything else is a bug, not input to escape.
  if (!TOKEN_CHARS.test(value)) throw new Error('Cookie value has unsafe characters');
  const parts = [`${name}=${value}`, `Max-Age=${maxAge}`, 'Path=/'];
  if (maxAge === 0) parts.push(`Expires=${new Date(0).toUTCString()}`);
  parts.push('HttpOnly');
  if (secure) parts.push('Secure');
  parts.push('SameSite=Lax');
  return parts.join('; ');
}

/**
 * `Set-Cookie` values for a new session: the cookie under the right name, and an expiring
 * one under the other name so a stale cookie cannot shadow or confuse it. No `Domain`
 * attribute is ever set, as the `__Host-` prefix requires.
 */
export function sessionSetCookies(token: string, options: SessionCookieOptions): string[] {
  const live = setCookie(
    sessionCookieName(options.secure),
    token,
    options.secure,
    Math.floor(options.maxAgeSeconds),
  );
  return [live, expiredCookie(!options.secure)];
}

/** `Set-Cookie` values that clear the session cookie under both names. */
export function clearSessionCookies(): string[] {
  return [expiredCookie(true), expiredCookie(false)];
}

function expiredCookie(secure: boolean): string {
  return setCookie(sessionCookieName(secure), '', secure, 0);
}
