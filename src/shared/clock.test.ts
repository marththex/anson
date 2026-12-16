import { fakeClock, systemClock } from './clock.js';

describe('fakeClock', () => {
  it('returns the start time until advanced', () => {
    const clock = fakeClock('2026-01-01T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(clock.now().getTime()).toBe(clock.now().getTime());
  });

  it('advances deterministically', () => {
    const clock = fakeClock(new Date('2026-01-01T00:00:00.000Z'));
    clock.advance(1500);
    clock.advance(500);
    expect(clock.now().toISOString()).toBe('2026-01-01T00:00:02.000Z');
  });

  it('is isolated from mutation of returned dates and can be set', () => {
    const clock = fakeClock(0);
    clock.now().setFullYear(2000);
    expect(clock.now().getTime()).toBe(0);
    clock.set(new Date(5000));
    expect(clock.now().getTime()).toBe(5000);
  });
});

describe('fakeClock input checks', () => {
  it('rejects an invalid start, set date or advance amount', () => {
    expect(() => fakeClock('garbage')).toThrow(RangeError);
    const clock = fakeClock(0);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    expect(() => clock.advance(Infinity)).toThrow(RangeError);
    expect(() => clock.set(new Date('garbage'))).toThrow(RangeError);
    expect(clock.now().getTime()).toBe(0);
  });
});

describe('systemClock', () => {
  it('returns the current time', () => {
    const before = Date.now();
    const value = systemClock.now();
    const after = Date.now();
    expect(value).toBeInstanceOf(Date);
    expect(value.getTime()).toBeGreaterThanOrEqual(before);
    expect(value.getTime()).toBeLessThanOrEqual(after);
  });
});
