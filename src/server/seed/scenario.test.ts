import { fakeClock } from '../../shared/clock.js';
import {
  DAY_MS,
  DEFAULT_ANCHOR,
  DEMO_EPICS,
  DEMO_PEOPLE,
  HOUR_MS,
  WORKING_OFFSETS,
  buildTimeline,
  formatDay,
  mondayOnOrBefore,
  parseDay,
  validateAnchor,
} from './scenario.js';

describe('the demo calendar', () => {
  it('puts the active sprint at working day 6 of 10 at the fixed default anchor', () => {
    const t = buildTimeline(DEFAULT_ANCHOR);
    expect(t.sprintStarts).toHaveLength(6);
    const active = parseDay(t.sprintStarts[5] as string);
    expect(new Date(active).getUTCDay()).toBe(1);
    // Working days 1 to 5 are the first week, day 6 the Monday of the second one: noon of it.
    expect(t.nowMs).toBe(active + (WORKING_OFFSETS[5] as number) * DAY_MS + 12 * HOUR_MS);
    expect(formatDay(active)).toBe('2026-03-02');
  });

  it('starts every sprint on a Monday, two weeks apart', () => {
    const t = buildTimeline('2031-07-23');
    for (const [i, start] of t.sprintStarts.entries()) {
      expect(new Date(parseDay(start)).getUTCDay()).toBe(1);
      if (i > 0) {
        expect(parseDay(start) - parseDay(t.sprintStarts[i - 1] as string)).toBe(14 * DAY_MS);
      }
    }
    expect(t.startMs).toBeLessThan(parseDay(t.sprintStarts[0] as string));
  });

  it('gives any day of a week the same timeline', () => {
    const monday = buildTimeline('2026-03-09');
    for (const day of ['2026-03-10', '2026-03-13', '2026-03-15']) {
      expect(buildTimeline(day)).toEqual(monday);
    }
    expect(buildTimeline('2026-03-16')).not.toEqual(monday);
  });

  it('finds the Monday on or before a date', () => {
    expect(formatDay(mondayOnOrBefore(parseDay('2026-03-15')))).toBe('2026-03-09');
    expect(formatDay(mondayOnOrBefore(parseDay('2026-03-09')))).toBe('2026-03-09');
  });

  it('refuses a date that does not exist or is outside the sprint years', () => {
    expect(validateAnchor('2026-03-09')).toBeNull();
    expect(validateAnchor('2026-02-30')).not.toBeNull();
    expect(validateAnchor('today')).not.toBeNull();
    expect(validateAnchor('2000-01-01')).not.toBeNull();
    expect(validateAnchor('2999-12-31')).not.toBeNull();
  });
});

describe('the fake clock as the seed uses it', () => {
  it('moves only when told, in minutes, and can jump to a day', () => {
    const t = buildTimeline(DEFAULT_ANCHOR);
    const clock = fakeClock(t.startMs);
    expect(clock.now().toISOString()).toBe('2025-12-15T09:00:00.000Z');
    clock.advance(90_000);
    expect(clock.now().toISOString()).toBe('2025-12-15T09:01:30.000Z');
    clock.set(new Date(t.nowMs));
    expect(clock.now().toISOString()).toBe('2026-03-09T12:00:00.000Z');
    // A returned date is a copy: changing it does not move the clock.
    clock.now().setUTCFullYear(1999);
    expect(clock.now().getUTCFullYear()).toBe(2026);
  });
});

describe('the scenario data', () => {
  it('has six people with one Owner and distinct usernames', () => {
    expect(DEMO_PEOPLE).toHaveLength(6);
    expect(DEMO_PEOPLE.filter((p) => p.role === 'owner')).toHaveLength(1);
    expect(new Set(DEMO_PEOPLE.map((p) => p.username)).size).toBe(6);
  });

  it('has enough distinct titles for the whole run', () => {
    const titles = DEMO_EPICS.flatMap((e) => e.items.map((i) => i.title));
    expect(titles.length).toBeGreaterThanOrEqual(80);
    expect(new Set(titles).size).toBe(titles.length);
    const types = new Set(DEMO_EPICS.flatMap((e) => e.items.map((i) => i.type)));
    expect(types).toEqual(new Set(['story', 'bug', 'task', 'spike']));
  });
});
