/** The only source of time for domain code. Inject it; never call Date.now() elsewhere. */
export interface Clock {
  now(): Date;
}

export interface FakeClock extends Clock {
  advance(ms: number): void;
  set(date: Date): void;
}

export const systemClock: Clock = {
  now: () => new Date(),
};

/** Controllable clock for tests and seeds. `now()` returns a fresh copy each call. */
export function fakeClock(start: Date | string | number): FakeClock {
  let current = new Date(start).getTime();
  if (!Number.isFinite(current)) throw new RangeError('fakeClock: invalid start date');
  return {
    now: () => new Date(current),
    advance(ms: number) {
      if (!Number.isFinite(ms)) throw new RangeError('fakeClock: advance needs a finite number');
      current += ms;
    },
    set(date: Date) {
      if (!Number.isFinite(date.getTime())) throw new RangeError('fakeClock: invalid date');
      current = date.getTime();
    },
  };
}
