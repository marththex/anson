import { randomBytes } from 'node:crypto';
import { hashToken } from './sessions.js';

/** 32 random bytes as base64url: 43 characters. */
const LINK_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** A fresh invite or reset token from the system CSPRNG (256 bits). */
export function generateLinkToken(): string {
  return randomBytes(32).toString('base64url');
}

/**
 * The SHA-256 of a link token, which is all that is stored and looked up, or undefined when the
 * text cannot be a token (so no query runs for it).
 */
export function linkTokenHash(token: string): Buffer | undefined {
  return LINK_TOKEN_PATTERN.test(token) ? hashToken(token) : undefined;
}

/** The one answer for an unknown, malformed, used, expired or revoked link (design 5.4: 410). */
export const LINK_GONE_MESSAGE = 'This link is no longer valid.';
