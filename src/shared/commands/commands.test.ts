import {
  Criterion,
  DEFAULT_BOARD_COLUMNS,
  DEFAULT_BOARD_SETTINGS,
  Label,
  Points,
  Position,
  boardArchiveInput,
  boardCreateInput,
  boardUpdateInput,
  columnArchiveInput,
  columnCreateInput,
  columnUpdateInput,
  isValidTimezone,
  commentAddInput,
  commentEditInput,
  itemAssignInput,
  itemCreateInput,
  itemLinkInput,
  itemMoveInput,
  itemRankInput,
  itemSetSprintInput,
  itemToggleCriterionInput,
  itemUpdateInput,
  memberAddInput,
  multilineText,
  parseInput,
  rankRebalanceInput,
  sprintCompleteInput,
  sprintCreateInput,
  sprintSetCapacityInput,
  sprintStartInput,
  sprintUpdateInput,
  trimmedMultilineText,
  undoEventInput,
  undoRunInput,
} from './index.js';

const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function valid(schema: Parameters<typeof parseInput>[0], input: unknown): boolean {
  return parseInput(schema, input).ok;
}

function fieldPaths(schema: Parameters<typeof parseInput>[0], input: unknown): string[] {
  const r = parseInput(schema, input);
  if (r.ok) return [];
  expect(r.error.code).toBe('validation_failed');
  return (r.error.fields ?? []).map((f) => f.path);
}

describe('common shapes', () => {
  it('accepts only the points scale and null', () => {
    for (const p of [0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40, null]) {
      expect(Points.safeParse(p).success).toBe(true);
    }
    for (const p of [4, -1, 41, 0.25, '5']) expect(Points.safeParse(p).success).toBe(false);
  });

  it('checks label characters and length', () => {
    expect(Label.safeParse('a_b-c.d:e1').success).toBe(true);
    expect(Label.safeParse('x'.repeat(30)).success).toBe(true);
    expect(Label.safeParse('x'.repeat(31)).success).toBe(false);
    expect(Label.safeParse('').success).toBe(false);
    expect(Label.safeParse('has space').success).toBe(false);
  });

  it('leaves criterion done unset when omitted (the command decides) and bounds text', () => {
    expect(Criterion.parse({ text: 'a' })).toEqual({ text: 'a' });
    expect(Criterion.parse({ text: 'a', done: true })).toEqual({ text: 'a', done: true });
    expect(Criterion.safeParse({ text: '' }).success).toBe(false);
    expect(Criterion.safeParse({ text: 'x'.repeat(300) }).success).toBe(true);
    expect(Criterion.safeParse({ text: 'x'.repeat(301) }).success).toBe(false);
  });

  it('requires exactly one position anchor', () => {
    expect(Position.safeParse({ afterItemId: id(1) }).success).toBe(true);
    expect(Position.safeParse({ beforeItemId: id(1) }).success).toBe(true);
    expect(Position.safeParse({}).success).toBe(false);
    expect(Position.safeParse({ afterItemId: id(1), beforeItemId: id(2) }).success).toBe(false);
    expect(Position.safeParse({ afterItemId: id(1), top: true }).success).toBe(false);
  });

  it('refuses an empty position in item.rank, item.move and item.create', () => {
    const ref = { itemId: id(1), expectedVersion: 1 };
    expect(valid(itemRankInput, { ...ref, position: {} })).toBe(false);
    expect(valid(itemRankInput, { ...ref, position: { beforeItemId: id(2) } })).toBe(true);
    expect(valid(itemMoveInput, { ...ref, columnId: id(3), position: {} })).toBe(false);
    expect(valid(itemCreateInput, { type: 'story', title: 'T', position: {} })).toBe(false);
  });

  it('validates rank.rebalance, undo.event and undo.run', () => {
    expect(valid(rankRebalanceInput, {})).toBe(true);
    expect(valid(rankRebalanceInput, { boardId: id(1) })).toBe(false);
    expect(valid(undoEventInput, { eventId: 12 })).toBe(true);
    expect(valid(undoEventInput, { eventId: 0 })).toBe(false);
    expect(valid(undoEventInput, { eventId: 1.5 })).toBe(false);
    expect(valid(undoEventInput, {})).toBe(false);
    expect(valid(undoRunInput, { runId: id(1) })).toBe(true);
    expect(valid(undoRunInput, { runId: 'x' })).toBe(false);
  });
});

describe('item schemas', () => {
  it('accepts a minimal and a full item.create', () => {
    expect(valid(itemCreateInput, { type: 'story', title: 'T' })).toBe(true);
    expect(
      valid(itemCreateInput, {
        type: 'task',
        title: 'T',
        description: 'd',
        parentId: id(1),
        points: 3,
        priority: 'high',
        assigneeId: id(2),
        labels: ['a'],
        criteria: [{ text: 'c' }],
        sprintId: id(3),
        columnId: id(4),
        position: { beforeItemId: id(5) },
      }),
    ).toBe(true);
  });

  it('enforces title, description, labels and criteria bounds', () => {
    const base = { type: 'bug', title: 'T' };
    expect(valid(itemCreateInput, { ...base, title: '' })).toBe(false);
    expect(valid(itemCreateInput, { ...base, title: 'x'.repeat(200) })).toBe(true);
    expect(valid(itemCreateInput, { ...base, title: 'x'.repeat(201) })).toBe(false);
    expect(valid(itemCreateInput, { ...base, description: 'x'.repeat(20000) })).toBe(true);
    expect(valid(itemCreateInput, { ...base, description: 'x'.repeat(20001) })).toBe(false);
    const labels = (n: number): string[] => Array.from({ length: n }, (_, i) => `l${i}`);
    expect(valid(itemCreateInput, { ...base, labels: labels(10) })).toBe(true);
    expect(valid(itemCreateInput, { ...base, labels: labels(11) })).toBe(false);
    const crit = (n: number): { text: string }[] =>
      Array.from({ length: n }, () => ({ text: 'c' }));
    expect(valid(itemCreateInput, { ...base, criteria: crit(30) })).toBe(true);
    expect(valid(itemCreateInput, { ...base, criteria: crit(31) })).toBe(false);
  });

  it('rejects an unknown type, priority and non-uuid ids', () => {
    expect(valid(itemCreateInput, { type: 'feature', title: 'T' })).toBe(false);
    expect(valid(itemCreateInput, { type: 'bug', title: 'T', priority: 'urgent' })).toBe(false);
    expect(valid(itemCreateInput, { type: 'bug', title: 'T', parentId: 'x' })).toBe(false);
  });

  it('names an unknown key in fields[].path', () => {
    expect(fieldPaths(itemCreateInput, { type: 'bug', title: 'T', foo: 1 })).toEqual(['foo']);
    expect(
      fieldPaths(itemUpdateInput, {
        itemId: id(1),
        expectedVersion: 1,
        changes: { title: 'x', bar: 1 },
      }),
    ).toEqual(['changes.bar']);
    expect(
      fieldPaths(itemCreateInput, { type: 'bug', title: 'T', criteria: [{ text: 'a', zzz: 1 }] }),
    ).toEqual(['criteria.0.zzz']);
  });

  it('requires at least one change in item.update', () => {
    const ref = { itemId: id(1), expectedVersion: 2 };
    expect(valid(itemUpdateInput, { ...ref, changes: {} })).toBe(false);
    expect(valid(itemUpdateInput, { ...ref, changes: { blockedReason: null } })).toBe(true);
    expect(valid(itemUpdateInput, { ...ref, changes: { parentId: null } })).toBe(true);
    expect(valid(itemUpdateInput, { ...ref, changes: { points: null } })).toBe(true);
    expect(valid(itemUpdateInput, { ...ref, changes: { priority: 'low' } })).toBe(true);
  });

  it('requires a positive integer expectedVersion', () => {
    const base = { itemId: id(1), changes: { title: 'x' } };
    expect(valid(itemUpdateInput, { ...base, expectedVersion: 0 })).toBe(false);
    expect(valid(itemUpdateInput, { ...base, expectedVersion: 1.5 })).toBe(false);
    expect(valid(itemUpdateInput, base)).toBe(false);
  });

  it('validates the other item commands', () => {
    const ref = { itemId: id(1), expectedVersion: 1 };
    expect(valid(itemToggleCriterionInput, { ...ref, criterionId: id(2), done: true })).toBe(true);
    expect(valid(itemToggleCriterionInput, { ...ref, criterionId: id(2) })).toBe(false);
    expect(valid(itemAssignInput, { ...ref, assigneeId: null })).toBe(true);
    expect(valid(itemAssignInput, ref)).toBe(false);
    expect(valid(itemMoveInput, { ...ref, columnId: id(3) })).toBe(true);
    expect(valid(itemMoveInput, ref)).toBe(false);
    expect(valid(itemRankInput, { ...ref, position: { afterItemId: id(2) } })).toBe(true);
    expect(valid(itemRankInput, ref)).toBe(false);
    expect(valid(itemSetSprintInput, { ...ref, sprintId: null })).toBe(true);
    expect(valid(itemLinkInput, { fromItemId: id(1), toItemId: id(2), type: 'blocks' })).toBe(true);
    expect(valid(itemLinkInput, { fromItemId: id(1), toItemId: id(2), type: 'causes' })).toBe(
      false,
    );
  });

  it('bounds comment bodies', () => {
    expect(valid(commentAddInput, { itemId: id(1), body: '' })).toBe(false);
    expect(valid(commentAddInput, { itemId: id(1), body: 'x'.repeat(5000) })).toBe(true);
    expect(valid(commentAddInput, { itemId: id(1), body: 'x'.repeat(5001) })).toBe(false);
    expect(valid(commentEditInput, { commentId: id(1), expectedVersion: 1, body: 'b' })).toBe(true);
  });
});

describe('sprint schemas', () => {
  it('validates dates as real calendar dates', () => {
    const base = { startDate: '2026-02-28', endDate: '2026-03-13' };
    expect(valid(sprintCreateInput, base)).toBe(true);
    expect(valid(sprintCreateInput, { ...base, startDate: '2026-02-30' })).toBe(false);
    expect(valid(sprintCreateInput, { ...base, endDate: '2026-3-1' })).toBe(false);
    // The end date is optional (the command fills it), the start date is not.
    expect(valid(sprintCreateInput, { startDate: '2026-01-01' })).toBe(true);
    expect(valid(sprintCreateInput, { endDate: '2026-01-14' })).toBe(false);
  });

  it('keeps sprint dates in the years 2000 to 2999', () => {
    const create = (startDate: string, endDate?: string) =>
      valid(sprintCreateInput, endDate === undefined ? { startDate } : { startDate, endDate });
    expect(create('2000-01-01', '2000-01-14')).toBe(true);
    expect(create('2999-12-18', '2999-12-31')).toBe(true);
    expect(create('1999-12-31', '2000-01-14')).toBe(false);
    expect(create('2999-12-31', '3000-01-01')).toBe(false);
    expect(create('3000-01-01')).toBe(false);
    expect(create('0100-01-01')).toBe(false);
    expect(create('9999-12-25')).toBe(false);
    const update = (change: Record<string, string>) =>
      valid(sprintUpdateInput, {
        sprintId: '8f0c3c1e-5d1a-4a53-9a0e-1c1d9c6b8f10',
        expectedVersion: 1,
        ...change,
      });
    expect(update({ startDate: '2000-01-01' })).toBe(true);
    expect(update({ endDate: '2999-12-31' })).toBe(true);
    expect(update({ startDate: '1999-12-31' })).toBe(false);
    expect(update({ endDate: '3000-01-01' })).toBe(false);
  });

  it('caps the goal at 300 characters', () => {
    const base = { startDate: '2026-01-01', endDate: '2026-01-14' };
    expect(valid(sprintCreateInput, { ...base, goal: 'x'.repeat(300) })).toBe(true);
    expect(valid(sprintCreateInput, { ...base, goal: 'x'.repeat(301) })).toBe(false);
  });

  it('requires a change in sprint.update and rejects unknown keys', () => {
    const ref = { sprintId: id(1), expectedVersion: 1 };
    expect(valid(sprintUpdateInput, ref)).toBe(false);
    expect(valid(sprintUpdateInput, { ...ref, notes: 'n' })).toBe(true);
    expect(fieldPaths(sprintUpdateInput, { ...ref, notes: 'n', state: 'active' })).toEqual([
      'state',
    ]);
  });

  it('validates start and complete', () => {
    const ref = { sprintId: id(1), expectedVersion: 1 };
    expect(valid(sprintStartInput, { ...ref, allowEmpty: true })).toBe(true);
    expect(valid(sprintStartInput, { ...ref, allowEmpty: 'yes' })).toBe(false);
    expect(
      valid(sprintCompleteInput, {
        ...ref,
        carryOver: [
          { itemId: id(2), to: 'next_sprint' },
          { itemId: id(3), to: 'backlog' },
          { itemId: id(4), to: id(5) },
        ],
        defaultCarryOver: 'backlog',
      }),
    ).toBe(true);
    expect(
      valid(sprintCompleteInput, { ...ref, carryOver: [{ itemId: id(2), to: 'later' }] }),
    ).toBe(false);
    expect(valid(sprintCompleteInput, { ...ref, defaultCarryOver: id(5) })).toBe(false);
  });

  it('bounds capacity values', () => {
    const base = { sprintId: id(1), userId: id(2) };
    const cap = (daysOff: number, focusFactor: number): boolean =>
      valid(sprintSetCapacityInput, { ...base, daysOff, focusFactor });
    expect(cap(0, 0.8)).toBe(true);
    expect(cap(2.5, 0.1)).toBe(true);
    expect(cap(2.5, 1)).toBe(true);
    expect(cap(0.3, 0.8)).toBe(false);
    expect(cap(-0.5, 0.8)).toBe(false);
    expect(cap(0, 0.09)).toBe(false);
    expect(cap(0, 1.01)).toBe(false);
    expect(cap(0, 0.805)).toBe(false);
  });
});

describe('board schemas', () => {
  const columns = [
    { name: 'To Do', statusGroup: 'todo' },
    { name: 'In Progress', statusGroup: 'in_progress', wipLimit: 5 },
    { name: 'Done', statusGroup: 'done' },
  ];
  const board = {
    name: 'Team',
    key: 'TEAM',
    timezone: 'Europe/London',
    workingDays: [1, 2, 3, 4, 5],
    sprintLengthDays: 14,
    sprintStartDow: 1,
    columns,
    autonomyMode: 'autopilot',
  };

  it('accepts a valid board', () => {
    expect(valid(boardCreateInput, board)).toBe(true);
  });

  it('checks the key pattern', () => {
    for (const key of ['AB', 'ABCDEF', 'A1B2C3']) {
      expect(valid(boardCreateInput, { ...board, key })).toBe(true);
    }
    for (const key of ['A', 'ABCDEFG', '1AB', 'ab', 'A-B']) {
      expect(valid(boardCreateInput, { ...board, key })).toBe(false);
    }
  });

  it('checks the time zone, working days, sprint length and weekday', () => {
    expect(valid(boardCreateInput, { ...board, timezone: 'Mars/Base' })).toBe(false);
    expect(valid(boardCreateInput, { ...board, workingDays: [] })).toBe(false);
    expect(valid(boardCreateInput, { ...board, workingDays: [1, 1] })).toBe(false);
    expect(valid(boardCreateInput, { ...board, workingDays: [0] })).toBe(false);
    expect(valid(boardCreateInput, { ...board, workingDays: [8] })).toBe(false);
    for (const n of [7, 14, 21, 28]) {
      expect(valid(boardCreateInput, { ...board, sprintLengthDays: n })).toBe(true);
    }
    expect(valid(boardCreateInput, { ...board, sprintLengthDays: 10 })).toBe(false);
    expect(valid(boardCreateInput, { ...board, sprintStartDow: 8 })).toBe(false);
    expect(valid(boardCreateInput, { ...board, autonomyMode: 'wild' })).toBe(false);
  });

  it('requires a To Do and a Done column and a positive WIP limit', () => {
    const without = (g: string): unknown[] => columns.filter((c) => c.statusGroup !== g);
    expect(valid(boardCreateInput, { ...board, columns: without('done') })).toBe(false);
    expect(valid(boardCreateInput, { ...board, columns: without('todo') })).toBe(false);
    expect(
      valid(boardCreateInput, {
        ...board,
        columns: [{ name: 'a', statusGroup: 'todo', wipLimit: 0 }, columns[2]],
      }),
    ).toBe(false);
  });

  it('reports a nested unknown key path', () => {
    expect(
      fieldPaths(boardCreateInput, {
        ...board,
        columns: [{ ...columns[0], color: 'red' }, columns[2]],
      }),
    ).toEqual(['columns.0.color']);
  });

  it('validates board.update and archive', () => {
    expect(valid(boardUpdateInput, { expectedVersion: 1 })).toBe(false);
    expect(valid(boardUpdateInput, { expectedVersion: 1, staleDays: 3 })).toBe(true);
    expect(valid(boardUpdateInput, { expectedVersion: 1, staleDays: 0 })).toBe(false);
    expect(valid(boardUpdateInput, { expectedVersion: 1, key: 'NEW' })).toBe(false);
    expect(valid(boardArchiveInput, { expectedVersion: 1 })).toBe(true);
    expect(valid(boardArchiveInput, {})).toBe(false);
  });

  it('validates column and member commands', () => {
    expect(valid(columnCreateInput, { name: 'QA', statusGroup: 'review', position: 2 })).toBe(true);
    expect(valid(columnCreateInput, { name: 'QA', statusGroup: 'qa', position: 2 })).toBe(false);
    expect(valid(columnCreateInput, { name: 'QA', statusGroup: 'review', position: -1 })).toBe(
      false,
    );
    const ref = { columnId: id(1), expectedVersion: 1 };
    expect(valid(columnUpdateInput, { ...ref, wipLimit: null })).toBe(true);
    expect(valid(columnUpdateInput, ref)).toBe(false);
    expect(valid(columnUpdateInput, { ...ref, statusGroup: 'done' })).toBe(false);
    expect(valid(columnArchiveInput, { ...ref, moveItemsTo: id(2) })).toBe(true);
    expect(valid(memberAddInput, { userId: id(1), role: 'viewer' })).toBe(true);
    expect(valid(memberAddInput, { userId: id(1), role: 'admin' })).toBe(false);
  });
});

describe('board defaults (REQ-BRD-01#3)', () => {
  it('make a valid board.create input: four columns with WIP none, 5, 3, none, Mon to Fri, Autopilot', () => {
    const input = {
      name: 'Team',
      key: 'TEAM',
      timezone: 'UTC',
      ...DEFAULT_BOARD_SETTINGS,
      columns: [...DEFAULT_BOARD_COLUMNS],
    };
    expect(boardCreateInput.safeParse(input).success).toBe(true);
    expect(DEFAULT_BOARD_COLUMNS.map((c) => [c.name, c.statusGroup, c.wipLimit])).toEqual([
      ['To Do', 'todo', undefined],
      ['In Progress', 'in_progress', 5],
      ['Review', 'review', 3],
      ['Done', 'done', undefined],
    ]);
    expect(DEFAULT_BOARD_SETTINGS).toEqual({
      workingDays: [1, 2, 3, 4, 5],
      sprintLengthDays: 14,
      sprintStartDow: 1,
      autonomyMode: 'autopilot',
    });
  });
});

describe('time zones (P2-06 review A-L2)', () => {
  const create = (timezone: string) =>
    boardCreateInput.safeParse({
      name: 'Team',
      key: 'TEAM',
      timezone,
      ...DEFAULT_BOARD_SETTINGS,
      columns: [...DEFAULT_BOARD_COLUMNS],
    });

  it.each(['UTC', 'Europe/London', 'America/New_York', 'Asia/Kolkata', 'US/Eastern', 'Etc/GMT+1'])(
    'accepts the IANA name %s',
    (tz) => {
      expect(isValidTimezone(tz)).toBe(true);
      expect(create(tz).success).toBe(true);
    },
  );

  it.each([
    '+01:00',
    '-0530',
    '+0100',
    '01:00',
    'UTC+1',
    'europe/london',
    'EUROPE/LONDON',
    'Europe/london',
    'utc',
    'Mars/Olympus',
    'CET',
    'EET',
    'MET',
    'WET',
    'EST',
    'MST',
    'HST',
    'US/Pacific-New',
    'Europe/',
    '/Europe/London',
    'Europe//London',
    'Europe/ London',
    '',
    ' UTC',
  ])('rejects %j', (tz) => {
    expect(isValidTimezone(tz)).toBe(false);
    expect(create(tz).success).toBe(false);
  });

  it('is applied by board.update too', () => {
    expect(boardUpdateInput.safeParse({ expectedVersion: 1, timezone: '+01:00' }).success).toBe(
      false,
    );
    expect(
      boardUpdateInput.safeParse({ expectedVersion: 1, timezone: 'Europe/London' }).success,
    ).toBe(true);
  });
});

describe('control and invisible characters (P2-06 review B-L1, B-L4)', () => {
  const bad = ['a\u0000b', 'a\u0007b', 'tab\there', 'new\nline', 'del\u007f', 'c1\u0085x'];
  const invisible = ['\u200b', '\u2060', '\ufeff', ' \u200b\u200d ', '\u00a0\u200b'];

  it.each(bad)('rejects %j in a name or title', (value) => {
    expect(boardUpdateInput.safeParse({ expectedVersion: 1, name: value }).success).toBe(false);
    expect(
      columnUpdateInput.safeParse({ columnId: id(1), expectedVersion: 1, name: value }).success,
    ).toBe(false);
    expect(itemCreateInput.safeParse({ type: 'story', title: value }).success).toBe(false);
    expect(Criterion.safeParse({ text: value }).success).toBe(false);
  });

  it.each(invisible)('rejects the invisible-only name %j', (value) => {
    expect(boardUpdateInput.safeParse({ expectedVersion: 1, name: value }).success).toBe(false);
    expect(
      columnCreateInput.safeParse({ name: value, statusGroup: 'todo', position: 0 }).success,
    ).toBe(false);
    expect(itemCreateInput.safeParse({ type: 'story', title: value }).success).toBe(false);
    expect(commentAddInput.safeParse({ itemId: id(1), body: value }).success).toBe(false);
  });

  it('keeps names with accents, emoji sequences and a joiner next to visible text', () => {
    for (const name of ['Café', '👨‍👩‍👧', 'a\u200bb', '日本語']) {
      expect(boardUpdateInput.safeParse({ expectedVersion: 1, name }).success).toBe(true);
    }
  });

  it('lets a comment body keep tabs and line breaks but not other control characters', () => {
    const body = 'line one\n\tindented\r\nline three';
    expect(commentAddInput.parse({ itemId: id(1), body }).body).toBe(body);
    for (const value of ['a\u0000b', 'a\u0007b', 'x\u007f']) {
      expect(commentAddInput.safeParse({ itemId: id(1), body: value }).success).toBe(false);
      expect(
        commentEditInput.safeParse({ commentId: id(1), expectedVersion: 1, body: value }).success,
      ).toBe(false);
    }
  });
});

describe('names and titles are trimmed and never blank (P2-06 review A-L5)', () => {
  const blanks = ['', ' ', '   ', '\t\n'];
  const itemBase = { type: 'story' };

  it('trims board, column, sprint and item names and criterion text', () => {
    expect(boardUpdateInput.parse({ expectedVersion: 1, name: '  Team  ' }).name).toBe('Team');
    expect(
      columnCreateInput.parse({ name: ' To Do ', statusGroup: 'todo', position: 0 }).name,
    ).toBe('To Do');
    expect(columnUpdateInput.parse({ columnId: id(1), expectedVersion: 1, name: ' X ' }).name).toBe(
      'X',
    );
    expect(
      sprintCreateInput.parse({ name: ' S1 ', startDate: '2026-01-05', endDate: '2026-01-18' })
        .name,
    ).toBe('S1');
    expect(itemCreateInput.parse({ ...itemBase, title: '  Title  ' }).title).toBe('Title');
    expect(Criterion.parse({ text: '  do it ' }).text).toBe('do it');
  });

  it.each(blanks)('rejects the blank value %j everywhere a name or title is required', (blank) => {
    expect(boardUpdateInput.safeParse({ expectedVersion: 1, name: blank }).success).toBe(false);
    expect(
      columnCreateInput.safeParse({ name: blank, statusGroup: 'todo', position: 0 }).success,
    ).toBe(false);
    expect(
      columnUpdateInput.safeParse({ columnId: id(1), expectedVersion: 1, name: blank }).success,
    ).toBe(false);
    expect(
      sprintCreateInput.safeParse({ name: blank, startDate: '2026-01-05', endDate: '2026-01-18' })
        .success,
    ).toBe(false);
    expect(itemCreateInput.safeParse({ ...itemBase, title: blank }).success).toBe(false);
    expect(Criterion.safeParse({ text: blank }).success).toBe(false);
    expect(commentAddInput.safeParse({ itemId: id(1), body: blank }).success).toBe(false);
    expect(
      commentEditInput.safeParse({ commentId: id(1), expectedVersion: 1, body: blank }).success,
    ).toBe(false);
    expect(
      boardCreateInput.safeParse({
        name: blank,
        key: 'TEAM',
        timezone: 'UTC',
        ...DEFAULT_BOARD_SETTINGS,
        columns: [...DEFAULT_BOARD_COLUMNS],
      }).success,
    ).toBe(false);
  });

  it('keeps a comment body as written, indentation included', () => {
    expect(commentAddInput.parse({ itemId: id(1), body: '  code\n    indented  ' }).body).toBe(
      '  code\n    indented  ',
    );
  });

  it('applies the length limit after trimming', () => {
    expect(
      boardUpdateInput.safeParse({ expectedVersion: 1, name: ' ' + 'x'.repeat(100) + ' ' }).success,
    ).toBe(true);
    expect(boardUpdateInput.safeParse({ expectedVersion: 1, name: 'x'.repeat(101) }).success).toBe(
      false,
    );
  });
});

describe('free multi-line text (P2-06 review carry-over)', () => {
  const ref = { itemId: id(1), expectedVersion: 1 };
  const sprintRef = { sprintId: id(2), expectedVersion: 1 };
  const bad = ['a\u0000b', 'a\u0007b', 'a\u001bb', 'x\u007f', 'c1\u0085x', 'a\u000bb', 'a\u000cb'];

  it('keeps tabs, line feeds and carriage returns in descriptions, goals and notes', () => {
    const text = 'line one\n\tindented\r\nline three';
    expect(
      itemCreateInput.parse({ type: 'story', title: 'T', description: text }).description,
    ).toBe(text);
    expect(
      itemUpdateInput.parse({ ...ref, changes: { description: text } }).changes.description,
    ).toBe(text);
    expect(
      sprintCreateInput.parse({ startDate: '2026-01-05', endDate: '2026-01-18', goal: text }).goal,
    ).toBe(text);
    expect(sprintUpdateInput.parse({ ...sprintRef, notes: text }).notes).toBe(text);
    expect(sprintUpdateInput.parse({ ...sprintRef, notes: '' }).notes).toBe('');
  });

  it.each(bad)('rejects %j in a description, goal, note and blocked reason', (value) => {
    expect(fieldPaths(itemCreateInput, { type: 'story', title: 'T', description: value })).toEqual([
      'description',
    ]);
    expect(fieldPaths(itemUpdateInput, { ...ref, changes: { description: value } })).toEqual([
      'changes.description',
    ]);
    expect(fieldPaths(itemUpdateInput, { ...ref, changes: { blockedReason: value } })).toEqual([
      'changes.blockedReason',
    ]);
    expect(
      fieldPaths(sprintCreateInput, {
        startDate: '2026-01-05',
        endDate: '2026-01-18',
        goal: value,
      }),
    ).toEqual(['goal']);
    expect(fieldPaths(sprintUpdateInput, { ...sprintRef, notes: value })).toEqual(['notes']);
    expect(fieldPaths(sprintUpdateInput, { ...sprintRef, goal: value })).toEqual(['goal']);
  });

  it('applies the length limits and trims blockedReason before it checks them', () => {
    expect(
      valid(itemCreateInput, { type: 'story', title: 'T', description: 'x'.repeat(20000) }),
    ).toBe(true);
    expect(
      valid(itemCreateInput, { type: 'story', title: 'T', description: 'x'.repeat(20001) }),
    ).toBe(false);
    const reason = (blockedReason: string) =>
      itemUpdateInput.safeParse({ ...ref, changes: { blockedReason } });
    const padded = reason(`  ${'x'.repeat(500)}\n `);
    expect(padded.success && padded.data.changes.blockedReason).toBe('x'.repeat(500));
    expect(reason('x'.repeat(501)).success).toBe(false);
    const trimmed = reason('\t why \n');
    expect(trimmed.success && trimmed.data.changes.blockedReason).toBe('why');
  });

  it.each(['', ' ', '\t\n ', '\u00a0', '\u200b', '\ufeff', ' \u200b '])(
    'rejects the blank blockedReason %j and still accepts null to clear',
    (value) => {
      expect(valid(itemUpdateInput, { ...ref, changes: { blockedReason: value } })).toBe(false);
      expect(valid(itemUpdateInput, { ...ref, changes: { blockedReason: null } })).toBe(true);
    },
  );

  it('exports helpers with the same rules for other free text', () => {
    expect(multilineText(5).safeParse('a\tb\n').success).toBe(true);
    expect(multilineText(5).safeParse('').success).toBe(true);
    expect(multilineText(5).safeParse('abcdef').success).toBe(false);
    expect(multilineText(5).safeParse('a\u0000').success).toBe(false);
    expect(trimmedMultilineText(5).safeParse('  ').success).toBe(false);
    expect(trimmedMultilineText(5).parse(' ab\ncd ')).toBe('ab\ncd');
  });
});

describe('lone surrogates are refused as invalid text (P2-08 review A, M3)', () => {
  const ref = { itemId: id(1), expectedVersion: 1 };
  const bad = ['a\ud800b', '\udc00', 'x\ud83d', '\ud83d\u0041'];

  it.each(bad)('rejects %j in every free-text field', (value) => {
    expect(valid(itemCreateInput, { type: 'story', title: value })).toBe(false);
    expect(valid(itemCreateInput, { type: 'story', title: 'T', description: value })).toBe(false);
    expect(valid(itemCreateInput, { type: 'story', title: 'T', criteria: [{ text: value }] })).toBe(
      false,
    );
    expect(valid(itemUpdateInput, { ...ref, changes: { blockedReason: value } })).toBe(false);
    expect(valid(boardUpdateInput, { expectedVersion: 1, name: value })).toBe(false);
    expect(valid(commentAddInput, { itemId: id(1), body: value })).toBe(false);
    expect(
      valid(sprintCreateInput, { startDate: '2026-01-05', endDate: '2026-01-18', goal: value }),
    ).toBe(false);
    expect(valid(sprintUpdateInput, { sprintId: id(2), expectedVersion: 1, notes: value })).toBe(
      false,
    );
    expect(multilineText(10).safeParse(value).success).toBe(false);
    expect(trimmedMultilineText(10).safeParse(value).success).toBe(false);
  });

  it('keeps whole surrogate pairs', () => {
    for (const value of ['🚀', 'a😀b', '👨‍👩‍👧']) {
      expect(valid(itemCreateInput, { type: 'story', title: value, description: value })).toBe(
        true,
      );
    }
  });
});
