import {
  BOARD_HOUR_LIMIT,
  BOARD_MINUTE_LIMIT,
  RUN_WRITE_LIMIT,
  WriteLimiter,
} from './write-limits.js';

const T0 = Date.UTC(2026, 5, 1, 12, 0, 0);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** Makes `n` attempts, each by its own run so the run limit never interferes. */
function burst(limiter: WriteLimiter, board: string, n: number, at: number, tag = 'r'): void {
  for (let i = 0; i < n; i += 1) {
    expect(limiter.attempt(board, `${tag}-${at}-${i}`, at)).toEqual({ allowed: true });
  }
}

describe('WriteLimiter limits', () => {
  it('uses the limits of design 7.6', () => {
    expect([RUN_WRITE_LIMIT, BOARD_MINUTE_LIMIT, BOARD_HOUR_LIMIT]).toEqual([25, 60, 300]);
  });

  it('allows 25 writes in one run and refuses the 26th and every one after', () => {
    const limiter = new WriteLimiter();
    for (let i = 0; i < 25; i += 1) {
      expect(limiter.attempt('B', 'run-1', T0 + i * 10 * SECOND)).toEqual({ allowed: true });
    }
    const refused = limiter.attempt('B', 'run-1', T0 + 300 * SECOND);
    expect(refused).toEqual({ allowed: false, scope: 'run' });
    expect(limiter.attempt('B', 'run-1', T0 + 30 * MINUTE)).toEqual({
      allowed: false,
      scope: 'run',
    });
    // Another run on the same board still writes.
    expect(limiter.attempt('B', 'run-2', T0 + 301 * SECOND)).toEqual({ allowed: true });
  });

  it('allows 60 writes a minute on a board and refuses the 61st with the wait', () => {
    const limiter = new WriteLimiter();
    burst(limiter, 'B', 60, T0);
    const refused = limiter.attempt('B', 'x', T0 + 10 * SECOND);
    expect(refused).toEqual({ allowed: false, scope: 'minute', retryAfterMs: 50 * SECOND });
    // Another board has its own window.
    expect(limiter.attempt('C', 'x', T0 + 10 * SECOND)).toEqual({ allowed: true });
  });

  it('slides: room comes back when the oldest attempt leaves the window', () => {
    const limiter = new WriteLimiter();
    burst(limiter, 'B', 30, T0);
    burst(limiter, 'B', 30, T0 + 30 * SECOND);
    expect(limiter.attempt('B', 'x', T0 + 59 * SECOND)).toMatchObject({ allowed: false });
    // At T0 + 60s the first 30 are out of the window (exactly one minute old): 30 free slots.
    burst(limiter, 'B', 30, T0 + 60 * SECOND, 'late');
    expect(limiter.attempt('B', 'x', T0 + 60 * SECOND)).toMatchObject({
      allowed: false,
      scope: 'minute',
      retryAfterMs: 30 * SECOND,
    });
    expect(limiter.attempt('B', 'x', T0 + 90 * SECOND)).toEqual({ allowed: true });
  });

  it('allows 300 writes an hour and refuses the 301st', () => {
    const limiter = new WriteLimiter();
    // 5 a minute for an hour: far under the minute limit.
    for (let i = 0; i < 300; i += 1) {
      const at = T0 + Math.floor((i * HOUR) / 300) - HOUR + 1000;
      expect(limiter.attempt('B', `r-${i}`, at)).toEqual({ allowed: true });
    }
    const first = T0 + 1000 - HOUR;
    const refused = limiter.attempt('B', 'x', T0);
    expect(refused).toEqual({ allowed: false, scope: 'hour', retryAfterMs: first + HOUR - T0 });
    expect(limiter.attempt('B', 'x', first + HOUR + 1)).toEqual({ allowed: true });
  });

  it('does not record a refused attempt, so hammering cannot extend the wait', () => {
    const limiter = new WriteLimiter();
    burst(limiter, 'B', 60, T0);
    for (let i = 1; i <= 100; i += 1) {
      expect(limiter.attempt('B', `x${i}`, T0 + i * 100)).toMatchObject({ allowed: false });
    }
    expect(limiter.attempt('B', 'ok', T0 + MINUTE + 1)).toEqual({ allowed: true });
  });

  it('accepts custom limits', () => {
    const limiter = new WriteLimiter({ run: 2, minute: 3, hour: 4 });
    expect(limiter.attempt('B', 'a', T0).allowed).toBe(true);
    expect(limiter.attempt('B', 'a', T0).allowed).toBe(true);
    expect(limiter.attempt('B', 'a', T0)).toEqual({ allowed: false, scope: 'run' });
    expect(limiter.attempt('B', 'b', T0).allowed).toBe(true);
    expect(limiter.attempt('B', 'c', T0)).toMatchObject({ allowed: false, scope: 'minute' });
  });
});

describe('WriteLimiter memory', () => {
  it('keeps at most the hour limit of timestamps per board and drops old ones', () => {
    const limiter = new WriteLimiter({ run: 1000, minute: 1000, hour: 300 });
    for (let i = 0; i < 1000; i += 1) limiter.attempt('B', `r${i % 7}`, T0 + i * 10 * SECOND);
    // Never more than 300 are kept, however long it runs (the refused ones are not stored).
    expect(limiter.size().boards).toBe(1);
    const far = limiter.attempt('B', 'late', T0 + 1000 * 10 * SECOND + 2 * HOUR);
    expect(far).toEqual({ allowed: true });
  });

  it('forgets quiet boards and idle runs on the next sweep', () => {
    const limiter = new WriteLimiter();
    for (let i = 0; i < 50; i += 1) limiter.attempt(`BOARD${i}`, `run-${i}`, T0);
    expect(limiter.size()).toEqual({ boards: 50, runs: 50 });
    limiter.attempt('LATER', 'run-later', T0 + 2 * HOUR);
    expect(limiter.size()).toEqual({ boards: 1, runs: 1 });
  });

  it('caps the number of remembered runs and boards', () => {
    const limiter = new WriteLimiter();
    for (let i = 0; i < 10_050; i += 1) limiter.attempt(`BOARD${i}`, `run-${i}`, T0 + i);
    const size = limiter.size();
    expect(size.runs).toBeLessThanOrEqual(10_000);
    expect(size.boards).toBeLessThanOrEqual(10_000);
  });

  it('forgets everything on reset', () => {
    const limiter = new WriteLimiter({ run: 1, minute: 1, hour: 1 });
    limiter.attempt('B', 'r', T0);
    expect(limiter.attempt('B', 'r', T0).allowed).toBe(false);
    limiter.reset();
    expect(limiter.size()).toEqual({ boards: 0, runs: 0 });
    expect(limiter.attempt('B', 'r', T0).allowed).toBe(true);
  });

  it('copes with a clock that moves backwards', () => {
    const limiter = new WriteLimiter();
    limiter.attempt('B', 'r', T0);
    expect(limiter.attempt('B', 'r2', T0 - 5 * HOUR).allowed).toBe(true);
  });
});
