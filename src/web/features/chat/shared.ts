import type { CommandError } from '../../../shared/index.js';

/** A same-site path from the server; anything else is not made a link. */
export function safePath(href: string): string | undefined {
  return href.startsWith('/') && !href.startsWith('//') && !href.includes('\\') ? href : undefined;
}

/** The sentence for a 429 on a chat send (the `Retry-After` comes as `retryAfterMs`). */
export function rateLimitedText(error: CommandError): string {
  return error.retryAfterMs !== undefined
    ? `You are sending messages too fast. Try again in ${Math.max(1, Math.ceil(error.retryAfterMs / 1000))} seconds.`
    : 'You are sending messages too fast. Try again in a moment.';
}
