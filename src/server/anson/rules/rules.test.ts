import { countWorkingDays } from '../../domain/rules';
import { isWorkingDate, staleCutoff } from '../../domain/working-time';
import {
  blockedFindings,
  evaluateRules,
  isLastWorkingDay,
  isMidpointWorkingDay,
  missingEstimateFindings,
  sprintDayFacts,
  staleFindings,
  wipFindings,
} from './index';
import type { RuleBoard, RuleColumn, RuleEvent, RuleItem, RuleSprint, RuleState } from './index';

const MON_FRI = [1, 2, 3, 4, 5];
const UTC_BOARD: RuleBoard = { timeZone: 'UTC', workingDays: MON_FRI, staleDays: 3 };

const TODO: RuleColumn = { id: 'c-todo', statusGroup: 'todo', wipLimit: null, archived: false };
const DOING: RuleColumn = {
  id: 'c-doing',
  statusGroup: 'in_progress',
  wipLimit: null,
  archived: false,
};
const REVIEW: RuleColumn = {
  id: 'c-review',
  statusGroup: 'review',
  wipLimit: null,
  archived: false,
};
const DONE: RuleColumn = { id: 'c-done', statusGroup: 'done', wipLimit: null, archived: false };

const item = (id: string, over: Partial<RuleItem> = {}): RuleItem => ({
  id,
  type: 'story',
  columnId: DOING.id,
  points: 3,
  blockedReason: null,
  blockers: [],
  sprintId: null,
  archived: false,
  createdAt: new Date('2026-07-01T00:00:00Z'),
  ...over,
});
const ev = (itemId: string, at: string): RuleEvent => ({ itemId, at: new Date(at) });

function state(over: Partial<RuleState> = {}): RuleState {
  return {
    board: UTC_BOARD,
    columns: [TODO, DOING, REVIEW, DONE],
    items: [],
    events: [],
    sprints: [],
    ...over,
  };
}

const ids = (findings: { itemIds: string[] }[]): string[] => findings.flatMap((f) => f.itemIds);

describe('staleCutoff in the board zone', () => {
  it('skips the weekend: Monday minus 3 working days is the Wednesday before', () => {
    expect(staleCutoff(new Date('2026-08-10T10:00:00Z'), 3, MON_FRI).toISOString()).toBe(
      '2026-08-05T10:00:00.000Z',
    );
  });

  it('keeps the local time of day across a daylight-saving change', () => {
    // 2026-11-02 10:00 PST (18:00Z) minus 3 working days is Wed 10-28 10:00 PDT (17:00Z).
    expect(
      staleCutoff(
        new Date('2026-11-02T18:00:00Z'),
        3,
        MON_FRI,
        'America/Los_Angeles',
      ).toISOString(),
    ).toBe('2026-10-28T17:00:00.000Z');
  });

  it('reads the weekday in the zone: the same instant is Monday in Auckland, Sunday in Los Angeles', () => {
    const now = new Date('2026-08-09T23:30:00Z');
    expect(staleCutoff(now, 1, MON_FRI, 'Pacific/Auckland').toISOString()).toBe(
      '2026-08-06T23:30:00.000Z',
    );
    expect(staleCutoff(now, 1, MON_FRI, 'America/Los_Angeles').toISOString()).toBe(
      '2026-08-07T23:30:00.000Z',
    );
  });

  it('keeps the local time across spring-forward in Los Angeles', () => {
    // Mon 2026-03-09 10:30 PDT (17:30Z), 3 working days back: Wed 03-04 10:30 PST (18:30Z).
    expect(
      staleCutoff(
        new Date('2026-03-09T17:30:00Z'),
        3,
        MON_FRI,
        'America/Los_Angeles',
      ).toISOString(),
    ).toBe('2026-03-04T18:30:00.000Z');
  });

  it('keeps the local time across both Auckland changes', () => {
    // Mon 2026-04-06 10:00 NZST (+12) back to Wed 04-01 10:00 NZDT (+13).
    expect(
      staleCutoff(new Date('2026-04-05T22:00:00Z'), 3, MON_FRI, 'Pacific/Auckland').toISOString(),
    ).toBe('2026-03-31T21:00:00.000Z');
    // Mon 2026-09-28 10:00 NZDT back to Fri 09-25 10:00 NZST.
    expect(
      staleCutoff(new Date('2026-09-27T21:00:00Z'), 1, MON_FRI, 'Pacific/Auckland').toISOString(),
    ).toBe('2026-09-24T22:00:00.000Z');
  });

  it('keeps milliseconds and handles a zone that is not valid as UTC', () => {
    expect(
      staleCutoff(new Date('2026-08-05T10:00:00.123Z'), 1, MON_FRI, 'Nope/Zone').toISOString(),
    ).toBe('2026-08-04T10:00:00.123Z');
  });
});

describe('stale rule', () => {
  const now = new Date('2026-08-06T10:00:00Z'); // Thursday; 3 working days back is Monday 10:00

  it('flags work in progress or review with no event for stale_days working days', () => {
    const s = state({
      items: [
        item('old', { columnId: DOING.id }),
        item('fresh', { columnId: DOING.id }),
        item('rev', { columnId: REVIEW.id }),
      ],
      events: [
        ev('old', '2026-08-03T09:00:00Z'),
        ev('fresh', '2026-08-03T11:00:00Z'),
        ev('rev', '2026-07-20T09:00:00Z'),
      ],
    });
    expect(ids(staleFindings(s, now)).sort()).toEqual(['old', 'rev']);
  });

  it('skips todo, done and archived items and uses creation when there is no event', () => {
    const s = state({
      items: [
        item('todo', { columnId: TODO.id }),
        item('done', { columnId: DONE.id }),
        item('gone', { archived: true }),
        item('new-no-events', { createdAt: new Date('2026-08-05T09:00:00Z') }),
        item('old-no-events', { createdAt: new Date('2026-07-01T09:00:00Z') }),
      ],
    });
    expect(ids(staleFindings(s, now))).toEqual(['old-no-events']);
  });

  it('does not count weekend days: on Monday an item moved on Thursday is not stale at 3 days', () => {
    const monday = new Date('2026-08-10T10:00:00Z');
    const s = state({
      items: [item('thu'), item('tue')],
      events: [ev('thu', '2026-08-06T09:00:00Z'), ev('tue', '2026-08-04T09:00:00Z')],
    });
    expect(ids(staleFindings(s, monday))).toEqual(['tue']);
  });

  it('judges a board by its own zone: Auckland and Los Angeles around midnight UTC', () => {
    const at = new Date('2026-08-09T23:30:00Z');
    const base = {
      items: [item('a')],
      events: [ev('a', '2026-08-07T05:00:00Z')],
    };
    const auckland = state({
      ...base,
      board: { timeZone: 'Pacific/Auckland', workingDays: MON_FRI, staleDays: 1 },
    });
    const la = state({
      ...base,
      board: { timeZone: 'America/Los_Angeles', workingDays: MON_FRI, staleDays: 1 },
    });
    expect(staleFindings(auckland, at)).toHaveLength(0);
    expect(ids(staleFindings(la, at))).toEqual(['a']);
  });

  it('reads status by column id, which a rename cannot touch (a rule never sees a name)', () => {
    // The history moved the item todo -> doing -> review; only ids matter, never names.
    const s = state({
      items: [item('x', { columnId: REVIEW.id })],
      events: [ev('x', '2026-07-20T09:00:00Z'), ev('x', '2026-07-21T09:00:00Z')],
    });
    const found = staleFindings(s, now);
    expect(found).toHaveLength(1);
    expect(found[0]?.details).toMatchObject({ columnId: 'c-review', statusGroup: 'review' });
    // A column the board no longer has is not a status the rule can name.
    expect(staleFindings(state({ ...s, columns: [TODO, DONE] }), now)).toHaveLength(0);
  });

  it('measures from the last event even when the item was created after it', () => {
    const s = state({
      items: [item('x', { createdAt: new Date('2026-08-06T09:00:00Z') })],
      events: [ev('x', '2026-07-20T09:00:00Z')],
    });
    expect(ids(staleFindings(s, now))).toEqual(['x']);
  });

  it('has a fingerprint that is stable across runs and changes with the column', () => {
    const s = state({ items: [item('x')], events: [ev('x', '2026-07-20T09:00:00Z')] });
    const a = staleFindings(s, now)[0]?.fingerprint;
    const later = staleFindings(s, new Date('2026-08-07T15:00:00Z'))[0]?.fingerprint;
    expect(a).toBe(later);
    const moved = staleFindings(
      state({ items: [item('x', { columnId: REVIEW.id })], events: s.events }),
      now,
    )[0]?.fingerprint;
    expect(moved).not.toBe(a);
  });
});

describe('WIP rule', () => {
  const limited = (limit: number | null, archived = false): RuleColumn => ({
    ...DOING,
    wipLimit: limit,
    archived,
  });
  const three = [item('a'), item('b'), item('c')];

  it('is silent at exactly the limit and flags limit + 1', () => {
    expect(wipFindings(state({ columns: [limited(3)], items: three }))).toHaveLength(0);
    const found = wipFindings(state({ columns: [limited(2)], items: three }));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: 'wip_breach',
      itemIds: ['a', 'b', 'c'],
      details: { columnId: 'c-doing', limit: 2, count: 3 },
    });
  });

  it('ignores columns without a limit, archived columns and archived items', () => {
    expect(wipFindings(state({ columns: [limited(null)], items: three }))).toHaveLength(0);
    expect(wipFindings(state({ columns: [limited(1, true)], items: three }))).toHaveLength(0);
    const withArchived = [item('a'), item('b', { archived: true })];
    expect(wipFindings(state({ columns: [limited(1)], items: withArchived }))).toHaveLength(0);
  });

  it('keeps the fingerprint when the count changes and changes it with the limit', () => {
    const two = wipFindings(state({ columns: [limited(1)], items: three.slice(0, 2) }))[0];
    const all = wipFindings(state({ columns: [limited(1)], items: three }))[0];
    const raised = wipFindings(state({ columns: [limited(2)], items: three }))[0];
    expect(two?.fingerprint).toBe(all?.fingerprint);
    expect(raised?.fingerprint).not.toBe(all?.fingerprint);
  });
});

describe('missing estimate rule', () => {
  const sprints: RuleSprint[] = [
    { id: 's-active', state: 'active', startDate: '2026-08-03', endDate: '2026-08-14' },
    { id: 's-planned', state: 'planned', startDate: '2026-08-17', endDate: '2026-08-28' },
  ];

  it('flags only committed items: in the active sprint, not done, estimable type, no points', () => {
    const s = state({
      sprints,
      items: [
        item('hit', { points: null, sprintId: 's-active', columnId: TODO.id }),
        item('hit-bug', { points: null, sprintId: 's-active', type: 'bug' }),
        item('backlog', { points: null }),
        item('planned', { points: null, sprintId: 's-planned' }),
        item('done', { points: null, sprintId: 's-active', columnId: DONE.id }),
        item('task', { points: null, sprintId: 's-active', type: 'task' }),
        item('epic', { points: null, sprintId: 's-active', type: 'epic' }),
        item('zero', { points: 0, sprintId: 's-active' }),
        item('archived', { points: null, sprintId: 's-active', archived: true }),
      ],
    });
    expect(ids(missingEstimateFindings(s))).toEqual(['hit', 'hit-bug']);
  });

  it('has the same fingerprint every run and none for another item', () => {
    const s = state({ sprints, items: [item('x', { points: null, sprintId: 's-active' })] });
    expect(missingEstimateFindings(s)[0]?.fingerprint).toBe(
      missingEstimateFindings(s)[0]?.fingerprint,
    );
    const other = state({ sprints, items: [item('y', { points: null, sprintId: 's-active' })] });
    expect(missingEstimateFindings(other)[0]?.fingerprint).not.toBe(
      missingEstimateFindings(s)[0]?.fingerprint,
    );
  });
});

describe('blocked rule', () => {
  it('flags a reason and an open blocker, not a blank reason, a done or archived blocker', () => {
    const s = state({
      items: [
        item('reason', { blockedReason: 'waiting on legal' }),
        item('link', { blockers: [{ statusGroup: 'in_progress' }] }),
        item('blank', { blockedReason: '  ' }),
        item('done-blocker', { blockers: [{ statusGroup: 'done' }] }),
        item('archived-blocker', { blockers: [{ statusGroup: 'todo', archived: true }] }),
        item('finished', { columnId: DONE.id, blockedReason: 'old' }),
        item('gone', { archived: true, blockedReason: 'x' }),
      ],
    });
    const found = blockedFindings(s);
    expect(ids(found)).toEqual(['reason', 'link']);
    expect(found[0]?.details).toMatchObject({ hasReason: true, openBlockers: 0 });
    expect(found[1]?.details).toMatchObject({ hasReason: false, openBlockers: 1 });
  });

  it('carries no free text in a finding', () => {
    const s = state({ items: [item('r', { blockedReason: 'SECRET-REASON-TEXT' })] });
    expect(JSON.stringify(blockedFindings(s))).not.toContain('SECRET');
  });
});

describe('evaluateRules', () => {
  it('returns every kind in a stable order that does not depend on input order', () => {
    const items = [
      item('a', { blockedReason: 'x' }),
      item('b', { points: null, sprintId: 's' }),
      item('c'),
    ];
    const common = {
      columns: [{ ...DOING, wipLimit: 1 }, TODO, DONE],
      sprints: [
        { id: 's', state: 'active' as const, startDate: '2026-08-03', endDate: '2026-08-14' },
      ],
      events: [ev('c', '2026-07-01T00:00:00Z')],
    };
    const now = new Date('2026-08-06T10:00:00Z');
    const one = evaluateRules(state({ ...common, items }), now);
    const two = evaluateRules(state({ ...common, items: [...items].reverse() }), now);
    expect(one.map((f) => f.fingerprint)).toEqual(two.map((f) => f.fingerprint));
    expect(new Set(one.map((f) => f.kind))).toEqual(
      new Set(['stale_item', 'wip_breach', 'missing_estimate', 'blocked_item']),
    );
  });
});

describe('scheduled-trigger helper', () => {
  const sprint = (start: string, end: string, st: RuleSprint['state'] = 'active'): RuleSprint => ({
    id: 's',
    state: st,
    startDate: start,
    endDate: end,
  });
  const at = (iso: string): Date => new Date(`${iso}T12:00:00Z`);
  const midpoints = (sp: RuleSprint, from: string, to: string, board = UTC_BOARD): string[] => {
    const out: string[] = [];
    for (
      let t = Date.parse(`${from}T00:00:00Z`);
      t <= Date.parse(`${to}T00:00:00Z`);
      t += 86_400_000
    ) {
      const d = new Date(t).toISOString().slice(0, 10);
      if (isMidpointWorkingDay(at(d), board, sp)) out.push(d);
    }
    return out;
  };

  it('picks working day ceil(N/2) for a ten-day sprint (the 5th, Friday of week one)', () => {
    expect(midpoints(sprint('2026-08-03', '2026-08-14'), '2026-08-01', '2026-08-20')).toEqual([
      '2026-08-07',
    ]);
  });

  it('picks the exact middle for an odd count (nine days: the 5th)', () => {
    // Mon 08-03 to Fri 08-14 minus the second Friday: Mon-Thu end date, 9 working days.
    const sp = sprint('2026-08-03', '2026-08-13');
    expect(sprintDayFacts(at('2026-08-13'), UTC_BOARD, sp).totalWorkingDays).toBe(9);
    expect(midpoints(sp, '2026-08-01', '2026-08-20')).toEqual(['2026-08-07']);
  });

  it('picks the 3rd day of a five-day sprint and the 2nd of a three-day one', () => {
    expect(midpoints(sprint('2026-08-03', '2026-08-07'), '2026-08-01', '2026-08-10')).toEqual([
      '2026-08-05',
    ]);
    expect(midpoints(sprint('2026-08-03', '2026-08-05'), '2026-08-01', '2026-08-10')).toEqual([
      '2026-08-04',
    ]);
  });

  it('skips weekends inside the sprint when counting', () => {
    // Wed 08-05 to Tue 08-18 holds 10 working days (two weekends skipped): the 5th is Tue 08-11.
    expect(midpoints(sprint('2026-08-05', '2026-08-18'), '2026-08-01', '2026-08-20')).toEqual([
      '2026-08-11',
    ]);
  });

  it('knows the last working day, and a weekend end date means the Friday', () => {
    const sp = sprint('2026-08-03', '2026-08-14');
    expect(isLastWorkingDay(at('2026-08-14'), UTC_BOARD, sp)).toBe(true);
    expect(isLastWorkingDay(at('2026-08-13'), UTC_BOARD, sp)).toBe(false);
    const weekendEnd = sprint('2026-08-03', '2026-08-16');
    expect(isLastWorkingDay(at('2026-08-14'), UTC_BOARD, weekendEnd)).toBe(true);
    expect(isLastWorkingDay(at('2026-08-15'), UTC_BOARD, weekendEnd)).toBe(false);
    expect(isLastWorkingDay(at('2026-08-16'), UTC_BOARD, weekendEnd)).toBe(false);
  });

  it('is never a trigger day on a weekend, outside the sprint, or for a sprint that is not active', () => {
    const sp = sprint('2026-08-03', '2026-08-14');
    expect(isMidpointWorkingDay(at('2026-08-08'), UTC_BOARD, sp)).toBe(false);
    expect(isLastWorkingDay(at('2026-08-21'), UTC_BOARD, sp)).toBe(false);
    const planned = sprint('2026-08-03', '2026-08-14', 'planned');
    expect(isMidpointWorkingDay(at('2026-08-07'), UTC_BOARD, planned)).toBe(false);
    expect(isLastWorkingDay(at('2026-08-14'), UTC_BOARD, planned)).toBe(false);
  });

  it('reads today in the board zone', () => {
    const sp = sprint('2026-08-03', '2026-08-14');
    const instant = new Date('2026-08-13T23:30:00Z'); // Friday 11:30 in Auckland, Thursday in UTC
    const auckland: RuleBoard = { ...UTC_BOARD, timeZone: 'Pacific/Auckland' };
    expect(isLastWorkingDay(instant, auckland, sp)).toBe(true);
    expect(isLastWorkingDay(instant, UTC_BOARD, sp)).toBe(false);
    const la: RuleBoard = { ...UTC_BOARD, timeZone: 'America/Los_Angeles' };
    expect(sprintDayFacts(instant, la, sp).today).toBe('2026-08-13');
  });
});

describe('trigger edge cases', () => {
  const sp = (start: string, end: string): RuleSprint => ({
    id: 's',
    state: 'active',
    startDate: start,
    endDate: end,
  });
  const noon = (d: string): Date => new Date(`${d}T12:00:00Z`);

  it('a one-day sprint has its midpoint and last day on that day', () => {
    const one = sp('2026-08-05', '2026-08-05');
    expect(isMidpointWorkingDay(noon('2026-08-05'), UTC_BOARD, one)).toBe(true);
    expect(isLastWorkingDay(noon('2026-08-05'), UTC_BOARD, one)).toBe(true);
    expect(isLastWorkingDay(noon('2026-08-06'), UTC_BOARD, one)).toBe(false);
  });

  it('a sprint with no working day falls back to its end date, and never has a midpoint', () => {
    const weekend = sp('2026-08-08', '2026-08-09');
    expect(isLastWorkingDay(noon('2026-08-09'), UTC_BOARD, weekend)).toBe(true);
    expect(isLastWorkingDay(noon('2026-08-08'), UTC_BOARD, weekend)).toBe(false);
    expect(isMidpointWorkingDay(noon('2026-08-08'), UTC_BOARD, weekend)).toBe(false);
    const none: RuleBoard = { ...UTC_BOARD, workingDays: [] };
    expect(isLastWorkingDay(noon('2026-08-14'), none, sp('2026-08-03', '2026-08-14'))).toBe(true);
    expect(isMidpointWorkingDay(noon('2026-08-07'), none, sp('2026-08-03', '2026-08-14'))).toBe(
      false,
    );
  });

  it('a sprint that starts after it ends has no midpoint', () => {
    const backwards = sp('2026-08-10', '2026-08-05');
    expect(sprintDayFacts(noon('2026-08-07'), UTC_BOARD, backwards).totalWorkingDays).toBe(0);
    expect(isMidpointWorkingDay(noon('2026-08-07'), UTC_BOARD, backwards)).toBe(false);
  });

  it('a Sunday to Thursday week counts its own working days', () => {
    const board: RuleBoard = { ...UTC_BOARD, workingDays: [7, 1, 2, 3, 4] };
    const sprint = sp('2026-08-02', '2026-08-13');
    expect(sprintDayFacts(noon('2026-08-13'), board, sprint).totalWorkingDays).toBe(10);
    expect(isMidpointWorkingDay(noon('2026-08-06'), board, sprint)).toBe(true);
    expect(isMidpointWorkingDay(noon('2026-08-07'), board, sprint)).toBe(false);
    expect(isLastWorkingDay(noon('2026-08-13'), board, sprint)).toBe(true);
  });

  it('a sprint that overruns its end date has no trigger day', () => {
    expect(isLastWorkingDay(noon('2026-08-17'), UTC_BOARD, sp('2026-08-03', '2026-08-14'))).toBe(
      false,
    );
  });

  it('a sprint spanning daylight saving still triggers on one local day', () => {
    const la: RuleBoard = { ...UTC_BOARD, timeZone: 'America/Los_Angeles' };
    const sprint = sp('2026-10-26', '2026-11-06');
    expect(isMidpointWorkingDay(new Date('2026-10-30T17:00:00Z'), la, sprint)).toBe(true);
    expect(isMidpointWorkingDay(new Date('2026-10-31T08:00:00Z'), la, sprint)).toBe(false);
    expect(isLastWorkingDay(new Date('2026-11-06T18:00:00Z'), la, sprint)).toBe(true);
    // 20:00 PST on the 6th is already the 7th in UTC, still the last day for the board.
    expect(isLastWorkingDay(new Date('2026-11-07T03:00:00Z'), la, sprint)).toBe(true);
    expect(isLastWorkingDay(new Date('2026-11-07T08:30:00Z'), la, sprint)).toBe(false);
  });

  it('isWorkingDate and countWorkingDays agree that an empty list has no working day', () => {
    expect(isWorkingDate('2026-08-05', [])).toBe(false);
    expect(countWorkingDays({ startDate: '2026-08-05', endDate: '2026-08-05' }, [])).toBe(0);
  });
});

describe('purity', () => {
  it('has no database, model or clock access in the pure files', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require('node:fs') as typeof import('node:fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require('node:path') as typeof import('node:path');
    const dir = path.join(process.cwd(), 'src/server/anson/rules');
    const pure = ['stale', 'wip', 'estimates', 'blocked', 'triggers', 'index'];
    expect(
      fs.readFileSync(path.join(process.cwd(), 'src/server/domain/working-time.ts'), 'utf8'),
    ).not.toMatch(/Date\.now\(|new Date\(\)|Math\.random/);
    for (const name of pure) {
      const text = fs.readFileSync(path.join(dir, `${name}.ts`), 'utf8');
      expect(text).not.toMatch(
        /Date\.now\(|new Date\(\)|Math\.random|providers|\.query\(|from '\.\.\/\.\.\/db/,
      );
    }
  });
});
