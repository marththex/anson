export const ERROR_CODES = [
  'validation_failed',
  'unauthenticated',
  'csrf_failed',
  'forbidden',
  'not_found',
  'version_conflict',
  'key_taken',
  'invalid_state',
  'undo_conflict',
  'last_owner',
  'last_admin',
  'gone',
  'payload_too_large',
  'invalid_parent',
  'invalid_link',
  'rate_limited',
  'retro_full',
  'tools_unavailable',
  'autonomy_blocked',
  'paused',
  'budget_exceeded',
  'provider_error',
  'provider_timeout',
  'internal',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface FieldError {
  path: string;
  message: string;
}

export interface CommandError {
  code: ErrorCode;
  message: string;
  /** validation_failed: per-field problems. */
  fields?: FieldError[];
  /** version_conflict: current entity fields plus version. */
  current?: unknown;
  /** rate_limited: how long to wait. */
  retryAfterMs?: number;
  /** key_taken: the violated unique constraint (server use only, never put in a response body). */
  constraint?: string;
}

const HTTP_STATUS: Record<ErrorCode, number> = {
  validation_failed: 422,
  unauthenticated: 401,
  csrf_failed: 403,
  forbidden: 403,
  not_found: 404,
  version_conflict: 409,
  key_taken: 409,
  invalid_state: 409,
  undo_conflict: 409,
  last_owner: 409,
  last_admin: 409,
  gone: 410,
  payload_too_large: 413,
  invalid_parent: 422,
  invalid_link: 422,
  rate_limited: 429,
  retro_full: 422,
  tools_unavailable: 409,
  autonomy_blocked: 409,
  paused: 409,
  budget_exceeded: 409,
  provider_error: 502,
  provider_timeout: 504,
  internal: 500,
};

/** HTTP status for an error code (design 5.4). Malformed JSON is 400 and is set by the caller. */
export function httpStatusFor(code: ErrorCode): number {
  return HTTP_STATUS[code];
}

export function commandError(
  code: ErrorCode,
  message: string,
  extra: Omit<CommandError, 'code' | 'message'> = {},
): CommandError {
  return { code, message, ...extra };
}
