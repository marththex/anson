/**
 * Calendar arithmetic in a board's time zone, shared by the rules layer
 * (`src/server/anson/rules/`) and `boardOverview`, so "stale" has one definition. Pure: time comes
 * in as arguments. No holiday calendar exists in v1, so only the board's working weekdays count.
 */
import { addDays, isoWeekday } from './rules.js';

const DAY_MS = 86_400_000;

/** A zone Intl accepts, else `UTC` (the board's zone is validated on write, so this is a guard). */
export function usableZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/** Offset of `timeZone` from UTC at `instant`, in milliseconds (local wall time minus UTC). */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: usableZone(timeZone),
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  });
  const part = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(f.formatToParts(instant).find((p) => p.type === type)?.value ?? '0');
  const local = Date.UTC(
    part('year'),
    part('month') - 1,
    part('day'),
    part('hour'),
    part('minute'),
    part('second'),
  );
  return local - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The calendar date (`YYYY-MM-DD`) at `instant` in `timeZone`. */
export function localDate(instant: Date, timeZone: string): string {
  return new Date(instant.getTime() + zoneOffsetMs(instant, timeZone)).toISOString().slice(0, 10);
}

/** True when the date's ISO weekday is a working day. An empty list has none, as in
 * `countWorkingDays` (the database refuses an empty list; `staleCutoff` has its own fallback). */
export function isWorkingDate(date: string, workingDays: readonly number[]): boolean {
  return workingDays.includes(isoWeekday(date));
}

/** The working dates of the inclusive range, in order. */
export function workingDatesIn(
  startDate: string,
  endDate: string,
  workingDays: readonly number[],
): string[] {
  const out: string[] = [];
  for (let d = startDate, guard = 0; d <= endDate && guard < 400; d = addDays(d, 1), guard++) {
    if (isWorkingDate(d, workingDays)) out.push(d);
  }
  return out;
}

/**
 * The instant `staleDays` working days before `now`, at the same local time of day, in the board's
 * zone: an item with no event since then is stale. Weekdays are counted by local date, so a board in
 * Auckland and one in Los Angeles disagree around midnight UTC, as their people would. A board with
 * no working day counts calendar days. In UTC this is the P3-24 rule exactly.
 */
export function staleCutoff(
  now: Date,
  staleDays: number,
  workingDays: readonly number[],
  timeZone = 'UTC',
): Date {
  const today = localDate(now, timeZone);
  let date = today;
  let left = Math.max(0, staleDays);
  for (let guard = 0; left > 0 && guard < 400; guard++) {
    date = addDays(date, -1);
    if (workingDays.length === 0 || isWorkingDate(date, workingDays)) left--;
  }
  const back = Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / DAY_MS,
  );
  // Wall-clock time of day is kept: solve guess + offset(now) - offset(result) twice, which settles
  // the hour around a daylight-saving change.
  const guess = now.getTime() - back * DAY_MS;
  const offNow = zoneOffsetMs(now, timeZone);
  const first = guess + offNow - zoneOffsetMs(new Date(guess), timeZone);
  return new Date(guess + offNow - zoneOffsetMs(new Date(first), timeZone));
}
