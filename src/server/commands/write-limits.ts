/** Anson's write limits (design 7.6, REQ-TOOL-04): per run and per board, in memory. */

/** At most this many write attempts in one run. */
export const RUN_WRITE_LIMIT = 25;
/** At most this many write attempts on one board in any 60 seconds. */
export const BOARD_MINUTE_LIMIT = 60;
/** At most this many write attempts on one board in any 60 minutes. */
export const BOARD_HOUR_LIMIT = 300;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** A run that made no attempt for this long is forgotten (a run lasts minutes, not hours). */
const RUN_IDLE_MS = HOUR_MS;
/** How often the whole state is swept for idle runs and quiet boards. */
const SWEEP_EVERY_MS = MINUTE_MS;
/** Hard cap on remembered runs, so a flood of run ids cannot grow the map without bound. */
const MAX_RUNS = 10_000;
/** Hard cap on remembered boards, for the same reason. */
const MAX_BOARDS = 10_000;

export type WriteLimitScope = 'run' | 'minute' | 'hour';

export type WriteAttempt =
  | { allowed: true }
  /** `retryAfterMs` is the wait until the board window has room again; absent for the run limit,
   * which never recovers (the run is over its budget of writes). */
  | { allowed: false; scope: WriteLimitScope; retryAfterMs?: number };

export interface WriteLimits {
  run: number;
  minute: number;
  hour: number;
}

export const DEFAULT_WRITE_LIMITS: WriteLimits = {
  run: RUN_WRITE_LIMIT,
  minute: BOARD_MINUTE_LIMIT,
  hour: BOARD_HOUR_LIMIT,
};

interface RunCounter {
  count: number;
  lastMs: number;
}

/**
 * Per-run and per-board sliding windows. Time is passed in on every call (the pipeline reads it
 * from `ctx.clock`), so tests need no real waits.
 *
 * Memory is bounded: a board keeps at most `limits.hour` timestamps (an attempt that is refused is
 * not recorded, so a caller that keeps pushing cannot extend its own lockout); timestamps older
 * than an hour are dropped on every call for that board, quiet boards and idle runs are swept once
 * a minute, and both maps have a hard cap that evicts the least recently used entry.
 */
export class WriteLimiter {
  /** Attempt times in ms, ascending, per board key. Insertion order is least recently used first. */
  private readonly boards = new Map<string, number[]>();
  private readonly runs = new Map<string, RunCounter>();
  private lastSweepMs = Number.NEGATIVE_INFINITY;

  constructor(private readonly limits: WriteLimits = DEFAULT_WRITE_LIMITS) {}

  /**
   * Counts one Anson command attempt, whatever its outcome will be, unless a limit refuses it.
   * Call it once per attempt, before validation, so a rejected or invalid call is counted too.
   */
  attempt(boardKey: string, runId: string, nowMs: number): WriteAttempt {
    this.sweep(nowMs);

    const run = this.runs.get(runId);
    if (run !== undefined && run.count >= this.limits.run) {
      this.touchRun(runId, run, nowMs);
      return { allowed: false, scope: 'run' };
    }

    const times = this.boards.get(boardKey) ?? [];
    dropOlderThan(times, nowMs - HOUR_MS);
    const waitMinute = waitFor(times, this.limits.minute, MINUTE_MS, nowMs);
    const waitHour = waitFor(times, this.limits.hour, HOUR_MS, nowMs);
    if (waitMinute !== null || waitHour !== null) {
      this.storeBoard(boardKey, times);
      // Both windows are full: the caller must wait for the later of the two.
      const retryAfterMs = Math.max(waitMinute ?? 0, waitHour ?? 0);
      return { allowed: false, scope: waitHour !== null ? 'hour' : 'minute', retryAfterMs };
    }

    times.push(nowMs);
    this.storeBoard(boardKey, times);
    this.touchRun(runId, run ?? { count: 0, lastMs: nowMs }, nowMs, 1);
    return { allowed: true };
  }

  /** Numbers for tests: how many boards and runs are remembered. */
  size(): { boards: number; runs: number } {
    return { boards: this.boards.size, runs: this.runs.size };
  }

  /** Forgets everything (tests). */
  reset(): void {
    this.boards.clear();
    this.runs.clear();
    this.lastSweepMs = Number.NEGATIVE_INFINITY;
  }

  private touchRun(runId: string, run: RunCounter, nowMs: number, add = 0): void {
    // Re-inserting moves the entry to the most recently used end of the map.
    this.runs.delete(runId);
    this.runs.set(runId, { count: run.count + add, lastMs: nowMs });
    while (this.runs.size > MAX_RUNS) this.evictOldest(this.runs);
  }

  private storeBoard(boardKey: string, times: number[]): void {
    this.boards.delete(boardKey);
    if (times.length > 0) this.boards.set(boardKey, times);
    while (this.boards.size > MAX_BOARDS) this.evictOldest(this.boards);
  }

  private evictOldest(map: Map<string, unknown>): void {
    const first = map.keys().next();
    if (first.done === true) return;
    map.delete(first.value);
  }

  private sweep(nowMs: number): void {
    if (nowMs - this.lastSweepMs < SWEEP_EVERY_MS && nowMs >= this.lastSweepMs) return;
    this.lastSweepMs = nowMs;
    for (const [key, times] of this.boards) {
      dropOlderThan(times, nowMs - HOUR_MS);
      if (times.length === 0) this.boards.delete(key);
    }
    for (const [id, run] of this.runs) {
      if (nowMs - run.lastMs >= RUN_IDLE_MS) this.runs.delete(id);
    }
  }
}

/** Removes the leading timestamps that are at or before `cutoffMs`. */
function dropOlderThan(times: number[], cutoffMs: number): void {
  let n = 0;
  while (n < times.length && (times[n] as number) <= cutoffMs) n += 1;
  if (n > 0) times.splice(0, n);
}

/**
 * Null when the window has room for one more attempt. Otherwise the ms until it has: the entry
 * that must expire is the `limit`-th newest one inside the window.
 */
function waitFor(
  times: readonly number[],
  limit: number,
  windowMs: number,
  nowMs: number,
): number | null {
  const inWindow = times.filter((t) => t > nowMs - windowMs);
  if (inWindow.length < limit) return null;
  const blocking = inWindow[inWindow.length - limit] as number;
  return Math.max(1, blocking + windowMs - nowMs);
}

/** The limiter the production pipeline uses unless a context brings its own. */
export const sharedWriteLimiter: WriteLimiter = new WriteLimiter();
