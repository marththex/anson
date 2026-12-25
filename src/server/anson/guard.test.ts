import { guard } from './guard.js';
import type { GuardState } from './guard.js';

const state = (over: Partial<GuardState> = {}): GuardState => ({
  cancelled: false,
  paused: false,
  used: { run: 0, day: 0 },
  limits: { runTokens: 1000, dayTokens: 5000 },
  estimate: 100,
  ...over,
});

describe('guard', () => {
  it('lets a run go on when nothing stops it', () => {
    expect(guard(state())).toBeNull();
  });

  it('stops a cancelled run before anything else', () => {
    expect(guard(state({ cancelled: true, paused: true, used: { run: 5000, day: 9000 } }))).toEqual(
      {
        kind: 'cancelled',
      },
    );
  });

  it('stops a paused run before the budgets', () => {
    expect(guard(state({ paused: true, used: { run: 5000, day: 9000 } }))).toEqual({
      kind: 'paused',
    });
  });

  it('stops on the run budget first, then on the day budget', () => {
    expect(guard(state({ used: { run: 901, day: 0 } }))).toEqual({
      kind: 'budget',
      stop: { scope: 'run', limit: 1000, used: 901, estimate: 100 },
    });
    expect(guard(state({ used: { run: 0, day: 4901 } }))).toEqual({
      kind: 'budget',
      stop: { scope: 'day', limit: 5000, used: 4901, estimate: 100 },
    });
    expect(guard(state({ used: { run: 901, day: 4901 } }))).toMatchObject({
      stop: { scope: 'run' },
    });
  });

  it('lets a call that lands exactly on a budget run', () => {
    expect(guard(state({ used: { run: 900, day: 4900 } }))).toBeNull();
  });
});
