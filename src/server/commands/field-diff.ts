import type { FieldDiff } from './types.js';

/** Deep equality for the JSON-like values a preview compares (strings, numbers, booleans, null,
 * arrays and plain objects). Key order does not matter. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((v, i) => sameValue(v, b[i]))
    );
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return (
    ka.length === kb.length &&
    ka.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        sameValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

/** `[field, from, to]` lines as a preview, leaving out a line whose value does not change. */
export function fieldDiffs(lines: readonly (readonly [string, unknown, unknown])[]): FieldDiff[] {
  return lines
    .filter(([, from, to]) => !sameValue(from, to))
    .map(([field, from, to]) => ({ field, from, to }));
}

/** The preview of a command that declares none: every key of the input except the version, as a
 * change to the given value (the old value is not known here). Production commands that Anson may
 * call declare their own (a test in `proposals.test.ts` holds them to it). */
export function plainPreview(input: unknown): FieldDiff[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return [];
  return Object.entries(input as Record<string, unknown>)
    .filter(([key]) => key !== 'expectedVersion')
    .map(([field, to]) => ({ field, from: null, to }));
}
