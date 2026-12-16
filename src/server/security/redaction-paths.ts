/**
 * Names shared by pino's `redact` paths (`logging.ts`) and by `redact()` (`redact.ts`). A leaf
 * module with no imports, so neither side pulls in the other's dependencies.
 */

/** Header names whose values must never reach a log line or error output. */
export const REDACTED_HEADERS = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
] as const;

/** Wildcard secret-bearing keys (design 9.6), one level deep. */
export const SECRET_KEY_PATHS = ['*.secret', '*.password', '*.token'];
