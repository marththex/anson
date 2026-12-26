import { createHash } from 'node:crypto';
import { z } from 'zod';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';

/** The longest cursor text accepted; real ones are well under 200 characters. */
export const MAX_CURSOR_LENGTH = 400;

/** What a cursor is good for: one kind of list on one board (and, for a list that belongs to an
 * entity such as an item's history, that entity). A cursor from anywhere else is refused. */
export interface CursorScope {
  kind: 'items' | 'history' | 'events' | 'sprints' | 'activity' | 'proposals';
  boardId: string;
  /** The entity the list belongs to (an item id), when it has one. */
  entityId?: string;
  /** `filterHash` of the filters and search text of the list, so a cursor made under one set of
   * filters is refused under another (a page of a different list is not "the next page"). */
  filter?: string;
}

/** One filter value in canonical form: a list (or comma list) is sorted and de-duplicated, and the
 * search text `q` is trimmed and lower-cased, so the same filters in another order or case give the
 * same hash and a cursor stays valid. */
function canonical(name: string, value: unknown): unknown {
  if (name === 'q') return typeof value === 'string' ? value.trim().toLowerCase() : value;
  const parts = Array.isArray(value)
    ? (value as unknown[])
    : typeof value === 'string' && value.includes(',')
      ? value.split(',')
      : undefined;
  if (parts === undefined) return value;
  const texts = parts.map((part) => (typeof part === 'string' ? part.trim() : part));
  return [...new Set(texts)].sort((a, b) => String(a).localeCompare(String(b), 'en'));
}

/** A short hash of a filter set, stable under key order and list order. `undefined` values are ignored. */
export function filterHash(filters: Readonly<Record<string, unknown>>): string {
  const sorted = Object.keys(filters)
    .filter((k) => filters[k] !== undefined)
    .sort()
    .map((k) => [k, canonical(k, filters[k])]);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex').slice(0, 12);
}

const envelope = z.strictObject({
  v: z.literal(1),
  k: z.string(),
  b: z.uuid(),
  e: z.uuid().optional(),
  f: z
    .string()
    .regex(/^[0-9a-f]{12}$/)
    .optional(),
  p: z.record(z.string(), z.union([z.string(), z.number()])),
});

const invalid = (): Result<never> =>
  err(
    commandError('validation_failed', 'The cursor is not valid.', {
      fields: [{ path: 'cursor', message: 'is not valid' }],
    }),
  );

/**
 * An opaque cursor: base64url of `{v, k, b, e?, p}`, where `p` is the keyset position of the last
 * row sent. It is a position, not a permission: every query still filters by the caller's board, so
 * a forged cursor can only move within rows the caller may already read. The scope fields make a
 * cursor from another list or board fail loudly (422) instead of silently returning odd pages.
 */
export function encodeCursor(
  scope: CursorScope,
  position: Readonly<Record<string, string | number>>,
): string {
  const body: Record<string, unknown> = { v: 1, k: scope.kind, b: scope.boardId, p: position };
  if (scope.entityId !== undefined) body.e = scope.entityId;
  if (scope.filter !== undefined) body.f = scope.filter;
  return Buffer.from(JSON.stringify(body), 'utf8').toString('base64url');
}

/** Decodes and validates a cursor against its scope and the shape of its position (`shape`). Any
 * flaw (bad base64, bad JSON, wrong list, wrong board, other filters, wrong position fields) is `validation_failed`
 * on `cursor`, never an exception. */
export function decodeCursor<T>(raw: string, scope: CursorScope, shape: z.ZodType<T>): Result<T> {
  if (raw.length === 0 || raw.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) {
    return invalid();
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    return invalid();
  }
  const parsed = envelope.safeParse(json);
  if (!parsed.success) return invalid();
  const c = parsed.data;
  if (
    c.k !== scope.kind ||
    c.b !== scope.boardId ||
    c.e !== scope.entityId ||
    c.f !== scope.filter
  ) {
    return invalid();
  }
  const position = shape.safeParse(c.p);
  return position.success ? ok(position.data) : invalid();
}
