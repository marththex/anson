import type { ItemTypeName, Result, StatusGroupName } from '../../shared/index.js';
import {
  addDays,
  allowedParentTypes,
  availableDays,
  capacityDays,
  clampDaysOff,
  countWorkingDays,
  crossesParkingLot,
  dateRangesOverlap,
  defaultSprintEnd,
  doneAtChange,
  countsAsCompleted,
  isBlocked,
  isCommitted,
  isOverWipLimit,
  isoWeekday,
  memberCapacity,
  nextSprintStart,
  sprintUpdateTouchesDates,
  teamCapacityTotal,
  validateArchiveTransition,
  validateColumnArchive,
  validateColumnSet,
  validateDaysOff,
  validateLink,
  validateParent,
  validateSprintComplete,
  validateSprintDates,
  validateSprintOverlap,
  validateSprintStart,
  validateSprintUpdate,
  wouldCreateBlocksCycle,
  type ColumnLike,
  type LinkEdge,
} from './rules.js';

function code(r: Result<unknown>): string | undefined {
  return r.ok ? undefined : r.error.code;
}

describe('parent matrix', () => {
  const types: ItemTypeName[] = ['epic', 'story', 'bug', 'spike', 'task'];
  const expected: Record<ItemTypeName, ItemTypeName[]> = {
    epic: [],
    story: ['epic'],
    bug: ['epic'],
    spike: ['epic'],
    task: ['story', 'bug', 'spike', 'epic'],
  };

  it('lists allowed parents', () => {
    for (const t of types) {
      expect([...allowedParentTypes(t)].sort()).toEqual([...expected[t]].sort());
    }
  });

  it.each(types.flatMap((c) => types.map((p) => [c, p] as const)))('%s under %s', (c, p) => {
    const r = validateParent(c, p);
    if (expected[c].includes(p)) expect(r.ok).toBe(true);
    else expect(code(r)).toBe('invalid_parent');
  });

  it('allows no parent for every type', () => {
    for (const t of types) expect(validateParent(t, null).ok).toBe(true);
  });
});

describe('isBlocked', () => {
  it('is blocked by a non-empty reason', () => {
    expect(isBlocked('waiting', [])).toBe(true);
  });
  it('ignores empty, whitespace and null reasons', () => {
    expect(isBlocked('', [])).toBe(false);
    expect(isBlocked('   ', [])).toBe(false);
    expect(isBlocked(null, [])).toBe(false);
    expect(isBlocked(undefined, [])).toBe(false);
  });
  it('is blocked by an open blocker that is not done', () => {
    expect(isBlocked(null, [{ statusGroup: 'in_progress' }])).toBe(true);
    expect(isBlocked(null, [{ statusGroup: 'parking_lot' }])).toBe(true);
  });
  it('is not blocked by an archived blocker, whatever its column', () => {
    expect(isBlocked(null, [{ statusGroup: 'todo', archived: true }])).toBe(false);
    expect(isBlocked(null, [{ statusGroup: 'todo', archived: false }])).toBe(true);
    expect(
      isBlocked(null, [{ statusGroup: 'todo', archived: true }, { statusGroup: 'review' }]),
    ).toBe(true);
    expect(isBlocked('reason', [{ statusGroup: 'done', archived: true }])).toBe(true);
  });
  it('is not blocked when every blocker is done', () => {
    expect(isBlocked(null, [{ statusGroup: 'done' }, { statusGroup: 'done' }])).toBe(false);
    expect(isBlocked(null, [{ statusGroup: 'done' }, { statusGroup: 'todo' }])).toBe(true);
  });
});

describe('links', () => {
  const blocks = (from: string, to: string): LinkEdge => ({
    fromItemId: from,
    toItemId: to,
    type: 'blocks',
  });

  it('rejects a self link', () => {
    expect(code(validateLink([], blocks('a', 'a')))).toBe('invalid_link');
  });
  it('rejects an exact duplicate', () => {
    expect(code(validateLink([blocks('a', 'b')], blocks('a', 'b')))).toBe('invalid_link');
  });
  it('allows the same pair with a different type', () => {
    const rel: LinkEdge = { fromItemId: 'a', toItemId: 'b', type: 'relates' };
    expect(validateLink([blocks('a', 'b')], rel).ok).toBe(true);
  });
  it('treats relates and duplicates as symmetric', () => {
    for (const type of ['relates', 'duplicates'] as const) {
      const link: LinkEdge = { fromItemId: 'a', toItemId: 'b', type };
      expect(code(validateLink([link], { ...link, fromItemId: 'b', toItemId: 'a' }))).toBe(
        'invalid_link',
      );
    }
  });
  it('detects direct and transitive blocks cycles', () => {
    expect(code(validateLink([blocks('a', 'b')], blocks('b', 'a')))).toBe('invalid_link');
    const chain = [blocks('a', 'b'), blocks('b', 'c'), blocks('c', 'd')];
    expect(code(validateLink(chain, blocks('d', 'a')))).toBe('invalid_link');
    expect(validateLink(chain, blocks('a', 'd')).ok).toBe(true);
    expect(validateLink(chain, blocks('d', 'e')).ok).toBe(true);
  });
  it('ignores non-blocks edges when looking for cycles', () => {
    const rel: LinkEdge = { fromItemId: 'a', toItemId: 'b', type: 'relates' };
    expect(wouldCreateBlocksCycle([rel], 'b', 'a')).toBe(false);
  });
  it('terminates on a graph with a diamond or an existing loop', () => {
    const g = [
      blocks('a', 'b'),
      blocks('a', 'c'),
      blocks('b', 'd'),
      blocks('c', 'd'),
      blocks('x', 'y'),
      blocks('y', 'x'),
    ];
    expect(wouldCreateBlocksCycle(g, 'd', 'a')).toBe(true);
    expect(wouldCreateBlocksCycle(g, 'z', 'a')).toBe(false);
  });
});

describe('archive transitions and done_at', () => {
  it('guards archive and unarchive', () => {
    expect(validateArchiveTransition(false, 'archive').ok).toBe(true);
    expect(code(validateArchiveTransition(true, 'archive'))).toBe('invalid_state');
    expect(validateArchiveTransition(true, 'unarchive').ok).toBe(true);
    expect(code(validateArchiveTransition(false, 'unarchive'))).toBe('invalid_state');
  });
  it('sets, clears or keeps done_at', () => {
    const groups: StatusGroupName[] = ['todo', 'in_progress', 'review', 'done', 'parking_lot'];
    for (const from of groups) {
      for (const to of groups) {
        let want = 'keep';
        if (from !== 'done' && to === 'done') want = 'set';
        if (from === 'done' && to !== 'done') want = 'clear';
        expect(doneAtChange(from, to)).toBe(want);
      }
    }
  });
  it('detects parking lot crossings', () => {
    expect(crossesParkingLot('todo', 'parking_lot')).toBe(true);
    expect(crossesParkingLot('parking_lot', 'review')).toBe(true);
    expect(crossesParkingLot('todo', 'review')).toBe(false);
    expect(crossesParkingLot('parking_lot', 'parking_lot')).toBe(false);
  });
});

describe('columns', () => {
  const cols: ColumnLike[] = [
    { id: 'td', statusGroup: 'todo' },
    { id: 'ip', statusGroup: 'in_progress' },
    { id: 'dn', statusGroup: 'done' },
  ];
  const archive = (id: string): ColumnLike[] =>
    cols.map((c) => (c.id === id ? { ...c, archived: true } : c));

  it('needs an active To Do and Done column', () => {
    expect(validateColumnSet(cols).ok).toBe(true);
    expect(code(validateColumnSet(cols.filter((c) => c.id !== 'td')))).toBe('invalid_state');
    expect(code(validateColumnSet(cols.filter((c) => c.id !== 'dn')))).toBe('invalid_state');
    expect(code(validateColumnSet(archive('dn')))).toBe('invalid_state');
  });
  it('archives an empty middle column', () => {
    expect(validateColumnArchive(cols, 'ip', 0).ok).toBe(true);
  });
  it('refuses to archive the last To Do or Done column', () => {
    expect(code(validateColumnArchive(cols, 'td', 0))).toBe('invalid_state');
    expect(code(validateColumnArchive(cols, 'dn', 0))).toBe('invalid_state');
  });
  it('allows archiving a To Do column when another remains', () => {
    const two: ColumnLike[] = [...cols, { id: 'td2', statusGroup: 'todo' }];
    expect(validateColumnArchive(two, 'td', 0).ok).toBe(true);
  });
  it('needs moveItemsTo when the column has items', () => {
    const r = validateColumnArchive(cols, 'ip', 3);
    expect(code(r)).toBe('invalid_state');
    expect(!r.ok && r.error.fields?.[0]?.path).toBe('moveItemsTo');
    expect(validateColumnArchive(cols, 'ip', 3, 'td').ok).toBe(true);
  });
  it('rejects a bad moveItemsTo target', () => {
    expect(code(validateColumnArchive(cols, 'ip', 3, 'ip'))).toBe('validation_failed');
    expect(code(validateColumnArchive(cols, 'ip', 3, 'nope'))).toBe('validation_failed');
    const two: ColumnLike[] = [...archive('td'), { id: 'td2', statusGroup: 'todo' }];
    expect(code(validateColumnArchive(two, 'ip', 1, 'td'))).toBe('validation_failed');
  });
  it('returns not_found for an unknown or already archived column', () => {
    expect(code(validateColumnArchive(cols, 'zz', 0))).toBe('not_found');
    expect(code(validateColumnArchive(archive('ip'), 'ip', 0))).toBe('not_found');
  });
});

describe('WIP limit', () => {
  it('has no limit when null or undefined', () => {
    expect(isOverWipLimit(100, null)).toBe(false);
    expect(isOverWipLimit(100, undefined)).toBe(false);
  });
  it('is over only when the move exceeds the limit', () => {
    expect(isOverWipLimit(4, 5)).toBe(false);
    expect(isOverWipLimit(5, 5)).toBe(true);
    expect(isOverWipLimit(6, 5)).toBe(true);
    expect(isOverWipLimit(3, 5, 3)).toBe(true);
    expect(isOverWipLimit(2, 5, 3)).toBe(false);
  });
});

describe('sprint dates and overlap', () => {
  const r = (s: string, e: string): { startDate: string; endDate: string } => ({
    startDate: s,
    endDate: e,
  });
  it('rejects an end before the start and allows a one-day sprint', () => {
    expect(code(validateSprintDates(r('2026-01-10', '2026-01-09')))).toBe('validation_failed');
    expect(validateSprintDates(r('2026-01-10', '2026-01-10')).ok).toBe(true);
    // At most 90 days, first and last day counted (2026-01-01 + 89 days = 2026-03-31).
    expect(validateSprintDates(r('2026-01-01', '2026-03-31')).ok).toBe(true);
    const long = validateSprintDates(r('2026-01-01', '2026-04-01'));
    expect(code(long)).toBe('validation_failed');
    expect(long.ok ? [] : long.error.fields?.map((f) => f.path)).toEqual(['endDate']);
    expect(code(validateSprintDates(r('2000-01-01', '2999-12-31')))).toBe('validation_failed');
  });
  it('treats touching ranges as overlapping and adjacent days as not', () => {
    expect(dateRangesOverlap(r('2026-01-01', '2026-01-14'), r('2026-01-14', '2026-01-20'))).toBe(
      true,
    );
    expect(dateRangesOverlap(r('2026-01-01', '2026-01-14'), r('2026-01-15', '2026-01-20'))).toBe(
      false,
    );
    expect(dateRangesOverlap(r('2026-01-05', '2026-01-06'), r('2026-01-01', '2026-01-31'))).toBe(
      true,
    );
  });
  const others = [
    { id: 'a', state: 'active' as const, ...r('2026-01-01', '2026-01-14') },
    { id: 'b', state: 'planned' as const, ...r('2026-01-15', '2026-01-28') },
    { id: 'c', state: 'completed' as const, ...r('2025-12-01', '2025-12-31') },
  ];
  it('rejects overlap with a planned or active sprint', () => {
    expect(code(validateSprintOverlap(others, r('2026-01-10', '2026-01-20')))).toBe(
      'validation_failed',
    );
    expect(code(validateSprintOverlap(others, r('2026-01-28', '2026-02-10')))).toBe(
      'validation_failed',
    );
  });
  it('ignores completed sprints and the excluded sprint', () => {
    expect(validateSprintOverlap(others, r('2025-12-15', '2025-12-31')).ok).toBe(true);
    expect(validateSprintOverlap(others, r('2026-01-15', '2026-01-28'), 'b').ok).toBe(true);
    expect(validateSprintOverlap(others, r('2026-01-29', '2026-02-11')).ok).toBe(true);
  });
});

describe('sprint state rules', () => {
  it('starts only a planned sprint with no other active one', () => {
    const base = { hasActiveSprint: false, itemCount: 2 };
    expect(validateSprintStart({ ...base, state: 'planned' }).ok).toBe(true);
    expect(code(validateSprintStart({ ...base, state: 'active' }))).toBe('invalid_state');
    expect(code(validateSprintStart({ ...base, state: 'completed' }))).toBe('invalid_state');
    expect(code(validateSprintStart({ ...base, state: 'planned', hasActiveSprint: true }))).toBe(
      'invalid_state',
    );
  });
  it('needs items unless allowEmpty', () => {
    const base = { state: 'planned' as const, hasActiveSprint: false, itemCount: 0 };
    expect(code(validateSprintStart(base))).toBe('validation_failed');
    expect(code(validateSprintStart({ ...base, allowEmpty: false }))).toBe('validation_failed');
    expect(validateSprintStart({ ...base, allowEmpty: true }).ok).toBe(true);
  });
  it('completes only an active sprint', () => {
    expect(validateSprintComplete('active').ok).toBe(true);
    expect(code(validateSprintComplete('planned'))).toBe('invalid_state');
    expect(code(validateSprintComplete('completed'))).toBe('invalid_state');
  });
  it('lets a completed sprint change only notes', () => {
    expect(validateSprintUpdate('completed', ['notes']).ok).toBe(true);
    expect(code(validateSprintUpdate('completed', ['notes', 'goal']))).toBe('invalid_state');
    expect(validateSprintUpdate('active', ['goal', 'endDate']).ok).toBe(true);
    expect(validateSprintUpdate('planned', ['name']).ok).toBe(true);
  });
  it('spots date changes', () => {
    expect(sprintUpdateTouchesDates(['goal'])).toBe(false);
    expect(sprintUpdateTouchesDates(['goal', 'endDate'])).toBe(true);
    expect(sprintUpdateTouchesDates(['startDate'])).toBe(true);
  });
});

describe('working days and capacity', () => {
  const weekdays = [1, 2, 3, 4, 5];
  it('computes the ISO weekday', () => {
    expect(isoWeekday('2026-01-05')).toBe(1);
    expect(isoWeekday('2026-01-11')).toBe(7);
    expect(isoWeekday('2026-01-10')).toBe(6);
  });
  it('counts working days inclusively', () => {
    const count = (s: string, e: string, d: number[]): number =>
      countWorkingDays({ startDate: s, endDate: e }, d);
    expect(count('2026-01-05', '2026-01-16', weekdays)).toBe(10);
    expect(count('2026-01-10', '2026-01-11', weekdays)).toBe(0);
    expect(count('2026-01-05', '2026-01-05', weekdays)).toBe(1);
    expect(count('2026-01-05', '2026-01-11', [1, 7])).toBe(2);
    expect(count('2026-01-06', '2026-01-05', weekdays)).toBe(0);
  });
  it('counts across a daylight-saving change', () => {
    expect(countWorkingDays({ startDate: '2026-03-23', endDate: '2026-04-03' }, weekdays)).toBe(10);
  });
  it('checks days off bounds and steps', () => {
    expect(validateDaysOff(0, 10).ok).toBe(true);
    expect(validateDaysOff(10, 10).ok).toBe(true);
    expect(validateDaysOff(2.5, 10).ok).toBe(true);
    expect(code(validateDaysOff(10.5, 10))).toBe('validation_failed');
    expect(code(validateDaysOff(-0.5, 10))).toBe('validation_failed');
    expect(code(validateDaysOff(1.3, 10))).toBe('validation_failed');
  });
  it('computes available and capacity days', () => {
    expect(availableDays(10, 2)).toBe(8);
    expect(availableDays(10, 12)).toBe(0);
    expect(capacityDays(8, 0.8)).toBe(6.4);
    expect(capacityDays(7.5, 0.7)).toBe(5.25);
    expect(capacityDays(0, 0.8)).toBe(0);
  });
  it('clamps days off to the sprint working days', () => {
    expect(clampDaysOff(4, 10)).toBe(4);
    expect(clampDaysOff(12, 10)).toBe(10);
    expect(clampDaysOff(3, 0)).toBe(0);
    expect(clampDaysOff(-1, 10)).toBe(0);
    expect(memberCapacity(3, { daysOff: 8, focusFactor: 0.8 })).toEqual({
      daysOff: 3,
      focusFactor: 0.8,
      availableDays: 0,
      capacityDays: 0,
    });
    expect(
      teamCapacityTotal(3, [
        { daysOff: 8, focusFactor: 1 },
        { daysOff: 1, focusFactor: 1 },
      ]),
    ).toEqual({ availableDays: 2, capacityDays: 2 });
  });
  it('finds the next sprint start weekday', () => {
    expect(nextSprintStart('2027-01-02', 1)).toBe('2027-01-04'); // Saturday to Monday
    expect(nextSprintStart('2027-01-04', 1)).toBe('2027-01-04'); // already Monday
    expect(nextSprintStart('2027-01-05', 1)).toBe('2027-01-11');
    expect(nextSprintStart('2027-01-05', 7)).toBe('2027-01-10');
  });
  it('avoids float drift', () => {
    expect(capacityDays(3, 0.7)).toBe(2.1);
    expect(memberCapacity(10, { daysOff: 0.5, focusFactor: 0.9 })).toEqual({
      daysOff: 0.5,
      focusFactor: 0.9,
      availableDays: 9.5,
      capacityDays: 8.55,
    });
  });
  it('totals the team', () => {
    expect(teamCapacityTotal(10, [])).toEqual({ availableDays: 0, capacityDays: 0 });
    expect(
      teamCapacityTotal(10, [
        { daysOff: 2, focusFactor: 0.8 },
        { daysOff: 0, focusFactor: 0.5 },
        { daysOff: 10, focusFactor: 1 },
      ]),
    ).toEqual({ availableDays: 18, capacityDays: 11.4 });
  });
});

describe('default sprint end', () => {
  const weekdays = [1, 2, 3, 4, 5];
  it('adds calendar days across month, year and leap boundaries', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });
  it('ends a Monday start on the Friday of the last week', () => {
    expect(defaultSprintEnd('2026-12-21', 14, weekdays)).toBe('2027-01-01');
    expect(defaultSprintEnd('2026-12-21', 7, weekdays)).toBe('2026-12-25');
    expect(defaultSprintEnd('2026-12-21', 28, weekdays)).toBe('2027-01-15');
  });
  it('rolls a weekend end back to the previous working day', () => {
    // Wednesday start: day 14 is the Tuesday, a working day, kept.
    expect(defaultSprintEnd('2026-12-23', 14, weekdays)).toBe('2027-01-05');
    // Saturday start, 7 days: raw end Friday.
    expect(defaultSprintEnd('2026-12-26', 7, weekdays)).toBe('2027-01-01');
    // Friday start, 14 days: raw end Thursday.
    expect(defaultSprintEnd('2026-12-25', 14, weekdays)).toBe('2027-01-07');
    // Saturday start, 14 days: raw end Friday.
    expect(defaultSprintEnd('2026-12-19', 14, weekdays)).toBe('2027-01-01');
  });
  it('honours other working days', () => {
    // Sunday to Thursday week (ISO 7, 1, 2, 3, 4), Monday start, 7 days: raw end Sunday, a working day.
    expect(defaultSprintEnd('2026-12-21', 7, [7, 1, 2, 3, 4])).toBe('2026-12-27');
    // Only Wednesdays work: Monday start, 14 days ends on the Wednesday of the second week.
    expect(defaultSprintEnd('2026-12-21', 14, [3])).toBe('2026-12-30');
  });
  it('keeps the raw end when no day works', () => {
    expect(defaultSprintEnd('2026-12-21', 7, [])).toBe('2026-12-27');
  });
});

describe('sprint accounting predicates', () => {
  const groups: StatusGroupName[] = ['todo', 'in_progress', 'review', 'done', 'parking_lot'];
  it('commits every group but Parking Lot and Done', () => {
    expect(groups.filter((g) => isCommitted(g))).toEqual(['todo', 'in_progress', 'review']);
  });
  it('counts a committed Done item whatever its done_at says', () => {
    const start = new Date('2027-01-05T10:00:00Z');
    expect(countsAsCompleted({ committed: true, doneAt: start }, start)).toBe(true);
    expect(countsAsCompleted({ committed: true, doneAt: null }, start)).toBe(true);
    expect(
      countsAsCompleted({ committed: true, doneAt: new Date('2027-01-06T10:00:00Z') }, start),
    ).toBe(true);
  });
  it('counts an uncommitted item only when it finished strictly after the start', () => {
    const start = new Date('2027-01-05T10:00:00Z');
    expect(countsAsCompleted({ committed: false, doneAt: start }, start)).toBe(false);
    expect(
      countsAsCompleted({ committed: false, doneAt: new Date('2027-01-04T10:00:00Z') }, start),
    ).toBe(false);
    expect(countsAsCompleted({ committed: false, doneAt: null }, start)).toBe(false);
    expect(
      countsAsCompleted({ committed: false, doneAt: new Date('2027-01-05T10:00:00.001Z') }, start),
    ).toBe(true);
  });
});
