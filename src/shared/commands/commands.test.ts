import {
  Criterion,
  Label,
  Points,
  Position,
  boardArchiveInput,
  boardCreateInput,
  boardUpdateInput,
  columnArchiveInput,
  columnCreateInput,
  columnUpdateInput,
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
  parseInput,
  sprintCompleteInput,
  sprintCreateInput,
  sprintSetCapacityInput,
  sprintStartInput,
  sprintUpdateInput,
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

  it('defaults criterion done to false and bounds text', () => {
    expect(Criterion.parse({ text: 'a' })).toEqual({ text: 'a', done: false });
    expect(Criterion.safeParse({ text: '' }).success).toBe(false);
    expect(Criterion.safeParse({ text: 'x'.repeat(300) }).success).toBe(true);
    expect(Criterion.safeParse({ text: 'x'.repeat(301) }).success).toBe(false);
  });

  it('rejects both position anchors at once', () => {
    expect(Position.safeParse({ afterItemId: id(1) }).success).toBe(true);
    expect(Position.safeParse({}).success).toBe(true);
    expect(Position.safeParse({ afterItemId: id(1), beforeItemId: id(2) }).success).toBe(false);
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
    expect(valid(sprintCreateInput, { startDate: '2026-01-01' })).toBe(false);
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
