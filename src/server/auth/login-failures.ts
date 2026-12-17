const HOUR_MS = 3_600_000;

/** Failed logins allowed per account per hour, whatever the IP (design 5.3). */
export const LOGIN_FAILURE_LIMIT = 30;
export const LOGIN_FAILURE_WINDOW_MS = HOUR_MS;
const MAX_KNOWN = 100_000;
const MAX_UNKNOWN = 10_000;

export interface LoginFailureOptions {
  limit?: number;
  windowMs?: number;
  /** Bound on counters for names that match a user (a user id each). */
  maxKnown?: number;
  /** Bound on counters for typed names that match no user. */
  maxUnknown?: number;
}

/** What a counter is for: a known human user's id, or text typed for a name that matches none. */
export type FailureKeyKind = 'user' | 'name';

export type Reservation =
  { allowed: true; count: number } | { allowed: false; retryAfterMs: number };

export interface LoginFailureTracker {
  /**
   * Counts one login attempt before its (slow) password check starts, in one synchronous step, so
   * parallel requests cannot all pass a check that none has counted yet. Once `limit` attempts are
   * counted in the window, further attempts are refused with the time left. The attempt that
   * brings the count to the limit is allowed; it is the one that writes the audit row if it fails.
   */
  reserve(kind: FailureKeyKind, key: string, now: number): Reservation;
  /** Forgets a key (after a successful login). */
  clear(kind: FailureKeyKind, key: string): void;
  /** True when this count is the one that reaches the limit. */
  reachesLimit(count: number): boolean;
}

interface Entry {
  count: number;
  windowStart: number;
}

/**
 * In-memory attempt counters in fixed windows (single instance; a restart clears them). Counters
 * for known users and for unknown typed names live in separate bounded maps, so a flood of random
 * names can never push out the counter of a targeted account. When a map is full, expired
 * windows go first, then the oldest entry.
 */
export function createLoginFailureTracker(options: LoginFailureOptions = {}): LoginFailureTracker {
  const limit = options.limit ?? LOGIN_FAILURE_LIMIT;
  const windowMs = options.windowMs ?? LOGIN_FAILURE_WINDOW_MS;
  const stores: Record<FailureKeyKind, { entries: Map<string, Entry>; max: number }> = {
    user: { entries: new Map(), max: options.maxKnown ?? MAX_KNOWN },
    name: { entries: new Map(), max: options.maxUnknown ?? MAX_UNKNOWN },
  };

  return {
    reserve(kind, key, now) {
      const { entries, max } = stores[kind];
      let entry = entries.get(key);
      if (entry !== undefined && now - entry.windowStart >= windowMs) {
        entries.delete(key);
        entry = undefined;
      }
      if (entry !== undefined) {
        if (entry.count >= limit) {
          return { allowed: false, retryAfterMs: Math.max(1, entry.windowStart + windowMs - now) };
        }
        entry.count += 1;
        return { allowed: true, count: entry.count };
      }
      if (entries.size >= max) {
        for (const [k, e] of entries) {
          if (now - e.windowStart >= windowMs) entries.delete(k);
        }
        for (const k of entries.keys()) {
          if (entries.size < max) break;
          entries.delete(k);
        }
      }
      entries.set(key, { count: 1, windowStart: now });
      return { allowed: true, count: 1 };
    },
    clear(kind, key) {
      stores[kind].entries.delete(key);
    },
    reachesLimit(count) {
      return count === limit;
    },
  };
}
