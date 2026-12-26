import { parseDirectCommand } from './directCommands.js';
import type { DirectContext, ParseResult } from './directCommands.js';

const ctx: DirectContext = {
  boardKey: 'ANS',
  columns: [
    { id: 'c1', name: 'To Do' },
    { id: 'c2', name: 'In Progress' },
    { id: 'c3', name: 'In Review' },
    { id: 'c4', name: 'Done' },
  ],
  members: [
    { id: 'u1', username: 'alex', displayName: 'Alex Kim' },
    { id: 'u2', username: 'alexw', displayName: 'Alexandra Wu' },
    { id: 'u3', username: 'sam', displayName: 'Sam Lee' },
  ],
  sprints: [
    { id: 's4', number: 4, name: 'Sprint 4', state: 'active' },
    { id: 's5', number: 5, name: 'Sprint 5', state: 'planned' },
  ],
  boards: [
    { key: 'ANS', name: 'Anson' },
    { key: 'DEV', name: 'Dev' },
  ],
  meId: 'u3',
};

function command(input: string, context: DirectContext = ctx): unknown {
  const r = parseDirectCommand(input, context);
  if (r.kind !== 'command') throw new Error(`${input} gave ${r.kind}: ${r.preview}`);
  return { command: r.command, preview: r.preview };
}

describe('parseDirectCommand: command forms (REQ-CHAT-04#1)', () => {
  it.each([
    [
      'move ANS-12 to Done',
      { name: 'item.move', itemKey: 'ANS-12', columnId: 'c4', columnName: 'Done' },
      'Move ANS-12 to Done.',
    ],
    [
      'assign ANS-12 to @sam',
      { name: 'item.assign', itemKey: 'ANS-12', assigneeId: 'u3', assigneeName: 'Sam Lee' },
      'Assign ANS-12 to Sam Lee.',
    ],
    [
      'points ANS-12 5',
      { name: 'item.points', itemKey: 'ANS-12', points: 5 },
      'Set ANS-12 to 5 points.',
    ],
    [
      'comment ANS-12 Looks good to me',
      { name: 'comment.add', itemKey: 'ANS-12', body: 'Looks good to me' },
      'Add this comment to ANS-12: “Looks good to me”',
    ],
    [
      'create task Fix the login page',
      { name: 'item.create', type: 'task', title: 'Fix the login page' },
      'Create the task “Fix the login page” in the Backlog of ANS.',
    ],
    [
      'start sprint',
      { name: 'sprint.start', sprintId: 's5', sprintName: 'Sprint 5' },
      'Start Sprint 5. Its items are committed.',
    ],
    [
      'complete sprint',
      { name: 'sprint.complete', sprintId: 's4', sprintName: 'Sprint 4', carryOver: 'next_sprint' },
      'Complete Sprint 4. Unfinished items move to Sprint 5.',
    ],
    [
      'pause anson',
      { name: 'anson.pause' },
      'Pause Anson on ANS. It answers nothing and changes nothing until resumed.',
    ],
    ['resume anson', { name: 'anson.resume' }, 'Resume Anson on ANS.'],
  ])('%s', (input, expected, preview) => {
    expect(command(input)).toEqual({ command: expected, preview });
  });
});

describe('parseDirectCommand: navigation (open, go to)', () => {
  it.each([
    ['open ANS-12', '/b/ANS/items/ANS-12', 'Open ANS-12.'],
    ['go to Backlog', '/b/ANS/backlog', 'Go to Backlog.'],
    ['go to board', '/b/ANS/board', 'Go to Board.'],
    ['go to home', '/b/ANS', 'Go to Home.'],
    ['go to sprints', '/b/ANS/backlog', 'Go to Sprints (the Backlog page).'],
    ['GO TO SETT', '/b/ANS/settings', 'Go to Settings.'],
    ['open DEV-3', '/b/DEV/items/DEV-3', 'Open DEV-3.'],
    ['go to dev', '/b/DEV', 'Go to board DEV Dev.'],
    ['go to ANS-9', '/b/ANS/items/ANS-9', 'Open ANS-9.'],
    ['open retro', '/b/ANS/retro', 'Go to Retro.'],
  ])('%s', (input, to, preview) => {
    expect(parseDirectCommand(input, ctx)).toEqual({ kind: 'navigate', to, preview });
  });

  it('go to b is ambiguous between Board and Backlog and does nothing', () => {
    const r = parseDirectCommand('go to b', ctx);
    expect(r.kind).toBe('ambiguous');
    if (r.kind === 'ambiguous') {
      expect(r.choices.map((c) => c.input)).toEqual(['go to Board', 'go to Backlog']);
    }
  });

  it('go to something unknown is invalid, open something unknown is free text', () => {
    expect(parseDirectCommand('go to nowhere', ctx).kind).toBe('invalid');
    expect(parseDirectCommand('open the pod bay doors', ctx).kind).toBe('ask');
  });

  it('off a board only Settings and the boards can be reached', () => {
    const off: DirectContext = { ...ctx, boardKey: undefined };
    expect(parseDirectCommand('go to settings', off)).toMatchObject({ to: '/settings/account' });
    expect(parseDirectCommand('go to backlog', off).kind).toBe('invalid');
    expect(parseDirectCommand('start sprint', off).kind).toBe('invalid');
    expect(parseDirectCommand('pause anson', off).kind).toBe('invalid');
    expect(parseDirectCommand('create task x', off).kind).toBe('invalid');
  });
});

describe('parseDirectCommand: case, whitespace, prefixes', () => {
  it('verbs, keys and column names are case-insensitive', () => {
    expect(command('MOVE ans-12 TO in progress')).toMatchObject({
      command: { itemKey: 'ANS-12', columnId: 'c2' },
    });
  });

  it('extra whitespace is ignored', () => {
    expect(command('   move    ANS-12    to     Done   ')).toMatchObject({
      command: { name: 'item.move', columnId: 'c4' },
    });
    expect(command('  pause   anson  ')).toMatchObject({ command: { name: 'anson.pause' } });
  });

  it('a unique column prefix matches, also without the word to', () => {
    expect(command('move ANS-1 to don')).toMatchObject({ command: { columnId: 'c4' } });
    expect(command('move ANS-1 in rev')).toMatchObject({ command: { columnId: 'c3' } });
  });

  it('an exact column name wins over a longer name it starts', () => {
    const wide: DirectContext = {
      ...ctx,
      columns: [
        { id: 'a', name: 'Review' },
        { id: 'b', name: 'Review QA' },
      ],
    };
    expect(command('move ANS-1 to review', wide)).toMatchObject({ command: { columnId: 'a' } });
    expect(command('move ANS-1 to review q', wide)).toMatchObject({ command: { columnId: 'b' } });
  });

  it('a column called To Do is found with and without the word to', () => {
    expect(command('move ANS-1 to To Do')).toMatchObject({ command: { columnId: 'c1' } });
    // 'to do' is also the whole name of a column: the exact name wins over the prefix of Done.
    expect(command('move ANS-1 to do')).toMatchObject({ command: { columnId: 'c1' } });
    expect(command('move ANS-1 To Do')).toMatchObject({ command: { columnId: 'c1' } });
  });

  it('quotes around a column name are dropped', () => {
    expect(command('move ANS-1 to "In Progress"')).toMatchObject({ command: { columnId: 'c2' } });
  });

  it('members match on username or display name, with or without @, exact first', () => {
    expect(command('assign ANS-1 to @alex')).toMatchObject({ command: { assigneeId: 'u1' } });
    expect(command('assign ANS-1 to alexa')).toMatchObject({ command: { assigneeId: 'u2' } });
    expect(command('assign ANS-1 to SAM L')).toMatchObject({ command: { assigneeId: 'u3' } });
    expect(command('assign ANS-1 @alexw')).toMatchObject({ command: { assigneeId: 'u2' } });
  });

  it('me, nobody and unassign', () => {
    expect(command('assign ANS-1 to me')).toMatchObject({ command: { assigneeId: 'u3' } });
    expect(command('assign ANS-1 to nobody')).toMatchObject({
      command: { assigneeId: null },
      preview: 'Unassign ANS-1.',
    });
    expect(command('unassign ans-1')).toMatchObject({ command: { assigneeId: null } });
  });
});

describe('parseDirectCommand: ambiguous input shows choices and does nothing', () => {
  it('an ambiguous column lists the columns as full commands', () => {
    const r = parseDirectCommand('move ANS-12 to in', ctx);
    expect(r).toMatchObject({ kind: 'ambiguous' });
    if (r.kind === 'ambiguous') {
      expect(r.choices).toEqual([
        { label: 'In Progress', input: 'move ANS-12 to In Progress' },
        { label: 'In Review', input: 'move ANS-12 to In Review' },
      ]);
      expect(r.preview).toMatch(/Nothing will happen/);
    }
  });

  it('an ambiguous member lists the people', () => {
    const r = parseDirectCommand('assign ANS-12 to al', ctx);
    expect(r.kind).toBe('ambiguous');
    if (r.kind === 'ambiguous') {
      expect(r.choices.map((c) => c.input)).toEqual([
        'assign ANS-12 to @alex',
        'assign ANS-12 to @alexw',
      ]);
    }
  });

  it('a picked choice parses to exactly one command', () => {
    expect(command('move ANS-12 to In Review')).toMatchObject({ command: { columnId: 'c3' } });
    expect(command('assign ANS-12 to @alexw')).toMatchObject({ command: { assigneeId: 'u2' } });
  });

  it('two planned sprints make start sprint ambiguous', () => {
    const two: DirectContext = {
      ...ctx,
      sprints: [
        { id: 's5', number: 5, name: 'Sprint 5', state: 'planned' },
        { id: 's6', number: 6, name: 'Sprint 6', state: 'planned' },
      ],
    };
    const r = parseDirectCommand('start sprint', two);
    expect(r.kind).toBe('ambiguous');
    expect(command('start sprint 6', two)).toMatchObject({ command: { sprintId: 's6' } });
  });
});

describe('parseDirectCommand: refused input', () => {
  const kinds = (input: string): string => parseDirectCommand(input, ctx).kind;

  it.each([
    ['move ANS-12 to Nowhere', 'No column is named or starts with “Nowhere”. Columns: To Do'],
    ['move ANS-12', 'Say which column'],
    ['assign ANS-12 to zed', 'No member is named or starts with “zed”.'],
    ['assign ANS-12', 'Say who to assign'],
    [
      'points ANS-12 abc',
      '“abc” is not a points value. Allowed: 0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40',
    ],
    ['points ANS-12 4', '“4” is not a points value'],
    ['points ANS-12 -1', 'is not a points value'],
    ['points ANS-12', 'Say how many points'],
    ['comment ANS-12', 'Write the comment'],
    ['create task', 'Give the task a title'],
    ['create task   ', 'Give the task a title'],
    ['move ANSONXY-12 to Done', 'not an item key'],
    ['move ANS-0 to Done', 'not an item key'],
    ['move DEV-3 to Done', 'DEV-3 is on board DEV, not ANS'],
    ['move ZZZ-3 to Done', 'ZZZ-3 is not an item on this board'],
    ['open ZZZ-3', 'ZZZ-3 is not an item on this board'],
    ['unassign ANS-12 now', undefined],
  ])('%s', (input, message) => {
    const r = parseDirectCommand(input, ctx);
    if (message === undefined) {
      expect(r.kind).toBe('ask');
    } else {
      expect(r.kind).toBe('invalid');
      expect(r.preview).toContain(message);
    }
  });

  it('too long a title or comment is refused', () => {
    expect(kinds(`create task ${'x'.repeat(201)}`)).toBe('invalid');
    expect(kinds(`create task ${'x'.repeat(200)}`)).toBe('command');
    expect(kinds(`comment ANS-1 ${'x'.repeat(5001)}`)).toBe('invalid');
  });

  it('start and complete sprint without a matching sprint explain why', () => {
    const none: DirectContext = { ...ctx, sprints: [] };
    expect(parseDirectCommand('start sprint', none).preview).toBe(
      'There is no planned sprint to start.',
    );
    expect(parseDirectCommand('complete sprint', none).preview).toBe(
      'There is no active sprint to complete.',
    );
    expect(parseDirectCommand('start sprint 9', ctx).preview).toBe('There is no planned sprint 9.');
    expect(parseDirectCommand('complete sprint 5', ctx).preview).toBe(
      'Sprint 5 is not the active sprint.',
    );
    expect(parseDirectCommand('start sprint', { ...ctx, sprints: undefined }).kind).toBe('invalid');
  });
});

describe('parseDirectCommand: carry-over of complete sprint (REQ-SPR-03)', () => {
  const onlyActive: DirectContext = {
    ...ctx,
    sprints: [{ id: 's4', number: 4, name: 'Sprint 4', state: 'active' }],
  };

  it('defaults to the next planned sprint, else the Backlog, and the preview says which', () => {
    expect(command('complete sprint')).toMatchObject({
      command: { carryOver: 'next_sprint' },
      preview: 'Complete Sprint 4. Unfinished items move to Sprint 5.',
    });
    expect(command('complete sprint', onlyActive)).toMatchObject({
      command: { carryOver: 'backlog' },
      preview: 'Complete Sprint 4. Unfinished items go back to the Backlog.',
    });
  });

  it('to backlog and to next override the default', () => {
    expect(command('complete sprint to backlog')).toMatchObject({
      command: { carryOver: 'backlog' },
      preview: 'Complete Sprint 4. Unfinished items go back to the Backlog.',
    });
    expect(command('complete sprint 4 to next sprint', onlyActive)).toMatchObject({
      command: { carryOver: 'next_sprint' },
      preview: 'Complete Sprint 4. Unfinished items move to a new sprint that is created now.',
    });
    expect(command('COMPLETE SPRINT TO NEXT')).toMatchObject({
      command: { carryOver: 'next_sprint' },
    });
  });

  it('start sprint takes no carry-over clause', () => {
    expect(parseDirectCommand('start sprint to backlog', ctx).kind).toBe('ask');
  });
});

describe('parseDirectCommand: Viewer', () => {
  const viewer: DirectContext = { ...ctx, role: 'viewer' };

  it('a write command is refused with the reason in the preview', () => {
    for (const text of ['points ANS-1 5', 'move ANS-1 to Done', 'complete sprint', 'pause anson']) {
      const r = parseDirectCommand(text, viewer);
      expect(r.kind).toBe('invalid');
      expect(r.preview).toMatch(/^You can't do this as a Viewer, so nothing will happen: /);
    }
  });

  it('navigation and free text still work', () => {
    expect(parseDirectCommand('go to backlog', viewer).kind).toBe('navigate');
    expect(parseDirectCommand('how are we doing', viewer).kind).toBe('ask');
  });
});

describe('parseDirectCommand: very long input stays fast', () => {
  const big = 100_000;
  const shapes: [string, string][] = [
    ['digits then a letter', `points ANS-1 ${'1'.repeat(big)}x`],
    ['dots', `points ANS-1 ${'.'.repeat(big)}`],
    ['digit dot runs', `points ANS-1 ${'1.'.repeat(big / 2)}x`],
    ['spaces', `move ANS-1${' '.repeat(big)}to Done`],
    ['tabs before text', `comment ANS-1${'\t'.repeat(big)}hi`],
    ['one long word', 'a'.repeat(big)],
    ['long key', `move ${'A'.repeat(big)}-1 to Done`],
    ['long column', `move ANS-1 to ${'x'.repeat(big)}`],
    ['long member', `assign ANS-1 to @${'x'.repeat(big)}`],
    ['quotes', `move ANS-1 to ${'"'.repeat(big)}`],
    ['many words', 'go to '.repeat(big / 6)],
  ];
  it.each(shapes)('%s', (_name, input) => {
    const start = performance.now();
    parseDirectCommand(input, ctx);
    expect(performance.now() - start).toBeLessThan(100);
  });
});

describe('parseDirectCommand: text and quotes', () => {
  it('comment text is kept as written, quotes and inner spacing included', () => {
    const r = command('comment ANS-12   He said "ship it"  and  left  ');
    expect(r).toMatchObject({
      command: { body: 'He said "ship it"  and  left' },
    });
  });

  it('a comment may itself look like a command', () => {
    expect(command('comment ANS-1 move ANS-2 to Done')).toMatchObject({
      command: { name: 'comment.add', body: 'move ANS-2 to Done' },
    });
  });

  it('a long comment preview is cut but the command keeps the whole text', () => {
    const body = 'word '.repeat(40).trim();
    const r = parseDirectCommand(`comment ANS-1 ${body}`, ctx);
    expect(r.kind).toBe('command');
    if (r.kind === 'command') {
      expect(r.preview).toContain('first 80 of 199 characters shown');
      expect(r.command).toMatchObject({ body });
    }
  });

  it('a task title keeps its quotes', () => {
    expect(command('create task Fix "login" bug')).toMatchObject({
      command: { title: 'Fix "login" bug' },
    });
  });

  it('points accept half and none; one point is singular', () => {
    expect(command('points ans-3 0.5')).toMatchObject({ command: { points: 0.5 } });
    expect(command('points ANS-3 .5')).toMatchObject({ command: { points: 0.5 } });
    expect(command('points ANS-3 1')).toMatchObject({ preview: 'Set ANS-3 to 1 point.' });
    expect(command('points ANS-3 none')).toMatchObject({
      command: { points: null },
      preview: 'Clear the points of ANS-3.',
    });
  });
});

describe('parseDirectCommand: free text goes to Anson', () => {
  it.each([
    'How is our burndown?',
    'move the cards around',
    'points are hard to guess',
    'assign someone to this',
    'comment on the sprint',
    'create tasks for next week',
    'start the sprint review report',
    'pause',
    'resume the meeting',
    'complete sprint planning please',
    'move ans12 to Done',
  ])('%s', (text) => {
    const r: ParseResult = parseDirectCommand(text, ctx);
    expect(r).toEqual({ kind: 'ask', text, preview: `Send this to Anson: “${text}”` });
  });

  it('empty input is an ask with nothing to send', () => {
    expect(parseDirectCommand('   ', ctx)).toEqual({ kind: 'ask', text: '', preview: '' });
  });
});
