import { commandError } from '../../shared/errors.js';
import type { CommandError } from '../../shared/errors.js';

/** Quotes an identifier like PostgreSQL `format('%I')`, but always: double quotes, quotes doubled. */
export function quoteIdent(name: string): string {
  if (name === '' || name.includes('\0')) throw new Error('Invalid SQL identifier');
  return `"${name.replace(/"/g, '""')}"`;
}

/** Quotes a value like `format('%L')`: NULL for null/undefined, E'' form when backslashes occur.
 * Prefer `$n` parameters; use this only where a parameter is not allowed (DDL such as
 * `ALTER ROLE ... PASSWORD`). */
export function quoteLiteral(value: string | number | boolean | bigint | null | undefined): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid SQL number');
  const text = String(value);
  if (text.includes('\0')) throw new Error('Invalid SQL literal');
  const escaped = text.replace(/'/g, "''");
  return text.includes('\\') ? `E'${escaped.replace(/\\/g, '\\\\')}'` : `'${escaped}'`;
}

export interface Statement {
  text: string;
  values: unknown[];
}

function columnsOf(record: Readonly<Record<string, unknown>>): string[] {
  const columns = Object.keys(record).filter((k) => record[k] !== undefined);
  if (columns.length === 0) throw new Error('No columns given');
  return columns;
}

/** `INSERT ... VALUES ($1, $2) RETURNING *`: identifiers quoted, every value a parameter. */
export function insertStatement(
  table: string,
  record: Readonly<Record<string, unknown>>,
): Statement {
  const columns = columnsOf(record);
  const names = columns.map(quoteIdent).join(', ');
  const params = columns.map((_, i) => `$${i + 1}`).join(', ');
  return {
    text: `INSERT INTO ${quoteIdent(table)} (${names}) VALUES (${params}) RETURNING *`,
    values: columns.map((c) => record[c]),
  };
}

/** `UPDATE ... SET a = $1 WHERE key = $n RETURNING *` for a single-column key. */
export function updateStatement(
  table: string,
  changes: Readonly<Record<string, unknown>>,
  key: { column: string; value: unknown },
): Statement {
  const columns = columnsOf(changes);
  const sets = columns.map((c, i) => `${quoteIdent(c)} = $${i + 1}`).join(', ');
  const where = `${quoteIdent(key.column)} = $${columns.length + 1}`;
  return {
    text: `UPDATE ${quoteIdent(table)} SET ${sets} WHERE ${where} RETURNING *`,
    values: [...columns.map((c) => changes[c]), key.value],
  };
}

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
}

/** Maps a database error to a CommandError. Messages never include row values or SQL text. */
export function mapPgError(e: unknown): CommandError {
  const { code, constraint } = (typeof e === 'object' && e !== null ? e : {}) as PgErrorShape;
  const where = typeof constraint === 'string' ? ` (${constraint})` : '';
  switch (code) {
    case '23505':
      return commandError(
        'key_taken',
        `That value is already in use${where}`,
        typeof constraint === 'string' ? { constraint } : {},
      );
    case '23503':
      return commandError('invalid_parent', `Referenced record does not exist${where}`);
    case '23514':
      return commandError('validation_failed', `A value is not allowed${where}`);
    default:
      return commandError('internal', 'Database error');
  }
}
