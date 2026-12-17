import { createLoginFailureTracker } from './login-failures.js';

const HOUR = 3_600_000;

describe('createLoginFailureTracker', () => {
  it('counts attempts and refuses once the limit is counted, until the window ends', () => {
    const t = createLoginFailureTracker({ limit: 3, windowMs: HOUR });
    expect(t.reserve('user', 'a', 0)).toEqual({ allowed: true, count: 1 });
    expect(t.reserve('user', 'a', 10)).toEqual({ allowed: true, count: 2 });
    const third = t.reserve('user', 'a', 30);
    expect(third).toEqual({ allowed: true, count: 3 });
    expect(t.reachesLimit(3)).toBe(true);
    expect(t.reachesLimit(2)).toBe(false);
    expect(t.reserve('user', 'a', 40)).toEqual({ allowed: false, retryAfterMs: HOUR - 40 });
    expect(t.reserve('user', 'b', 40)).toEqual({ allowed: true, count: 1 });
    expect(t.reserve('user', 'a', HOUR)).toEqual({ allowed: true, count: 1 });
  });

  it('keeps known users and typed names apart even with the same text', () => {
    const t = createLoginFailureTracker({ limit: 1 });
    t.reserve('user', 'x', 0);
    expect(t.reserve('name', 'x', 1)).toEqual({ allowed: true, count: 1 });
    expect(t.reserve('user', 'x', 2).allowed).toBe(false);
  });

  it('forgets a key on clear', () => {
    const t = createLoginFailureTracker({ limit: 2 });
    t.reserve('user', 'a', 0);
    t.clear('user', 'a');
    expect(t.reserve('user', 'a', 1)).toEqual({ allowed: true, count: 1 });
  });

  it('bounds each map without letting unknown names evict a known user', () => {
    const t = createLoginFailureTracker({ limit: 1, windowMs: 100, maxKnown: 2, maxUnknown: 2 });
    t.reserve('user', 'victim', 0);
    for (let i = 0; i < 50; i++) t.reserve('name', `random-${i}`, 10 + i);
    expect(t.reserve('user', 'victim', 60).allowed).toBe(false); // still counted

    t.reserve('user', 'old', 0);
    t.reserve('user', 'mid', 50);
    t.reserve('user', 'new', 120); // 'victim' and 'old' expired and make room
    expect(t.reserve('user', 'mid', 121).allowed).toBe(false);
    t.reserve('user', 'newest', 130); // nothing expired: the oldest is dropped
    expect(t.reserve('user', 'mid', 131).allowed).toBe(true);
  });
});
