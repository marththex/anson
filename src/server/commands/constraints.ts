import { commandError } from '../../shared/errors.js';
import type { CommandError, ErrorCode, FieldError } from '../../shared/errors.js';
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

/** A PostgreSQL constraint or index name as this schema spells them (`boards_key_unique`,
 * `items_column_fkey`, `sprints_one_active_idx`): snake_case ending in a constraint word. */
const NAME = '[a-z][a-z0-9]*(?:_[a-z0-9]+)*_(?:key|fkey|pkey|check|unique|idx|excl)';
/**
 * Where such a name counts as a constraint name when `error.constraint` is not set: in parentheses
 * (`mapPgError`'s own shape), in double quotes, or after the word `constraint` or `index` (the
 * wording of PostgreSQL messages). An ordinary word such as `api_key` or `sort_key` in a message
 * is not enough (P2-06 review B-L3).
 */
const CONSTRAINT_TOKEN = new RegExp(
  `\\((?:${NAME})\\)|"(?:${NAME})"|\\b(?:constraint|index)\\s+(?:${NAME})\\b`,
  'i',
);

const GENERIC = 'The request could not be applied.';

/**
 * The last line of defence for what a command returns (P2-05 review A-L8, P2-06 review A-L1): a
 * copy of the error with only the fields a client may see. A command can return an error Result
 * built from a database error (`tx.tryQuery`, `mapPgError`), which carries `error.constraint`
 * and puts the constraint name in its message.
 *
 * An error counts as coming from a constraint when `constraint` is set (its name, wherever it
 * appears) or a constraint name appears in its message or fields in one of the marked forms of
 * `CONSTRAINT_TOKEN`. Then the message is replaced by the generic message of
 * its code, `constraint` is dropped, and so is every field (with `constraint` set) or every field
 * that names a constraint. Any other error keeps its message; `code`, `current` and
 * `retryAfterMs` always stay.
 */
export function scrubError(error: CommandError): CommandError {
  const { code, message, fields, current, retryAfterMs, constraint } = error;
  const hasConstraint = typeof constraint === 'string' && constraint !== '';
  const names = (text: string): boolean =>
    CONSTRAINT_TOKEN.test(text) || (hasConstraint && text.includes(constraint));
  const dirtyField = (f: FieldError): boolean => names(f.path) || names(f.message);
  const fromConstraint = hasConstraint || names(message) || (fields?.some(dirtyField) ?? false);

  const out: CommandError = {
    code,
    message: fromConstraint ? (MESSAGES[code] ?? GENERIC) : message,
  };
  const keptFields = hasConstraint ? [] : (fields ?? []).filter((f) => !dirtyField(f));
  if (keptFields.length > 0) out.fields = keptFields;
  if (current !== undefined) out.current = current;
  if (retryAfterMs !== undefined) out.retryAfterMs = retryAfterMs;
  return out;
}
