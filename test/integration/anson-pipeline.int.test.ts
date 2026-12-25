import { randomUUID } from 'node:crypto';
import type { QueryResultRow } from 'pg';
import { z } from 'zod';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import { WriteLimiter } from '../../src/server/commands/write-limits';
import type {
  ApprovalCall,
  ApprovedTypesCheck,
  ProposalCreator,
  ProposalRequest,
} from '../../src/server/commands/anson-actor';
import type { Actor, CommandContext, CommandResult } from '../../src/server/commands/types';
import { ANSON_USER_ID } from '../../src/shared/anson';
import type { AutonomyActionType } from '../../src/shared/autonomy';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import type { BoardCreateInput } from '../../src/shared/commands/boards';
import { ok } from '../../src/shared/result';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import { runIdOn, withRun } from '../support/runs';
import { ensureRun, seedProposal } from '../support/proposals';
import type { TestDb } from '../support/db';

const U = {
  owner: '17000000-0000-4000-8000-000000000001',
  member: '17000000-0000-4000-8000-000000000002',
  otherOwner: '17000000-0000-4000-8000-000000000003',
};
const RUN_ID = '57000000-0000-4000-8000-000000000001';
const START = new Date('2026-07-08T09:10:11.000Z');

let db: TestDb;
let clock: FakeClock;
let limiter: WriteLimiter;
let boardCounter = 0;
let loggedErrors: unknown[];
let proposalRequests: ProposalRequest[];
let approvalCalls: ApprovalCall[];
let approved: ReadonlySet<AutonomyActionType>;

const user = (userId: string): Actor => ({ type: 'user', userId, instanceRole: 'user' });
const system: Actor = { type: 'system', job: 'housekeeping' };

function anson(
  over: Partial<Extract<Actor, { type: 'anson' }>> = {},
): Extract<Actor, { type: 'anson' }> {
  return {
    type: 'anson',
    runId: RUN_ID,
    trigger: { type: 'request', ref: 'msg-1' },
    reason: 'Because the team asked',
    ...over,
  };
}

/** A proposals module that stores nothing, but records what it was asked and returns one event. */
const fakeProposals: ProposalCreator = {
  create(_tx, request) {
    proposalRequests.push(request);
    const proposalId = randomUUID();
    // Like the real `proposal.created` event may, name the item the proposal is about.
    const itemId = (request.input as { itemId?: string }).itemId ?? null;
    return Promise.resolve(
      ok({
        proposalId,
        events: [
          {
            entityType: 'proposal',
            entityId: proposalId,
            itemId,
            type: 'proposal.created',
            undoable: false,
            payload: { extra: { items: 1 } },
          },
        ],
      }),
    );
  },
};

const fakeApprovals: ApprovedTypesCheck = (call) => {
  approvalCalls.push(call);
  return Promise.resolve(approved);
};

interface Options {
  /** Do not insert the actor's `anson_runs` row (a write of a run that was never started). */
  noRun?: boolean;
  /** Use the default services (the real proposals module and approval check) instead of the fakes. */
  defaults?: boolean;
  limiter?: WriteLimiter;
}

function ctxFor(actor: Actor, boardKey: string, options: Options = {}): CommandContext {
  return {
    actor,
    boardKey,
    clock,
    requestId: 'req-anson-pipeline',
    pool: db.app,
    logError: (e) => loggedErrors.push(e),
    anson:
      options.defaults === true
        ? { writeLimiter: options.limiter ?? limiter }
        : {
            writeLimiter: options.limiter ?? limiter,
            proposals: fakeProposals,
            approvedTypes: fakeApprovals,
          },
  };
}

const exec = async (
  name: string,
  input: unknown,
  actor: Actor,
  boardKey: string,
  options: Options = {},
): Promise<CommandResult> =>
  executeCommand(
    name,
    input,
    ctxFor(options.noRun === true ? actor : await withRun(db, actor, boardKey), boardKey, options),
    commandRegistry,
  );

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

function boardInput(key: string, extra: Partial<BoardCreateInput> = {}): BoardCreateInput {
  return {
    name: `Board ${key}`,
    key,
    timezone: 'Europe/Berlin',
    ...DEFAULT_BOARD_SETTINGS,
    columns: [...DEFAULT_BOARD_COLUMNS],
    ...extra,
  };
}

/** A board made through `board.create` (Anson is a member), with a member added. */
async function teamBoard(
  options: { autonomy?: 'open' | 'default'; mode?: 'autopilot' | 'supervised' } = {},
): Promise<Fixture> {
  boardCounter += 1;
  const key = `AP${boardCounter}`;
  const res = await exec(
    'board.create',
    boardInput(key, { autonomyMode: options.mode ?? 'autopilot' }),
    user(U.owner),
    '',
  );
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  await db.owner.query(
    'insert into board_members (board_id, user_id, role, added_by) values ($1, $2, $3, $4)',
    [id, U.member, 'member', U.owner],
  );
  if (options.autonomy === 'open') await ansonMayDoAnything(db, id);
  return { key, id };
}

async function newItem(t: Fixture, type: 'task' | 'story' | 'epic' = 'task', extra = {}) {
  const res = await exec(
    'item.create',
    { type, title: `A ${type}`, ...extra },
    user(U.member),
    t.key,
  );
  if (!res.ok || res.value.status !== 'applied') throw new Error('fixture item failed');
  return res.value.value as { itemId: string; key: string };
}

interface EventRow {
  id: string;
  type: string;
  entity_type: string;
  actor_type: string;
  actor_id: string | null;
  approved_by: string | null;
  trigger_type: string | null;
  trigger_ref: string | null;
  reason: string | null;
  run_id: string | null;
  command_id: string;
}
const eventsOf = (boardId: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select id::text as id, type, entity_type, actor_type, actor_id, approved_by, trigger_type,
            trigger_ref, reason, run_id, command_id
       from events e where board_id = $1 order by e.id`,
    [boardId],
  );
const trailCount = async (boardId: string): Promise<number[]> => [
  (await eventsOf(boardId)).length,
  await scalar<number>('select count(*)::int as v from audit_log where board_id = $1', [boardId]),
  await scalar<number>('select count(*)::int as v from items where board_id = $1', [boardId]),
  await scalar<number>('select count(*)::int as v from comments where board_id = $1', [boardId]),
];

let acceptedRun = '';

/** A call a person approved: the proposal as Anson's run stored it, then the owner's accept. */
async function acceptedCall(
  t: Fixture,
  command: string,
  input: Record<string, unknown>,
  runId: string = randomUUID(),
  limiterOverride?: WriteLimiter,
): Promise<CommandResult> {
  acceptedRun = runId;
  const proposalId = await seedProposal(db, { boardId: t.id, command, input, runId });
  return exec(
    'proposal.accept',
    { proposalId },
    user(U.owner),
    t.key,
    limiterOverride === undefined ? {} : { limiter: limiterOverride },
  );
}

function expectError(res: CommandResult, code: string): void {
  expect(res.ok ? 'applied' : res.error.code).toBe(code);
}

beforeAll(async () => {
  db = await createTestDb({ max: 8 });
  for (const [id, name] of [
    [U.owner, 'ap-owner'],
    [U.member, 'ap-member'],
    [U.otherOwner, 'ap-other-owner'],
  ]) {
    await db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, 'user', true)`,
      [id, name],
    );
  }
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
  limiter = new WriteLimiter();
  loggedErrors = [];
  proposalRequests = [];
  approvalCalls = [];
  approved = new Set();
});

describe('step 1: reason, trigger and run id', () => {
  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['too long', 'x'.repeat(201)],
  ])(
    'returns a %s reason to the model as validation_failed and writes nothing',
    async (_l, reason) => {
      const t = await teamBoard({ autonomy: 'open' });
      const item = await newItem(t);
      const before = await trailCount(t.id);
      const actor = { ...anson(), reason } as Actor;
      const res = await exec('comment.add', { itemId: item.itemId, body: 'Hello' }, actor, t.key);
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'reason' }] },
      });
      expect(await trailCount(t.id)).toEqual(before);
    },
  );

  it.each(['request', 'schedule', 'event'] as const)(
    'stores trigger %s, its reference, the run id and the reason on every event of a command',
    async (type) => {
      const t = await teamBoard({ autonomy: 'open' });
      const epic = await newItem(t, 'epic');
      await newItem(t, 'story', { parentId: epic.itemId });
      const before = (await eventsOf(t.id)).length;
      const runId = randomUUID();
      const res = await exec(
        'item.archive',
        { itemId: epic.itemId, expectedVersion: 1, archiveChildren: true },
        anson({ runId, trigger: { type, ref: `ref-${type}` }, reason: '  Tidying up  ' }),
        t.key,
      );
      expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
      const created = (await eventsOf(t.id)).slice(before);
      expect(created.length).toBeGreaterThanOrEqual(2);
      expect(new Set(created.map((e) => e.command_id)).size).toBe(1);
      for (const e of created) {
        expect(e).toMatchObject({
          actor_type: 'anson',
          actor_id: ANSON_USER_ID,
          trigger_type: type,
          trigger_ref: `ref-${type}`,
          run_id: runId,
          reason: 'Tidying up',
          approved_by: null,
        });
      }
    },
  );

  it.each([
    ['a NUL character', 'bad\u0000reason'],
    ['a control character', 'bad\u0007reason'],
    ['a lone surrogate', 'lone\ud800surrogate'],
  ])(
    'returns a reason with %s as validation_failed on reason, not internal',
    async (_l, reason) => {
      const t = await teamBoard({ autonomy: 'open' });
      const item = await newItem(t);
      const before = await trailCount(t.id);
      const res = await exec(
        'comment.add',
        { itemId: item.itemId, body: 'Hello' },
        anson({ reason }),
        t.key,
      );
      expect(res).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'reason' }] },
      });
      expect(loggedErrors).toHaveLength(0);
      expect(await trailCount(t.id)).toEqual(before);
      const badRef = await exec(
        'comment.add',
        { itemId: item.itemId, body: 'Hello' },
        anson({ trigger: { type: 'request', ref: 'msg\u0000' } }),
        t.key,
      );
      expect(badRef).toMatchObject({
        ok: false,
        error: { code: 'validation_failed', fields: [{ path: 'actor.trigger.ref' }] },
      });
    },
  );

  it('rejects a bad run id or trigger as validation_failed', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const bad = anson({ runId: 'nope', trigger: { type: 'request', ref: '' } });
    const res = await exec('item.create', { type: 'task', title: 'x' }, bad, t.key);
    expect(res).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
  });
});

describe('step 2: allow-list', () => {
  it('returns forbidden for a command that is not ansonAllowed, whatever the autonomy settings', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const before = await trailCount(t.id);
    const res = await exec(
      'board.update',
      { expectedVersion: 1, name: 'Mine now' },
      anson(),
      t.key,
    );
    expectError(res, 'forbidden');
    expect(await trailCount(t.id)).toEqual(before);
    expect(await scalar<string>('select name as v from boards where id = $1', [t.id])).toBe(
      `Board ${t.key}`,
    );
  });

  it('refuses a command that declares no action type (fails closed)', async () => {
    // `item.create` with an input that yields no action type cannot happen; a definition that
    // declares an empty list is covered by the resolver tests and the registry test. Here the
    // pipeline is shown to refuse one end to end.
    const { createRegistry } = await import('../../src/server/commands/registry');
    const { defineCommand } = await import('../../src/server/commands/define');
    const registry = createRegistry([
      defineCommand({
        name: 'test.empty',
        input: z.strictObject({}),
        minRole: 'member',
        ansonAllowed: true,
        actionTypes: () => [],
        versionOf: null,
        run: () => Promise.resolve(ok({ value: 'ran', events: [] })),
      }),
    ]);
    const t = await teamBoard({ autonomy: 'open' });
    const res = await executeCommand(
      'test.empty',
      {},
      ctxFor(await withRun(db, anson(), t.key), t.key),
      registry,
    );
    expectError(res, 'autonomy_blocked');
    // A user is not subject to autonomy.
    const asUser = await executeCommand('test.empty', {}, ctxFor(user(U.member), t.key), registry);
    expect(asUser).toMatchObject({ ok: true, value: { status: 'applied' } });
  });
});

describe('step 2: autonomy outcomes', () => {
  it('applies an auto action and marks the item', async () => {
    const t = await teamBoard();
    const res = await exec('item.create', { type: 'task', title: 'Do it' }, anson(), t.key);
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
    const itemId = (res as { value: { value: { itemId: string } } }).value.value.itemId;
    const marked = await scalar<string | null>(
      'select last_anson_event_id::text as v from items where id = $1',
      [itemId],
    );
    expect(marked).not.toBeNull();
    expect(proposalRequests).toHaveLength(0);
  });

  it('proposes an ask action: no change to the board, one proposal event with the Anson fields', async () => {
    const t = await teamBoard(); // Autopilot: drafting a story asks until warm-up is done
    const before = await trailCount(t.id);
    const run = randomUUID();
    const res = await exec(
      'item.create',
      { type: 'story', title: 'A draft' },
      anson({ runId: run, trigger: { type: 'schedule', ref: 'job-9' }, reason: 'Backlog is thin' }),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'proposed' } });
    const proposalId = (res as { value: { proposalId: string } }).value.proposalId;
    const [events, audits, items, comments] = await trailCount(t.id);
    expect([events, audits, items, comments]).toEqual([
      (before[0] as number) + 1,
      before[1],
      before[2],
      before[3],
    ]);
    const last = (await eventsOf(t.id)).at(-1) as EventRow;
    expect(last).toMatchObject({
      type: 'proposal.created',
      entity_type: 'proposal',
      actor_type: 'anson',
      trigger_type: 'schedule',
      trigger_ref: 'job-9',
      reason: 'Backlog is thin',
      run_id: run,
    });
    expect(proposalRequests).toHaveLength(1);
    expect(proposalRequests[0]).toMatchObject({
      decidingActionType: 'draft_story',
      cause: 'warmup',
      actionTypes: ['draft_story'],
      def: { name: 'item.create' },
      input: { type: 'story', title: 'A draft' },
    });
    expect(proposalId).toMatch(/^[0-9a-f-]{36}$/);
    // A proposal is not an edit: nothing is marked as changed by Anson.
    expect(
      await scalar<number>(
        'select count(*)::int as v from items where board_id = $1 and last_anson_event_id is not null',
        [t.id],
      ),
    ).toBe(0);
  });

  it('proposes every ask action in Supervised mode', async () => {
    const t = await teamBoard({ mode: 'supervised' });
    const item = await newItem(t);
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Renamed' } },
      anson(),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'proposed' } });
    expect(await scalar<string>('select title as v from items where id = $1', [item.itemId])).toBe(
      'A task',
    );
  });

  it('does not mark the item of a proposal as changed by Anson, although its event names the item', async () => {
    const t = await teamBoard({ mode: 'supervised' });
    const item = await newItem(t);
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Maybe' } },
      anson(),
      t.key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'proposed' } });
    expect(
      await scalar<string>(
        `select item_id::text as v from events where board_id = $1 and type = 'proposal.created'`,
        [t.id],
      ),
    ).toBe(item.itemId);
    expect(
      await scalar<string | null>(
        'select last_anson_event_id::text as v from items where id = $1',
        [item.itemId],
      ),
    ).toBeNull();
  });

  it('returns autonomy_blocked for a never action, with no proposal and no write', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    await db.owner.query(
      `update autonomy_settings set level = 'never' where board_id = $1 and action_type = 'comment'`,
      [t.id],
    );
    const before = await trailCount(t.id);
    const res = await exec('comment.add', { itemId: item.itemId, body: 'Hi' }, anson(), t.key);
    expect(res).toMatchObject({ ok: false, error: { code: 'autonomy_blocked' } });
    expect(res.ok ? '' : res.error.message).toContain('comment');
    expect(proposalRequests).toHaveLength(0);
    expect(await trailCount(t.id)).toEqual(before);
  });

  it('returns a stale expectedVersion as version_conflict before any proposal', async () => {
    const t = await teamBoard({ mode: 'supervised' });
    const item = await newItem(t);
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 7, changes: { title: 'Renamed' } },
      anson(),
      t.key,
    );
    expectError(res, 'version_conflict');
    expect(proposalRequests).toHaveLength(0);
  });

  it('asks the approval seam only when an action type is ask on an Autopilot request, and passes it the call', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    // Every level is auto: nothing to approve, so no (database-reading) approval check.
    await exec('comment.add', { itemId: item.itemId, body: 'x' }, anson(), t.key);
    expect(approvalCalls).toHaveLength(0);

    await db.owner.query(
      `update autonomy_settings set level = 'ask' where board_id = $1 and action_type = 'comment'`,
      [t.id],
    );
    await exec('comment.add', { itemId: item.itemId, body: 'y' }, anson(), t.key);
    expect(approvalCalls).toHaveLength(1);
    expect(approvalCalls[0]).toMatchObject({
      actionTypes: ['comment'],
      def: { name: 'comment.add' },
      ctx: { actor: { runId: runIdOn(t.key, RUN_ID) } },
    });
    // A scheduled run, or a Supervised board, can never be approved by a quote: not asked.
    await exec(
      'comment.add',
      { itemId: item.itemId, body: 'z' },
      anson({ trigger: { type: 'schedule', ref: 'job-3' } }),
      t.key,
    );
    expect(approvalCalls).toHaveLength(1);
    const sup = await teamBoard({ mode: 'supervised' });
    const other = await newItem(sup);
    await exec('comment.add', { itemId: other.itemId, body: 'w' }, anson(), sup.key);
    expect(approvalCalls).toHaveLength(1);
  });

  it('applies an ask action only for the types the approval seam confirms, in Autopilot on a request', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const archive = { itemId: item.itemId, expectedVersion: 1 };
    // Default seam (nothing confirmed): a proposal.
    const none = await exec('item.archive', archive, anson(), t.key);
    expect(none).toMatchObject({ ok: true, value: { status: 'proposed' } });
    // Confirmed on a request: applied.
    approved = new Set(['archive_item']);
    const yes = await exec('item.archive', archive, anson(), t.key);
    expect(yes).toMatchObject({ ok: true, value: { status: 'applied' } });
  });

  it('proposes even a confirmed action when the run is scheduled or the board is Supervised', async () => {
    approved = new Set(['archive_item']);
    const auto = await teamBoard();
    const a = await newItem(auto);
    const scheduled = anson({ trigger: { type: 'schedule', ref: 'job-1' } });
    expect(
      await exec('item.archive', { itemId: a.itemId, expectedVersion: 1 }, scheduled, auto.key),
    ).toMatchObject({ ok: true, value: { status: 'proposed' } });
    const sup = await teamBoard({ mode: 'supervised' });
    const b = await newItem(sup);
    expect(
      await exec('item.archive', { itemId: b.itemId, expectedVersion: 1 }, anson(), sup.key),
    ).toMatchObject({ ok: true, value: { status: 'proposed' } });
  });

  it('uses the default seams: the production approval check confirms nothing without a quote, and the real proposals module stores a pending proposal', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const run = randomUUID();
    await ensureRun(db, t.id, run);
    const before = await trailCount(t.id);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      anson({ runId: run }),
      t.key,
      { defaults: true },
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'proposed' } });
    const proposalId = (res as { value: { proposalId: string } }).value.proposalId;
    expect(loggedErrors).toHaveLength(0);
    expect(await trailCount(t.id)).toEqual([
      (before[0] as number) + 1,
      before[1],
      before[2],
      before[3],
    ]);
    expect(
      await rows(
        'select status, command_name, proposed_by, run_id::text as run_id, item_id::text as item_id from proposals where id = $1',
        [proposalId],
      ),
    ).toEqual([
      {
        status: 'pending',
        command_name: 'item.archive',
        proposed_by: 'anson',
        run_id: run,
        item_id: item.itemId,
      },
    ]);
    expect(
      await scalar<string | null>('select archived_at::text as v from items where id = $1', [
        item.itemId,
      ]),
    ).toBeNull();
  });

  it('fails closed, writing no proposal, when the run has no anson_runs row (P3-20)', async () => {
    const t = await teamBoard();
    const item = await newItem(t);
    const before = await trailCount(t.id);
    const res = await exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      anson({ runId: randomUUID() }),
      t.key,
      { defaults: true, noRun: true },
    );
    expectError(res, 'invalid_state');
    expect(loggedErrors).toHaveLength(0);
    expect(await trailCount(t.id)).toEqual(before);
    expect(
      await scalar<number>('select count(*)::int as v from proposals where board_id = $1', [t.id]),
    ).toBe(0);
  });

  it('does not run the autonomy check for a user or the system, and not on the approved path', async () => {
    const t = await teamBoard({ mode: 'supervised' });
    const item = await newItem(t);
    expect(
      await exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: 1, changes: { title: 'By a person' } },
        user(U.member),
        t.key,
      ),
    ).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(await exec('rank.rebalance', {}, system, t.key)).toMatchObject({
      ok: true,
      value: { status: 'applied' },
    });
    // A call a person approved applies although the matrix says ask, and records the approver.
    const res = await acceptedCall(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 2,
      changes: { title: 'Approved' },
    });
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect((await eventsOf(t.id)).at(-1)).toMatchObject({
      actor_type: 'anson',
      approved_by: U.owner,
      run_id: acceptedRun,
    });
    expect(approvalCalls).toHaveLength(0);
    expect(proposalRequests).toHaveLength(0);
  });
});

describe('pause (REQ-AUTO-10)', () => {
  it('returns paused for every Anson write while paused; users and the system are unaffected', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    expect(await exec('anson.pause', {}, user(U.member), t.key)).toMatchObject({ ok: true });
    const before = await trailCount(t.id);
    const calls: [string, unknown][] = [
      ['item.create', { type: 'task', title: 'x' }],
      ['item.update', { itemId: item.itemId, expectedVersion: 1, changes: { title: 'y' } }],
      ['comment.add', { itemId: item.itemId, body: 'z' }],
      ['item.archive', { itemId: item.itemId, expectedVersion: 1 }],
      ['item.link', { fromItemId: item.itemId, toItemId: item.itemId, type: 'relates' }],
    ];
    for (const [name, input] of calls) {
      expectError(await exec(name, input, anson(), t.key), 'paused');
    }
    // Even a command Anson may not run at all: forbidden is decided first, never `applied`.
    expectError(
      await exec('board.update', { expectedVersion: 1, name: 'n' }, anson(), t.key),
      'forbidden',
    );
    expect(await trailCount(t.id)).toEqual(before);
    expect(proposalRequests).toHaveLength(0);

    expect(
      await exec(
        'comment.add',
        { itemId: item.itemId, body: 'A person writes' },
        user(U.member),
        t.key,
      ),
    ).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(await exec('rank.rebalance', {}, system, t.key)).toMatchObject({ ok: true });

    await exec('anson.resume', {}, user(U.member), t.key);
    expect(
      await exec('comment.add', { itemId: item.itemId, body: 'Back' }, anson(), t.key),
    ).toMatchObject({ ok: true, value: { status: 'applied' } });
  });

  it('applies a call a person approved while the board is paused', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    await exec('anson.pause', {}, user(U.member), t.key);
    expectError(
      await exec('comment.add', { itemId: item.itemId, body: 'no' }, anson(), t.key),
      'paused',
    );
    const res = await acceptedCall(t, 'comment.add', { itemId: item.itemId, body: 'yes' });
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect((await eventsOf(t.id)).at(-1)).toMatchObject({
      approved_by: U.owner,
      run_id: acceptedRun,
    });
  });

  it('returns paused, not a proposal, for an ask action on a Supervised board', async () => {
    const t = await teamBoard({ mode: 'supervised' });
    const item = await newItem(t);
    await exec('anson.pause', {}, user(U.member), t.key);
    const before = await trailCount(t.id);
    const res = await exec(
      'item.update',
      { itemId: item.itemId, expectedVersion: 1, changes: { title: 'Maybe' } },
      anson(),
      t.key,
    );
    expectError(res, 'paused');
    expect(proposalRequests).toHaveLength(0);
    expect(approvalCalls).toHaveLength(0);
    expect(await trailCount(t.id)).toEqual(before);
  });

  it('counts a paused attempt against the write limits', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    await exec('anson.pause', {}, user(U.member), t.key);
    const small = new WriteLimiter({ run: 2, minute: 60, hour: 300 });
    for (let i = 0; i < 2; i += 1) {
      expectError(
        await exec('item.create', { type: 'task', title: 'x' }, anson(), t.key, { limiter: small }),
        'paused',
      );
    }
    expectError(
      await exec('item.create', { type: 'task', title: 'x' }, anson(), t.key, { limiter: small }),
      'rate_limited',
    );
  });
});

describe('write limits (REQ-TOOL-04)', () => {
  it('stops a run at 25 writes: the 26th returns rate_limited and writes nothing', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    const actor = anson({ runId: randomUUID() });
    for (let i = 0; i < 25; i += 1) {
      clock.advance(5000); // 5 s apart: 25 calls stay under the minute limit of 60
      const res = await exec('comment.add', { itemId: item.itemId, body: `n${i}` }, actor, t.key);
      expect(res).toMatchObject({ ok: true });
    }
    const before = await trailCount(t.id);
    const refused = await exec('comment.add', { itemId: item.itemId, body: 'n26' }, actor, t.key);
    expect(refused).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
    const refusal = refused.ok ? { message: '' } : refused.error;
    expect(refusal.message).toContain('used all of its writes');
    expect(refusal).not.toHaveProperty('retryAfterMs');
    expect(await trailCount(t.id)).toEqual(before);
    // Another run on the same board goes on.
    expect(
      await exec(
        'comment.add',
        { itemId: item.itemId, body: 'other run' },
        anson({ runId: randomUUID() }),
        t.key,
      ),
    ).toMatchObject({ ok: true });
  });

  it('lets exactly 25 of a concurrent burst on one run apply', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    const actor = anson({ runId: randomUUID() });
    const results = await Promise.all(
      Array.from({ length: 40 }, (_v, i) =>
        exec('comment.add', { itemId: item.itemId, body: `burst ${i}` }, actor, t.key),
      ),
    );
    const applied = results.filter((r) => r.ok && r.value.status === 'applied');
    const limited = results.filter((r) => !r.ok && r.error.code === 'rate_limited');
    expect([applied.length, limited.length]).toEqual([25, 15]);
    expect(
      await scalar<number>(
        'select count(*)::int as v from comments where board_id = $1 and item_id = $2',
        [t.id, item.itemId],
      ),
    ).toBe(25);
  });

  it('counts every attempt of any outcome: validation failures, rejections, conflicts, blocks', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    await db.owner.query(
      `update autonomy_settings set level = 'never' where board_id = $1 and action_type = 'link_items'`,
      [t.id],
    );
    const tight = new WriteLimiter({ run: 6, minute: 60, hour: 300 });
    const o = { limiter: tight };
    const noReason = { ...anson(), reason: '' } as Actor;
    expectError(
      await exec('comment.add', { itemId: item.itemId, body: 'x' }, noReason, t.key, o),
      'validation_failed',
    );
    expectError(
      await exec('comment.add', { itemId: 'not-a-uuid', body: 'x' }, anson(), t.key, o),
      'validation_failed',
    );
    expectError(
      await exec('board.update', { expectedVersion: 1, name: 'n' }, anson(), t.key, o),
      'forbidden',
    );
    expectError(
      await exec(
        'item.update',
        { itemId: item.itemId, expectedVersion: 9, changes: { title: 'q' } },
        anson(),
        t.key,
        o,
      ),
      'version_conflict',
    );
    expectError(
      await exec(
        'item.link',
        { fromItemId: item.itemId, toItemId: randomUUID(), type: 'relates' },
        anson(),
        t.key,
        o,
      ),
      'not_found',
    );
    expectError(
      await exec('comment.add', { itemId: item.itemId, body: 'ok' }, anson(), t.key, o),
      'applied',
    );
    // Six attempts were made; none of them was a clean write but one.
    const seventh = await exec(
      'comment.add',
      { itemId: item.itemId, body: 'seventh' },
      anson(),
      t.key,
      o,
    );
    expect(seventh).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
  });

  it('limits a board to 60 writes a minute across runs, with the wait, and slides forward', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    const board = new WriteLimiter({ run: 25, minute: 4, hour: 300 });
    const o = { limiter: board };
    for (let i = 0; i < 4; i += 1) {
      expect(
        await exec(
          'comment.add',
          { itemId: item.itemId, body: `c${i}` },
          anson({ runId: randomUUID() }),
          t.key,
          o,
        ),
      ).toMatchObject({ ok: true });
      clock.advance(1000);
    }
    const refused = await exec(
      'comment.add',
      { itemId: item.itemId, body: 'c5' },
      anson({ runId: randomUUID() }),
      t.key,
      o,
    );
    expect(refused).toMatchObject({
      ok: false,
      error: { code: 'rate_limited', retryAfterMs: 56_000 },
    });
    clock.advance(56_000);
    expect(
      await exec(
        'comment.add',
        { itemId: item.itemId, body: 'c6' },
        anson({ runId: randomUUID() }),
        t.key,
        o,
      ),
    ).toMatchObject({ ok: true });
  });

  it('limits a board to 300 writes an hour (custom hour limit, no waiting)', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    const hourly = new WriteLimiter({ run: 25, minute: 60, hour: 5 });
    const o = { limiter: hourly };
    for (let i = 0; i < 5; i += 1) {
      clock.advance(5 * 60_000);
      expect(
        await exec(
          'comment.add',
          { itemId: item.itemId, body: `h${i}` },
          anson({ runId: randomUUID() }),
          t.key,
          o,
        ),
      ).toMatchObject({ ok: true });
    }
    expectError(
      await exec(
        'comment.add',
        { itemId: item.itemId, body: 'h6' },
        anson({ runId: randomUUID() }),
        t.key,
        o,
      ),
      'rate_limited',
    );
    clock.advance(40 * 60_000);
    expect(
      await exec(
        'comment.add',
        { itemId: item.itemId, body: 'h7' },
        anson({ runId: randomUUID() }),
        t.key,
        o,
      ),
    ).toMatchObject({ ok: true });
  });

  it('keeps a separate window per board', async () => {
    const a = await teamBoard({ autonomy: 'open' });
    const b = await teamBoard({ autonomy: 'open' });
    const ia = await newItem(a);
    const ib = await newItem(b);
    const one = new WriteLimiter({ run: 25, minute: 1, hour: 300 });
    const o = { limiter: one };
    expect(
      await exec(
        'comment.add',
        { itemId: ia.itemId, body: 'a' },
        anson({ runId: randomUUID() }),
        a.key,
        o,
      ),
    ).toMatchObject({ ok: true });
    expectError(
      await exec(
        'comment.add',
        { itemId: ia.itemId, body: 'a2' },
        anson({ runId: randomUUID() }),
        a.key,
        o,
      ),
      'rate_limited',
    );
    expect(
      await exec(
        'comment.add',
        { itemId: ib.itemId, body: 'b' },
        anson({ runId: randomUUID() }),
        b.key,
        o,
      ),
    ).toMatchObject({ ok: true });
  });

  it('does not charge users, the system or an approved call', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    const none = new WriteLimiter({ run: 1, minute: 1, hour: 1 });
    const o = { limiter: none };
    for (let i = 0; i < 3; i += 1) {
      expect(
        await exec('comment.add', { itemId: item.itemId, body: `u${i}` }, user(U.member), t.key, o),
      ).toMatchObject({ ok: true });
      expect(await exec('rank.rebalance', {}, system, t.key, o)).toMatchObject({ ok: true });
      expect(
        await acceptedCall(
          t,
          'comment.add',
          { itemId: item.itemId, body: `p${i}` },
          undefined,
          none,
        ),
      ).toMatchObject({ ok: true });
    }
    expect(none.size()).toEqual({ boards: 0, runs: 0 });
  });
});

describe('budget (design 4.2 step 2)', () => {
  async function runRow(boardId: string, runId: string, tokensIn: number, tokensOut: number) {
    await db.owner.query(
      `insert into anson_runs (id, board_id, trigger_type, trigger_ref, task, tier, tokens_in, tokens_out)
       values ($1, $2, 'request', 'msg-1', 'chat', 'planner', $3, $4)`,
      [runId, boardId, tokensIn, tokensOut],
    );
  }

  it('refuses a write once the run has used its token budget, and only that run', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    await db.owner.query('update boards set budget_run_tokens = 1000 where id = $1', [t.id]);
    const over = randomUUID();
    const under = randomUUID();
    await runRow(t.id, over, 600, 400);
    await runRow(t.id, under, 600, 399);
    const before = await trailCount(t.id);
    const res = await exec(
      'comment.add',
      { itemId: item.itemId, body: 'x' },
      anson({ runId: over }),
      t.key,
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'budget_exceeded' } });
    expect(await trailCount(t.id)).toEqual(before);
    expect(
      await exec('comment.add', { itemId: item.itemId, body: 'x' }, anson({ runId: under }), t.key),
    ).toMatchObject({ ok: true });
    // A person is not limited by the run's budget, nor is a call a person approved.
    expect(
      await exec('comment.add', { itemId: item.itemId, body: 'p' }, user(U.member), t.key),
    ).toMatchObject({ ok: true });
    expect(
      await acceptedCall(t, 'comment.add', { itemId: item.itemId, body: 'a' }, over),
    ).toMatchObject({ ok: true });
  });

  it('fails closed for a run with no row, the run of another board, and a run that is not running', async () => {
    const t = await teamBoard({ autonomy: 'open' });
    const other = await teamBoard({ autonomy: 'open' });
    const item = await newItem(t);
    const before = await trailCount(t.id);
    const write = (runId: string) =>
      exec('comment.add', { itemId: item.itemId, body: 'x' }, anson({ runId }), t.key, {
        noRun: true,
      });
    // No row at all: a made-up id.
    expect(await write(randomUUID())).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    // A row on another board does not count on this one.
    const foreign = randomUUID();
    await runRow(other.id, foreign, 0, 0);
    expect(await write(foreign)).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    // A run that finished (cancelled, paused, budget stop) cannot write any more.
    for (const status of ['succeeded', 'failed', 'cancelled', 'budget_exceeded', 'paused']) {
      const done = randomUUID();
      await db.owner.query(
        `insert into anson_runs (id, board_id, trigger_type, trigger_ref, task, tier, status, finished_at)
         values ($1, $2, 'request', 'msg-1', 'chat', 'planner', $3, now())`,
        [done, t.id, status],
      );
      expect(await write(done)).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    }
    expect(await trailCount(t.id)).toEqual(before);
    // A running run of this board writes.
    const live = randomUUID();
    await runRow(t.id, live, 0, 0);
    expect(await write(live)).toMatchObject({ ok: true });
  });
});

describe('hard limits (REQ-AUTO-04): Anson cannot, in any mode and for any setting', () => {
  const MODES = ['autopilot', 'supervised'] as const;

  it.each(MODES)(
    'change members, roles, its own autonomy or budget (%s, every row auto)',
    async (mode) => {
      const t = await teamBoard({ mode, autonomy: 'open' });
      const before = await trailCount(t.id);
      const matrix = await rows(
        'select action_type, level from autonomy_settings where board_id = $1 order by action_type',
        [t.id],
      );
      const budget = await rows(
        'select budget_run_tokens, budget_day_tokens, autonomy_mode, autonomy_custom from boards where id = $1',
        [t.id],
      );
      const members = await rows(
        'select user_id, role, removed_at from board_members where board_id = $1 order by user_id',
        [t.id],
      );
      const attempts: [string, unknown][] = [
        ['member.add', { userId: U.otherOwner, role: 'owner' }],
        ['member.setRole', { userId: ANSON_USER_ID, role: 'owner' }],
        ['member.setRole', { userId: U.member, role: 'owner' }],
        ['member.remove', { userId: U.member }],
        ['autonomy.setMode', { mode: mode === 'autopilot' ? 'supervised' : 'autopilot' }],
        ['autonomy.setLevel', { actionType: 'archive_item', level: 'auto' }],
        ['budget.set', { runTokens: 2_000_000, dayTokens: 200_000_000 }],
        ['anson.pause', {}],
        ['anson.resume', {}],
      ];
      for (const [name, input] of attempts) {
        expect({
          name,
          code: ((await exec(name, input, anson(), t.key)) as { error?: { code: string } }).error
            ?.code,
        }).toEqual({ name, code: 'forbidden' });
        expect(commandRegistry.get(name)?.ansonAllowed).toBe(false);
      }
      expect(await trailCount(t.id)).toEqual(before);
      expect(
        await rows(
          'select action_type, level from autonomy_settings where board_id = $1 order by action_type',
          [t.id],
        ),
      ).toEqual(matrix);
      expect(
        await rows(
          'select budget_run_tokens, budget_day_tokens, autonomy_mode, autonomy_custom from boards where id = $1',
          [t.id],
        ),
      ).toEqual(budget);
      expect(
        await rows(
          'select user_id, role, removed_at from board_members where board_id = $1 order by user_id',
          [t.id],
        ),
      ).toEqual(members);
    },
  );

  it('has no command that deletes data, and the runtime role has no DELETE grant', async () => {
    const names = commandRegistry.list().map((d) => d.name);
    expect(names.filter((n) => /delete|purge|destroy|drop|truncate|erase/i.test(n))).toEqual([]);
    const t = await teamBoard({ autonomy: 'open' });
    // A command name that does not exist cannot be run by Anson either.
    expectError(await exec('item.delete', { itemId: randomUUID() }, anson(), t.key), 'internal');
    for (const table of [
      'items',
      'comments',
      'events',
      'boards',
      'board_members',
      'proposals',
      'anson_runs',
      'autonomy_settings',
    ]) {
      await expect(db.app.query(`delete from ${table}`)).rejects.toThrow(/permission denied/);
    }
  });

  it('has no command that sends data anywhere: the Anson allow-list names and inputs carry no outbound target', () => {
    const outbound = /send|mail|webhook|notify|export|upload|post|publish|fetch|http|url|share/i;
    for (const def of commandRegistry.list().filter((d) => d.ansonAllowed)) {
      expect({ name: def.name, outbound: outbound.test(def.name) }).toEqual({
        name: def.name,
        outbound: false,
      });
      const schema = JSON.stringify(z.toJSONSchema(def.input, { unrepresentable: 'any' }));
      expect({
        name: def.name,
        mentions:
          /"(format":"(uri|url|email)|[a-zA-Z]*(url|Url|URL|webhook|email|endpoint)[a-zA-Z]*":)/.test(
            schema,
          ),
      }).toEqual({
        name: def.name,
        mentions: false,
      });
    }
  });

  it('acts only on the run’s board: another board is not_found, and an id from another board is not_found', async () => {
    const mine = await teamBoard({ autonomy: 'open' });
    const theirs = await teamBoard({ autonomy: 'open' });
    const theirItem = await newItem(theirs);
    const beforeTheirs = await trailCount(theirs.id);

    // Anson is not a member of that board (removed), so the board does not exist for it.
    await db.owner.query(
      'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
      [theirs.id, ANSON_USER_ID],
    );
    expectError(
      await exec('comment.add', { itemId: theirItem.itemId, body: 'x' }, anson(), theirs.key),
      'not_found',
    );
    expectError(
      await exec('item.create', { type: 'task', title: 'x' }, anson(), 'NOSUCHBOARD'),
      'not_found',
    );
    // Restored membership does not let the run reach the other board through this board's key.
    await db.owner.query(
      'update board_members set removed_at = null where board_id = $1 and user_id = $2',
      [theirs.id, ANSON_USER_ID],
    );

    for (const [name, input] of [
      ['comment.add', { itemId: theirItem.itemId, body: 'x' }],
      [
        'item.update',
        { itemId: theirItem.itemId, expectedVersion: 1, changes: { title: 'hijack' } },
      ],
      ['item.archive', { itemId: theirItem.itemId, expectedVersion: 1 }],
      ['item.setSprint', { itemId: theirItem.itemId, expectedVersion: 1, sprintId: null }],
    ] as [string, unknown][]) {
      const res = await exec(name, input, anson(), mine.key);
      expect({ name, code: res.ok ? 'applied' : res.error.code }).toEqual({
        name,
        code: 'not_found',
      });
    }
    expect(await trailCount(theirs.id)).toEqual(beforeTheirs);

    // Sprint ids, parent ids and link targets of the other board.
    const sprint = await exec(
      'sprint.create',
      { startDate: '2026-12-21' },
      user(U.member),
      theirs.key,
    );
    const theirSprint = (sprint as { value: { value: { sprintId: string } } }).value.value.sprintId;
    const myItem = await newItem(mine);
    const beforeAll = [await trailCount(theirs.id), await trailCount(mine.id)];
    for (const [name, input] of [
      ['item.create', { type: 'task', title: 'x', parentId: theirItem.itemId }],
      ['item.create', { type: 'task', title: 'x', sprintId: theirSprint }],
      [
        'item.update',
        { itemId: myItem.itemId, expectedVersion: 1, changes: { parentId: theirItem.itemId } },
      ],
      ['item.setSprint', { itemId: myItem.itemId, expectedVersion: 1, sprintId: theirSprint }],
      ['item.link', { fromItemId: myItem.itemId, toItemId: theirItem.itemId, type: 'relates' }],
      ['item.link', { fromItemId: theirItem.itemId, toItemId: myItem.itemId, type: 'relates' }],
      ['sprint.update', { sprintId: theirSprint, expectedVersion: 1, goal: 'hijack' }],
      ['sprint.start', { sprintId: theirSprint, expectedVersion: 1, allowEmpty: true }],
      ['sprint.complete', { sprintId: theirSprint, expectedVersion: 1 }],
      [
        'sprint.setCapacity',
        { sprintId: theirSprint, userId: U.member, daysOff: 0, focusFactor: 0.8 },
      ],
    ] as [string, unknown][]) {
      const res = await exec(name, input, anson(), mine.key);
      expect({ name, code: res.ok ? 'applied' : res.error.code }).toEqual({
        name,
        code: 'not_found',
      });
    }
    expect([await trailCount(theirs.id), await trailCount(mine.id)]).toEqual(beforeAll);
    expect(
      await scalar<string>('select title as v from items where id = $1', [theirItem.itemId]),
    ).toBe('A task');
  });
});
