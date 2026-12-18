import { commandError } from '../../shared/errors.js';
import type { CommandError, ErrorCode } from '../../shared/errors.js';
import type { ConstraintErrors } from './types.js';

/** Constraints that mean the same thing for every command: genuinely user-facing. */
export const DEFAULT_CONSTRAINT_ERRORS: ConstraintErrors = {
  boards_key_unique: 'key_taken',
};

const MESSAGES: Partial<Record<ErrorCode, string>> = {
  key_taken: 'That value is already in use.',
  invalid_parent: 'A referenced record does not exist or belongs to another board.',
  invalid_link: 'That link is not allowed.',
  invalid_state: 'That is not allowed in the current state.',
  validation_failed: 'A value is not allowed.',
};

/** SQLSTATEs of unique, foreign key and check violations. */
const CONSTRAINT_CODES = new Set(['23505', '23503', '23514']);

/**
 * Maps a database constraint error to a Result error, or returns null when it is not one the
 * command declared (the caller then rethrows, which ends as `internal`). The message is generic:
 * the constraint name stays out of the Result and so out of every response.
 */
export function mapConstraintError(e: unknown, own: ConstraintErrors): CommandError | null {
  if (typeof e !== 'object' || e === null) return null;
  const { code, constraint } = e as { code?: unknown; constraint?: unknown };
  if (typeof code !== 'string' || !CONSTRAINT_CODES.has(code)) return null;
  if (typeof constraint !== 'string') return null;
  const table = { ...DEFAULT_CONSTRAINT_ERRORS, ...own };
  if (!Object.hasOwn(table, constraint)) return null;
  const mapped = table[constraint] as ErrorCode;
  return commandError(mapped, MESSAGES[mapped] ?? 'The request could not be applied.');
}
