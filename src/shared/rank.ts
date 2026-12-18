/**
 * Fractional rank keys (design 3.4). Keys are strings over the base-62 digits `0-9A-Za-z`, whose
 * code-unit order equals Postgres `collate "C"` order, so plain `<` comparison is correct.
 * A valid key is non-empty, uses only those digits and never ends in the lowest digit `0`.
 */

export const RANK_DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export const RANK_BASE = 62;
export const RANK_MAX_LENGTH = 64;
export const REBALANCE_KEY_LENGTH = 4;

const KEY_PATTERN = /^[0-9A-Za-z]*[1-9A-Za-z]$/;

export function isValidRank(key: string): boolean {
  return KEY_PATTERN.test(key);
}

function digitValue(ch: string): number {
  return RANK_DIGITS.indexOf(ch);
}

function digitAt(key: string, i: number): number {
  return i < key.length ? digitValue(key.charAt(i)) : 0;
}

/** Midpoint of fractional digit strings; `a` may be empty (zero), `b` null means "one". */
function midpoint(a: string, b: string | null): string {
  if (b !== null) {
    let n = 0;
    while (n < b.length && (n < a.length ? a.charAt(n) : '0') === b.charAt(n)) n++;
    if (n > 0) return b.slice(0, n) + midpoint(a.slice(n), b.slice(n));
  }
  const da = digitAt(a, 0);
  const db = b === null ? RANK_BASE : digitValue(b.charAt(0));
  if (db - da > 1) return RANK_DIGITS.charAt(Math.round((da + db) / 2));
  if (b !== null && b.length > 1) return b.charAt(0);
  return RANK_DIGITS.charAt(da) + midpoint(a.slice(1), null);
}

function assertValid(key: string, name: string): void {
  if (!isValidRank(key)) throw new Error(`Invalid rank key for ${name}: "${key}"`);
}

export function rankInitial(): string {
  return 'V';
}

/** A key strictly between `a` and `b`; null is an open end. Throws on invalid or unordered input. */
export function rankBetween(a: string | null, b: string | null): string {
  if (a !== null) assertValid(a, 'a');
  if (b !== null) assertValid(b, 'b');
  if (a !== null && b !== null && !(a < b)) {
    throw new Error(`Rank keys must satisfy a < b, got "${a}" and "${b}"`);
  }
  return midpoint(a ?? '', b);
}

export function rankAfter(a: string | null): string {
  return rankBetween(a, null);
}

export function rankBefore(b: string | null): string {
  return rankBetween(null, b);
}

/** `n` ascending keys strictly between `a` and `b`, spread by repeated bisection. */
export function rankBetweenMany(a: string | null, b: string | null, n: number): string[] {
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid key count: ${n}`);
  if (n === 0) {
    rankBetween(a, b); // validates the neighbours
    return [];
  }
  const mid = rankBetween(a, b);
  const left = Math.floor((n - 1) / 2);
  return [...rankBetweenMany(a, mid, left), mid, ...rankBetweenMany(mid, b, n - 1 - left)];
}

/** Byte-order comparison (matches `collate "C"`); never locale-aware. */
export function compareRank(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Orders by rank, then by id for ties. */
export function compareRanked(
  a: { rank: string; id: string },
  b: { rank: string; id: string },
): number {
  return compareRank(a.rank, b.rank) || compareRank(a.id, b.id);
}

export function needsRebalance(keys: readonly string[]): boolean {
  return keys.some((k) => k.length > RANK_MAX_LENGTH);
}

/** `n` evenly spaced, ascending 4-character keys that never end in `0`. */
export function rebalanceKeys(n: number): string[] {
  if (!Number.isInteger(n) || n < 0) throw new Error(`Invalid key count: ${n}`);
  const space = RANK_BASE ** REBALANCE_KEY_LENGTH;
  const step = Math.floor(space / (n + 1));
  if (n > 0 && step < 2) throw new Error(`Too many keys to rebalance: ${n}`);
  const keys: string[] = [];
  for (let i = 1; i <= n; i++) {
    let v = i * step;
    if (v % RANK_BASE === 0) v += 1;
    let s = '';
    for (let d = 0; d < REBALANCE_KEY_LENGTH; d++) {
      s = RANK_DIGITS.charAt(v % RANK_BASE) + s;
      v = Math.floor(v / RANK_BASE);
    }
    keys.push(s);
  }
  return keys;
}
