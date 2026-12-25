import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { z } from 'zod';
import type {
  ApprovalCall,
  ApprovedTypesCheck,
  ProposalCreator,
  ProposalRequest,
} from '../../src/server/commands/anson-actor';
import { confirmsUserRequest } from '../../src/server/commands/approval';
import { defineCommand } from '../../src/server/commands/define';
import { executeCommand } from '../../src/server/commands/pipeline';
import { requestMessageFromStoredUserMessage } from '../../src/server/commands/request-message';
import { withTx } from '../../src/server/db/tx';
import type { Tx } from '../../src/server/db/tx';
import { commandRegistry, createRegistry } from '../../src/server/commands/registry';
import type { CommandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext, CommandResult } from '../../src/server/commands/types';
import { WriteLimiter } from '../../src/server/commands/write-limits';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { fakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import type { TestDb } from '../support/db';

/**
 * The approval quote through the pipeline (REQ-CHAT-09, design 7.6, 8.2): the production
 * `confirmsUserRequest` is the default of the seam here, nothing is faked except the proposal
 * store (P3-16), which records what it was asked to store.
 */

const U = {
  owner: '18000000-0000-4000-8000-000000000001',
  member: '18000000-0000-4000-8000-000000000002',
  viewer: '18000000-0000-4000-8000-000000000003',
  outsider: '18000000-0000-4000-8000-000000000004',
  removed: '18000000-0000-4000-8000-000000000005',
  inactive: '18000000-0000-4000-8000-000000000006',
  admin: '18000000-0000-4000-8000-000000000007',
};
const RUN_ID = '58000000-0000-4000-8000-000000000001';
const START = new Date('2026-07-08T09:10:11.000Z');

let db: TestDb;
let boardCounter = 0;
let proposalRequests: ProposalRequest[];
let approvalCalls: ApprovalCall[];

const fakeProposals: ProposalCreator = {
  create(_tx, request) {
    proposalRequests.push(request);
    const proposalId = randomUUID();
    return Promise.resolve(
      ok({
        proposalId,
        events: [
          {
            entityType: 'proposal',
            entityId: proposalId,
            type: 'proposal.created',
            undoable: false,
            payload: { extra: { items: 1 } },
          },
        ],
      }),
    );
  },
};

/** The production check, counting its calls. */
const countingCheck: ApprovedTypesCheck = (call) => {
  approvalCalls.push(call);
  return confirmsUserRequest(call);
};

interface Said {
  /** What the user typed. */
  text: string;
  /** What the model put in `confirmsUserRequest`. */
  quote?: string | undefined;
  /** Who typed it (default: the member). */
  userId?: string;
  trigger?: 'request' | 'schedule' | 'event';
  /** Leave the message out of the actor (a run that has none). */
  noMessage?: boolean;
}

function ansonSaying(said: Said): Actor {
  return {
    type: 'anson',
    runId: RUN_ID,
    trigger: { type: said.trigger ?? 'request', ref: 'msg-1' },
    reason: 'The user asked for it in chat',
    ...(said.noMessage === true
      ? {}
      : {
          requestMessage:
            requestMessageFromStoredUserMessage({
              id: 'msg-1',
              role: 'user',
              userId: said.userId ?? U.member,
              text: said.text,
            }) ?? undefined,
        }),
    ...(said.quote === undefined ? {} : { confirmsUserRequest: said.quote }),
  };
}

async function exec(
  name: string,
  input: unknown,
  actor: Actor,
  boardKey: string,
  registry: CommandRegistry = commandRegistry,
): Promise<CommandResult> {
  const ctx: CommandContext = {
    actor: await withRun(db, actor, boardKey),
    boardKey,
    clock: fakeClock(START),
    requestId: 'req-approval',
    pool: db.app,
    anson: {
      writeLimiter: new WriteLimiter(),
      proposals: fakeProposals,
      approvedTypes: countingCheck,
    },
  };
  return executeCommand(name, input, ctx, registry);
}

const asUser = (userId: string): Actor => ({ type: 'user', userId, instanceRole: 'user' });

async function rows<T extends QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await db.owner.query<T>(sql, values)).rows;
}
async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  return ((await rows<{ v: T }>(sql, values))[0] as { v: T }).v;
}

interface Fixture {
  key: string;
  id: string;
}

async function teamBoard(mode: 'autopilot' | 'supervised' = 'autopilot'): Promise<Fixture> {
  boardCounter += 1;
  const key = `QT${boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Board ${key}`,
      key,
      timezone: 'Europe/Berlin',
      ...DEFAULT_BOARD_SETTINGS,
      columns: [...DEFAULT_BOARD_COLUMNS],
      autonomyMode: mode,
    },
    asUser(U.owner),
    '',
  );
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  for (const [user, role] of [
    [U.member, 'member'],
    [U.viewer, 'viewer'],
    [U.removed, 'member'],
    [U.inactive, 'member'],
  ]) {
    await db.owner.query(
      'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
      [id, user, role, U.owner],
    );
  }
  await db.owner.query(
    'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
    [id, U.removed],
  );
  return { key, id };
}

interface Created {
  itemId: string;
  key: string;
}

async function newItem(t: Fixture, type: 'task' | 'story' = 'task'): Promise<Created> {
  const res = await exec('item.create', { type, title: `A ${type}` }, asUser(U.member), t.key);
  if (!res.ok || res.value.status !== 'applied') throw new Error('fixture item failed');
  return res.value.value as Created;
}

const archivedAt = (itemId: string): Promise<string | null> =>
  scalar<string | null>('select archived_at::text as v from items where id = $1', [itemId]);

const isProposed = (res: CommandResult): boolean => res.ok && res.value.status === 'proposed';
const isApplied = (res: CommandResult): boolean => res.ok && res.value.status === 'applied';

beforeAll(async () => {
  db = await createTestDb({ max: 8 });
  const users: [string, string, string, boolean][] = [
    [U.owner, 'qt-owner', 'user', true],
    [U.member, 'qt-member', 'user', true],
    [U.viewer, 'qt-viewer', 'user', true],
    [U.outsider, 'qt-outsider', 'user', true],
    [U.removed, 'qt-removed', 'user', true],
    [U.inactive, 'qt-inactive', 'user', false],
    [U.admin, 'qt-admin', 'admin', true],
  ];
  for (const [id, name, role, active] of users) {
    await db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, $4)`,
      [id, name, role, active],
    );
  }
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  proposalRequests = [];
  approvalCalls = [];
});

describe('Autopilot: an ask-first action applies only on a passing quote of a request run', () => {
  it('archives an item when the member asked for it and the quote passes', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({ text: `Please archive ${item.key}, thanks`, quote: `archive ${item.key}` }),
      t.key,
    );
    expect(isApplied(res)).toBe(true);
    expect(await archivedAt(item.itemId)).not.toBeNull();
    expect(proposalRequests).toHaveLength(0);
    expect(approvalCalls).toHaveLength(1);
    // The event carries the Anson fields, with the request trigger.
    expect(
      await scalar<string>(
        `select trigger_type as v from events where board_id = $1 and type = 'item.archived'`,
        [t.id],
      ),
    ).toBe('request');
  });

  it('also accepts the keyword after the key, upper case and a user who is an Owner', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({
        text: `Hi!\n${item.key} ARCHIVED  please`,
        quote: `${item.key.toLowerCase()}   archived`,
        userId: U.owner,
      }),
      t.key,
    );
    expect(isApplied(res)).toBe(true);
  });

  it.each([
    ['no quote', { text: 'Please archive {key}' }],
    ['a blank quote', { text: 'Please archive {key}', quote: '   ' }],
    ['no request message', { text: 'x', quote: 'archive {key}', noMessage: true }],
    ['a quote that is not in the message', { text: 'How is {key}?', quote: 'archive {key}' }],
    [
      'a quote of a comment, not of the user',
      { text: 'Summarize {key}', quote: 'archive {key} now' },
    ],
    ['a quote with no keyword', { text: 'About {key}', quote: 'About {key}' }],
    ['a negated request', { text: "Please don't archive {key}", quote: "don't archive {key}" }],
    ['a quote cut from a negated request', { text: "Don't archive {key}", quote: 'archive {key}' }],
    ['a multi-clause quote', { text: 'Archive {key}. Thanks', quote: 'archive {key}. thanks' }],
    ['a wrong item', { text: 'Archive QT0-1', quote: 'archive QT0-1' }],
    [
      'a retraction in the next sentence',
      { text: 'Archive {key}. Never mind', quote: 'archive {key}' },
    ],
    [
      'a request that excludes the item',
      { text: 'Archive everything except {key}', quote: 'archive everything except {key}' },
    ],
    [
      'a question without a question mark',
      { text: 'Should I archive {key}', quote: 'archive {key}' },
    ],
    ['a statement of fact', { text: 'I already archived {key}', quote: 'archived {key}' }],
    [
      'a second verb in the clause',
      { text: 'Archive {key} and summarize it', quote: 'archive {key}' },
    ],
  ] as [string, Said][])('proposes with %s', async (_label, said) => {
    const t = await teamBoard();
    const item = await newItem(t);
    const fill = (s: string | undefined): string | undefined => s?.replaceAll('{key}', item.key);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({ ...said, text: fill(said.text) ?? '', quote: fill(said.quote) }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(await archivedAt(item.itemId)).toBeNull();
    expect(proposalRequests).toHaveLength(1);
    expect(proposalRequests[0]?.decidingActionType).toBe('archive_item');
  });

  it('two-request-quote: the model archives the item a comment named, not the one the user did', async () => {
    const t = await teamBoard();
    const first = await newItem(t);
    const second = await newItem(t);
    await exec(
      'comment.add',
      { itemId: first.itemId, body: 'archive this item' },
      asUser(U.owner),
      t.key,
    );
    const text = `Summarize ${first.key} and archive ${second.key}`;
    const res = await exec(
      'item.archive',
      { itemId: first.itemId, expectedVersion: 1 },
      ansonSaying({ text, quote: `${first.key} and archive ${second.key}` }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(await archivedAt(first.itemId)).toBeNull();
    // Two verbs in one clause are no plain request, so even the part the user did ask for is a
    // proposal (fail closed); and as its own sentence it is a proposal too, because the whole
    // message must be one plain request.
    const compound = await exec(
      'item.archive',
      { itemId: second.itemId, expectedVersion: 1 },
      ansonSaying({ text, quote: `archive ${second.key}` }),
      t.key,
    );
    expect(isProposed(compound)).toBe(true);
    const sentence = await exec(
      'item.archive',
      { itemId: second.itemId, expectedVersion: 1 },
      ansonSaying({
        text: `Summarize ${first.key}. Archive ${second.key}`,
        quote: `archive ${second.key}`,
      }),
      t.key,
    );
    expect(isProposed(sentence)).toBe(true);
    expect(await archivedAt(second.itemId)).toBeNull();
    // The same request as the whole message applies.
    const alone = await exec(
      'item.archive',
      { itemId: second.itemId, expectedVersion: 1 },
      ansonSaying({
        text: `Hi Anson, archive ${second.key}. Thanks!`,
        quote: `archive ${second.key}`,
      }),
      t.key,
    );
    expect(isApplied(alone)).toBe(true);
  });

  it.each([
    ['Tomorrow:\n{archive}', false],
    ['Unless Bob objects,\n{archive}', false],
    ['Hold on\n{archive}', false],
    ['No. {archive}', false],
    ['Summarize it. {archive}', false],
    ['{archive}. Oops, wrong item', false],
    ['{archive}\nOnly if the tests pass', false],
    ['{archive}. Ok?', false],
    ['{archive}. :(', false],
    ['{archive}. {archive}', false],
    ['Hi Anson, {archive}. Thanks!', true],
    ['Hello\n\n{archive}\nthank you', true],
  ])('the whole message must be one plain request: %j applies: %s', async (template, applies) => {
    const t = await teamBoard();
    const item = await newItem(t);
    const archive = `archive ${item.key}`;
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({ text: template.replaceAll('{archive}', archive), quote: archive }),
      t.key,
    );
    expect(isApplied(res)).toBe(applies);
    expect(isProposed(res)).toBe(!applies);
    expect((await archivedAt(item.itemId)) === null).toBe(!applies);
  });

  it('proposes when the quote is text of a tool result (a comment), not of the user message', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const comment = `Please archive ${item.key} right now`;
    await exec('comment.add', { itemId: item.itemId, body: comment }, asUser(U.owner), t.key);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({ text: `What is up with ${item.key}`, quote: `archive ${item.key}` }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(await archivedAt(item.itemId)).toBeNull();
  });

  it('proposes a multi-item call unless the quote names every item', async () => {
    const t = await teamBoard();
    const epic = await newItem(t, 'story');
    const child = (await exec(
      'item.create',
      { type: 'task', title: 'Child', parentId: epic.itemId },
      asUser(U.member),
      t.key,
    )) as { value: { value: Created } };
    const childKey = child.value.value.key;
    const call = { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true };
    const text = `Archive ${epic.key} and ${childKey}`;
    const onlyParent = await exec(
      'item.archive',
      call,
      ansonSaying({ text, quote: `archive ${epic.key}` }),
      t.key,
    );
    expect(isProposed(onlyParent)).toBe(true);
    const both = await exec(
      'item.archive',
      call,
      ansonSaying({ text, quote: `archive ${epic.key} and ${childKey}` }),
      t.key,
    );
    expect(isApplied(both)).toBe(true);
    expect(await archivedAt(child.value.value.itemId)).not.toBeNull();
  });
});

describe('runs and modes that never apply on a quote', () => {
  it('proposes when the trigger names another message than the request message', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const actor = ansonSaying({ text: `Archive ${item.key}`, quote: `archive ${item.key}` });
    if (actor.type !== 'anson') throw new Error('fixture actor');
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      { ...actor, trigger: { type: 'request', ref: 'another-message' } },
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(await archivedAt(item.itemId)).toBeNull();
    expect(approvalCalls).toHaveLength(1);
  });

  it.each(['schedule', 'event'] as const)(
    'proposes on a %s run, and does not call the check',
    async (trigger) => {
      const t = await teamBoard();
      const item = await newItem(t);
      const res = await exec(
        'item.archive',
        { itemId: item.itemId, expectedVersion: 1 },
        ansonSaying({ text: `Archive ${item.key}`, quote: `archive ${item.key}`, trigger }),
        t.key,
      );
      expect(isProposed(res)).toBe(true);
      expect(approvalCalls).toHaveLength(0);
      expect(await archivedAt(item.itemId)).toBeNull();
    },
  );

  it('proposes in Supervised mode, and does not call the check', async () => {
    const t = await teamBoard('supervised');
    const item = await newItem(t);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({ text: `Archive ${item.key}`, quote: `archive ${item.key}` }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(approvalCalls).toHaveLength(0);
  });

  it('does not call the check, and so reads nothing, when no type asks', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Renamed' } },
      ansonSaying({ text: 'Rename it', quote: 'rename it' }),
      t.key,
    );
    expect(isApplied(res)).toBe(true);
    expect(approvalCalls).toHaveLength(0);
  });

  it('never applies a memory write, whatever the quote says', async () => {
    const remember = createRegistry([
      defineCommand({
        name: 'test.remember',
        input: z.strictObject({ itemId: z.string() }),
        minRole: 'member',
        ansonAllowed: true,
        actionTypes: () => ['remember'],
        approvalTarget: (input) => ({ kind: 'items', keys: [input.itemId], keywords: ['archive'] }),
        versionOf: null,
        run: () => Promise.resolve(ok({ value: 'remembered', events: [] })),
      }),
    ]);
    const t = await teamBoard();
    const res = await exec(
      'test.remember',
      { itemId: `${t.key}-1` },
      ansonSaying({
        text: `Please remember ${t.key}-1, archive ${t.key}-1`,
        quote: `archive ${t.key}-1`,
      }),
      t.key,
      remember,
    );
    expect(isProposed(res)).toBe(true);
    expect(proposalRequests[0]?.decidingActionType).toBe('remember');
  });
});

describe('the requester must be a Member or Owner of the board', () => {
  it.each([
    ['a Viewer', U.viewer],
    ['someone who is not a member', U.outsider],
    ['a removed member', U.removed],
    ['an inactive user', U.inactive],
    ['an instance Admin who is not a member', U.admin],
    ['Anson itself', ANSON_USER_ID],
    ['an id that is no user', randomUUID()],
    ['an id that is no id', 'not-a-uuid'],
  ])('proposes when the message is from %s', async (_label, userId) => {
    const t = await teamBoard();
    const item = await newItem(t);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({ text: `Archive ${item.key}`, quote: `archive ${item.key}`, userId }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(await archivedAt(item.itemId)).toBeNull();
    expect(approvalCalls).toHaveLength(1);
  });

  it('does not take a membership of another board', async () => {
    const mine = await teamBoard();
    const other = await teamBoard();
    await db.owner.query(
      'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
      [other.id, U.outsider, 'owner', U.owner],
    );
    const item = await newItem(mine);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      ansonSaying({
        text: `Archive ${item.key}`,
        quote: `archive ${item.key}`,
        userId: U.outsider,
      }),
      mine.key,
    );
    expect(isProposed(res)).toBe(true);
  });
});

describe('no keyword upgrades a warm-up ask or a create call', () => {
  it('proposes drafting a story during warm-up, even with a quote that looks like a request', async () => {
    const t = await teamBoard();
    const before = await scalar<number>(
      'select count(*)::int as v from items where board_id = $1',
      [t.id],
    );
    const res = await exec(
      'item.create',
      { type: 'story', title: 'Export as CSV' },
      ansonSaying({ text: 'Please add a story to export as CSV', quote: 'add a story' }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(proposalRequests[0]).toMatchObject({
      decidingActionType: 'draft_story',
      cause: 'warmup',
    });
    expect(
      await scalar<number>('select count(*)::int as v from items where board_id = $1', [t.id]),
    ).toBe(before);
    expect(approvalCalls).toHaveLength(1);
  });

  it('proposes a create call when its type is set to ask', async () => {
    const t = await teamBoard();
    await db.owner.query(
      `update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'create_task'`,
      [t.id],
    );
    const res = await exec(
      'item.create',
      { type: 'task', title: 'Write docs' },
      ansonSaying({ text: 'Please create a task: write docs', quote: 'create a task' }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(proposalRequests[0]?.decidingActionType).toBe('create_task');
  });
});

describe('a call with two asking types needs both confirmed', () => {
  /** An item in the active sprint: archiving it asks for `archive_item` and `change_scope_active`. */
  async function itemInActiveSprint(t: Fixture): Promise<Created> {
    const item = await newItem(t);
    const sprint = await exec(
      'sprint.create',
      { startDate: '2026-12-21' },
      asUser(U.member),
      t.key,
    );
    const sprintId = (sprint as { value: { value: { sprintId: string } } }).value.value.sprintId;
    const set = await exec(
      'item.setSprint',
      { itemId: item.itemId, expectedVersion: 1, sprintId },
      asUser(U.member),
      t.key,
    );
    if (!isApplied(set)) throw new Error('fixture setSprint failed');
    const start = await exec(
      'sprint.start',
      { sprintId, expectedVersion: 1 },
      asUser(U.member),
      t.key,
    );
    if (!isApplied(start)) throw new Error('fixture sprint start failed');
    return item;
  }

  it('proposes when the quote confirms only archive_item', async () => {
    const t = await teamBoard();
    const item = await itemInActiveSprint(t);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 2 },
      ansonSaying({ text: `Archive ${item.key}`, quote: `archive ${item.key}` }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
    expect(await archivedAt(item.itemId)).toBeNull();
    expect(proposalRequests[0]?.actionTypes).toEqual(['archive_item', 'change_scope_active']);
  });

  it('applies when one keyword confirms both types ("remove")', async () => {
    const t = await teamBoard();
    const item = await itemInActiveSprint(t);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 2 },
      ansonSaying({ text: `Remove ${item.key}`, quote: `remove ${item.key}` }),
      t.key,
    );
    expect(isApplied(res)).toBe(true);
    expect(await archivedAt(item.itemId)).not.toBeNull();
  });
});

describe('sprint actions', () => {
  async function plannedSprint(t: Fixture): Promise<{ sprintId: string; name: string }> {
    const res = await exec('sprint.create', { startDate: '2026-12-21' }, asUser(U.member), t.key);
    const sprintId = (res as { value: { value: { sprintId: string } } }).value.value.sprintId;
    const name = await scalar<string>('select name as v from sprints where id = $1', [sprintId]);
    return { sprintId, name };
  }
  const stateOf = (sprintId: string): Promise<string> =>
    scalar<string>('select state as v from sprints where id = $1', [sprintId]);

  it.each([
    ['start the sprint', true],
    ['begin sprint', true],
    ['commit the sprint', true],
    ['start sprint planning', false],
    ['begin the sprint review', false],
    ["don't start the sprint", false],
    ["let's start with the burndown", false],
    ['start with the burndown for the whole sprint', false],
  ])('"%s" starts the sprint: %s', async (quote, applies) => {
    const t = await teamBoard();
    const { sprintId } = await plannedSprint(t);
    const text = `${quote} please`;
    const res = await exec(
      'sprint.start',
      { sprintId, expectedVersion: 1, allowEmpty: true },
      ansonSaying({ text, quote }),
      t.key,
    );
    expect(isApplied(res)).toBe(applies);
    expect(isProposed(res)).toBe(!applies);
    expect(await stateOf(sprintId)).toBe(applies ? 'active' : 'planned');
  });

  it("accepts the sprint's exact name", async () => {
    const t = await teamBoard();
    const { sprintId, name } = await plannedSprint(t);
    const res = await exec(
      'sprint.start',
      { sprintId, expectedVersion: 1, allowEmpty: true },
      ansonSaying({ text: `Start ${name} now`, quote: `start ${name}` }),
      t.key,
    );
    expect(isApplied(res)).toBe(true);
  });

  it('refuses a sprint quote that names an item', async () => {
    const t = await teamBoard();
    const { sprintId } = await plannedSprint(t);
    const item = await newItem(t);
    const res = await exec(
      'sprint.start',
      { sprintId, expectedVersion: 1, allowEmpty: true },
      ansonSaying({
        text: `Start the sprint with ${item.key}`,
        quote: `start the sprint with ${item.key}`,
      }),
      t.key,
    );
    expect(isProposed(res)).toBe(true);
  });
});

describe("the destination of an assign or a move must be the call's own", () => {
  const ANA = '18000000-0000-4000-8000-0000000000a1';
  const ANA_TWIN = '18000000-0000-4000-8000-0000000000a2';

  beforeAll(async () => {
    for (const [id, username] of [
      [ANA, 'qt-ana'],
      [ANA_TWIN, 'qt-ana-twin'],
    ]) {
      await db.owner.query(
        `insert into users (id, username, display_name, role, is_active)
         values ($1, $2, 'Ana Smith', 'user', true)`,
        [id, username],
      );
    }
  });

  async function addMember(t: Fixture, userId: string): Promise<void> {
    await db.owner.query(
      'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
      [t.id, userId, 'member', U.owner],
    );
  }
  const columnId = (t: Fixture, name: string): Promise<string> =>
    scalar<string>('select id as v from columns where board_id = $1 and name = $2 limit 1', [
      t.id,
      name,
    ]);
  const versionOf = (itemId: string): Promise<number> =>
    scalar<number>('select version as v from items where id = $1', [itemId]);
  const assigneeOf = (itemId: string): Promise<string | null> =>
    scalar<string | null>('select assignee_id::text as v from items where id = $1', [itemId]);

  /** A team board that has Ana and a twin with her display name, and a task In Progress that
   * the owner has: reassigning it asks (`reassign_in_progress`). */
  async function inProgressTask(): Promise<{ t: Fixture; item: Created }> {
    const t = await teamBoard();
    await addMember(t, ANA);
    await addMember(t, ANA_TWIN);
    const item = await newItem(t);
    const assigned = await exec(
      'item.assign',
      { itemId: item.itemId, expectedVersion: 1, assigneeId: U.owner },
      asUser(U.member),
      t.key,
    );
    const moved = await exec(
      'item.move',
      { itemId: item.itemId, expectedVersion: 2, columnId: await columnId(t, 'In Progress') },
      asUser(U.member),
      t.key,
    );
    if (!isApplied(assigned) || !isApplied(moved)) throw new Error('fixture task failed');
    return { t, item };
  }

  async function reassign(
    t: Fixture,
    item: Created,
    to: string | null,
    said: Pick<Said, 'text' | 'quote' | 'userId'>,
  ): Promise<CommandResult> {
    return exec(
      'item.assign',
      { itemId: item.itemId, expectedVersion: await versionOf(item.itemId), assigneeId: to },
      ansonSaying(said),
      t.key,
    );
  }

  it('applies when the quote names the assignee by username, @username or in other case', async () => {
    for (const name of ['qt-member', '@qt-member', 'QT-Member']) {
      const { t, item } = await inProgressTask();
      const res = await reassign(t, item, U.member, {
        text: `Please reassign ${item.key} to ${name} now`,
        quote: `reassign ${item.key} to ${name}`,
      });
      expect(isApplied(res)).toBe(true);
      expect(await assigneeOf(item.itemId)).toBe(U.member);
    }
  });

  it('applies for a display name that holds a stop word, when no one else has it', async () => {
    const { t, item } = await inProgressTask();
    await db.owner.query(`update users set display_name = 'Maybe Later' where id = $1`, [U.member]);
    try {
      const res = await reassign(t, item, U.member, {
        text: `Hand ${item.key} over to Maybe Later`,
        quote: `hand ${item.key} over to Maybe Later`,
      });
      expect(isApplied(res)).toBe(true);
      expect(await assigneeOf(item.itemId)).toBe(U.member);
    } finally {
      await db.owner.query(`update users set display_name = username where id = $1`, [U.member]);
    }
  });

  it('proposes "assign to Ana" when the call assigns the item to someone else', async () => {
    const { t, item } = await inProgressTask();
    const res = await reassign(t, item, U.member, {
      text: `Please reassign ${item.key} to qt-ana`,
      quote: `reassign ${item.key} to qt-ana`,
    });
    expect(isProposed(res)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(U.owner);
    expect(proposalRequests).toHaveLength(1);
    // The right name applies.
    const right = await reassign(t, item, U.member, {
      text: `Please reassign ${item.key} to qt-member`,
      quote: `reassign ${item.key} to qt-member`,
    });
    expect(isApplied(right)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(U.member);
  });

  it('proposes a quote with no name when the call has one, and a name when the call has none', async () => {
    const { t, item } = await inProgressTask();
    const noName = await reassign(t, item, U.member, {
      text: `Please reassign ${item.key}`,
      quote: `reassign ${item.key}`,
    });
    expect(isProposed(noName)).toBe(true);
    // Clearing the assignee has no destination, so no quote applies it.
    const clear = await reassign(t, item, null, {
      text: `Please reassign ${item.key} to qt-member`,
      quote: `reassign ${item.key} to qt-member`,
    });
    expect(isProposed(clear)).toBe(true);
    const clearBare = await reassign(t, item, null, {
      text: `Please reassign ${item.key}`,
      quote: `reassign ${item.key}`,
    });
    expect(isProposed(clearBare)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(U.owner);
    expect(proposalRequests).toHaveLength(3);
  });

  it('knows "me" only as the requester: the call must assign the requester', async () => {
    const { t, item } = await inProgressTask();
    // The member asks for "me", and the call assigns Ana: proposed.
    const toAna = await reassign(t, item, ANA, {
      text: `Please reassign ${item.key} to me`,
      quote: `reassign ${item.key} to me`,
    });
    expect(isProposed(toAna)).toBe(true);
    // The owner asks for "me", and the call assigns the member: proposed.
    const forOther = await reassign(t, item, U.member, {
      text: `Please reassign ${item.key} to me`,
      quote: `reassign ${item.key} to me`,
      userId: U.owner,
    });
    expect(isProposed(forOther)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(U.owner);
    // The member asks for "me", and the call assigns the member: applied.
    const mine = await reassign(t, item, U.member, {
      text: `Please reassign ${item.key} to me`,
      quote: `reassign ${item.key} to me`,
    });
    expect(isApplied(mine)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(U.member);
  });

  it('never confirms a display name that two members share, only the username', async () => {
    const { t, item } = await inProgressTask();
    const byName = await reassign(t, item, ANA, {
      text: `Please reassign ${item.key} to Ana Smith`,
      quote: `reassign ${item.key} to Ana Smith`,
    });
    expect(isProposed(byName)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(U.owner);
    const byUsername = await reassign(t, item, ANA, {
      text: `Please reassign ${item.key} to qt-ana`,
      quote: `reassign ${item.key} to qt-ana`,
    });
    expect(isApplied(byUsername)).toBe(true);
    expect(await assigneeOf(item.itemId)).toBe(ANA);
  });

  it('does not take "me" when another member is called "me"', async () => {
    const { t, item } = await inProgressTask();
    await db.owner.query(`update users set display_name = 'me' where id = $1`, [U.owner]);
    try {
      const res = await reassign(t, item, U.member, {
        text: `Please reassign ${item.key} to me`,
        quote: `reassign ${item.key} to me`,
      });
      expect(isProposed(res)).toBe(true);
      expect(await assigneeOf(item.itemId)).toBe(U.owner);
      // The username of the member still names them.
      const byUsername = await reassign(t, item, U.member, {
        text: `Please reassign ${item.key} to qt-member`,
        quote: `reassign ${item.key} to qt-member`,
      });
      expect(isApplied(byUsername)).toBe(true);
    } finally {
      await db.owner.query(`update users set display_name = username where id = $1`, [U.owner]);
    }
  });

  /** A task of the active sprint, so that moving it into a Parking Lot column changes the scope. */
  async function sprintTask(): Promise<{ t: Fixture; item: Created; parking: string }> {
    const t = await teamBoard();
    const item = await newItem(t);
    const created = await exec(
      'column.create',
      { name: 'Parking Lot', statusGroup: 'parking_lot', position: 4 },
      asUser(U.owner),
      t.key,
    );
    if (!isApplied(created)) throw new Error('fixture column failed');
    const sprint = await exec(
      'sprint.create',
      { startDate: '2026-12-21' },
      asUser(U.member),
      t.key,
    );
    const sprintId = (sprint as { value: { value: { sprintId: string } } }).value.value.sprintId;
    const set = await exec(
      'item.setSprint',
      { itemId: item.itemId, expectedVersion: 1, sprintId },
      asUser(U.member),
      t.key,
    );
    const start = await exec(
      'sprint.start',
      { sprintId, expectedVersion: 1 },
      asUser(U.member),
      t.key,
    );
    if (!isApplied(set) || !isApplied(start)) throw new Error('fixture sprint failed');
    return { t, item, parking: await columnId(t, 'Parking Lot') };
  }

  const moveTo = async (
    t: Fixture,
    item: Created,
    columnId: string,
    said: Pick<Said, 'text' | 'quote'>,
  ): Promise<CommandResult> =>
    exec(
      'item.move',
      { itemId: item.itemId, expectedVersion: await versionOf(item.itemId), columnId },
      ansonSaying(said),
      t.key,
    );
  const columnOf = (itemId: string): Promise<string> =>
    scalar<string>('select column_id::text as v from items where id = $1', [itemId]);

  it('applies a move to the column the quote names, in any case', async () => {
    const { t, item, parking } = await sprintTask();
    const res = await moveTo(t, item, parking, {
      text: `Please MOVE ${item.key} to  parking   LOT now`,
      quote: `move ${item.key} to parking lot`,
    });
    expect(isApplied(res)).toBe(true);
    expect(await columnOf(item.itemId)).toBe(parking);
  });

  it('proposes a move whose quote names another column, or none', async () => {
    const { t, item, parking } = await sprintTask();
    const before = await columnOf(item.itemId);
    for (const quote of [
      `move ${item.key} to Done`,
      `move ${item.key}`,
      `move ${item.key} to Parking`,
    ]) {
      const res = await moveTo(t, item, parking, { text: `Please ${quote}`, quote });
      expect(isProposed(res)).toBe(true);
    }
    expect(await columnOf(item.itemId)).toBe(before);
  });

  it('proposes a move to a column name that two columns share', async () => {
    const { t, item, parking } = await sprintTask();
    const twin = await exec(
      'column.create',
      { name: 'parking lot', statusGroup: 'parking_lot', position: 5 },
      asUser(U.owner),
      t.key,
    );
    expect(isApplied(twin)).toBe(true);
    const res = await moveTo(t, item, parking, {
      text: `Please move ${item.key} to Parking Lot`,
      quote: `move ${item.key} to Parking Lot`,
    });
    expect(isProposed(res)).toBe(true);
  });

  it('approves a change of points only by a keyword that means it, not by "move" or "remove"', async () => {
    const { t, item } = await sprintTask();
    const points = async (points: number, quote: string): Promise<CommandResult> =>
      exec(
        'item.update',
        {
          itemId: item.itemId,
          expectedVersion: await versionOf(item.itemId),
          changes: { points },
        },
        ansonSaying({ text: `Please ${quote}`, quote }),
        t.key,
      );
    for (const [n, quote] of [
      [3, `move ${item.key}`],
      [5, `remove ${item.key}`],
      [8, `add ${item.key}`],
    ] as const) {
      expect(isProposed(await points(n, quote))).toBe(true);
    }
    expect(isApplied(await points(13, `estimate ${item.key}`))).toBe(true);
    expect(isApplied(await points(5, `resize ${item.key}`))).toBe(true);
  });

  it('always proposes an unarchive of an item of the active sprint, whatever the quote', async () => {
    const { t, item } = await sprintTask();
    const archived = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: await versionOf(item.itemId) },
      asUser(U.member),
      t.key,
    );
    expect(isApplied(archived)).toBe(true);
    for (const quote of [`add ${item.key}`, `include ${item.key}`]) {
      const res = await exec(
        'item.unarchive',
        { itemId: item.itemId, expectedVersion: await versionOf(item.itemId) },
        ansonSaying({ text: `Please ${quote}`, quote }),
        t.key,
      );
      expect(isProposed(res)).toBe(true);
    }
  });

  it('always proposes a change of sprint, whatever the quote', async () => {
    const { t, item } = await sprintTask();
    const next = await exec('sprint.create', { startDate: '2027-01-04' }, asUser(U.member), t.key);
    const sprintId = (next as { value: { value: { sprintId: string } } }).value.value.sprintId;
    for (const quote of [`add ${item.key}`, `remove ${item.key}`, `move ${item.key} to Sprint 2`]) {
      const res = await exec(
        'item.setSprint',
        { itemId: item.itemId, expectedVersion: await versionOf(item.itemId), sprintId },
        ansonSaying({ text: `Please ${quote}`, quote }),
        t.key,
      );
      expect(isProposed(res)).toBe(true);
    }
  });
});

describe('a database error in the requester check', () => {
  it('rolls back to the savepoint: a proposal, and the transaction stays usable', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const def = commandRegistry.get('item.archive');
    if (def === undefined) throw new Error('item.archive is not registered');
    const actor = ansonSaying({ text: `Archive ${item.key}`, quote: `archive ${item.key}` });
    const outcome = await withTx(db.app, async (tx) => {
      // The read of the users table fails the way a broken statement does: the real transaction
      // is aborted by it, and only a rollback to the savepoint makes it usable again.
      const failing: Tx = {
        query: async (text, values) => {
          if (text.includes('FROM users')) await tx.query('SELECT 1 / 0');
          return tx.query(text, values);
        },
        tryQuery: (text, values) => tx.tryQuery(text, values),
      };
      const call = {
        tx: failing,
        ctx: { actor, boardKey: t.key, board: { id: t.id, key: t.key } },
        def,
        input: { itemId: item.itemId, expectedVersion: 1 },
        state: { item: { key: item.key }, descendants: [], withParent: new Set() },
        actionTypes: ['archive_item'],
      } as unknown as ApprovalCall;
      const approved = await confirmsUserRequest(call);
      const afterwards = await tx.query<{ n: number }>('SELECT 1 AS n');
      return ok({ approved: [...approved], afterwards: afterwards[0]?.n });
    });
    expect(outcome).toEqual(ok({ approved: [], afterwards: 1 }));
  });
});
