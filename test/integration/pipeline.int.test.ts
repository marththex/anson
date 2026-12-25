import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { mintOnBehalfOf } from '../../src/server/commands/on-behalf-of';
import type { OnBehalfOf } from '../../src/server/commands/on-behalf-of';
import { executeCommand } from '../../src/server/commands/pipeline';
import { WriteLimiter } from '../../src/server/commands/write-limits';
import type { CommandRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { createPool } from '../../src/server/db/pool';
import type { Pool } from '../../src/server/db/pool';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { AUTONOMY_ACTION_TYPES, SUPERVISED_PRESET } from '../../src/shared/autonomy';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { updateUser } from '../../src/server/auth/users';
import {
  TEST_COMMANDS,
  FAULT_MODES,
  CHILD_MODES,
  flakyState,
  lockedUsers,
  testRegistry,
} from '../support/pipeline-commands';
import type { FaultMode } from '../support/pipeline-commands';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import { seedProposal } from '../support/proposals';
import type { TestDb } from '../support/db';

const ID = {
  admin: '10000000-0000-4000-8000-000000000001',
  owner: '10000000-0000-4000-8000-000000000002',
  member: '10000000-0000-4000-8000-000000000003',
  viewer: '10000000-0000-4000-8000-000000000004',
  stranger: '10000000-0000-4000-8000-000000000005',
  removed: '10000000-0000-4000-8000-000000000006',
  inactive: '10000000-0000-4000-8000-000000000007',
  otherAdmin: '10000000-0000-4000-8000-000000000008',
  board: '20000000-0000-4000-8000-000000000001',
  archived: '20000000-0000-4000-8000-000000000002',
  item: '30000000-0000-4000-8000-000000000001',
  column: '40000000-0000-4000-8000-000000000001',
};
const RUN_ID = '50000000-0000-4000-8000-000000000001';
const START = new Date('2026-03-04T05:06:07.000Z');

let db: TestDb;
let registry: CommandRegistry;
let clock: FakeClock;
let limiter: WriteLimiter;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const anson = (reason = 'Checking the board'): Actor => ({
  type: 'anson',
  runId: RUN_ID,
  trigger: { type: 'request', ref: 'msg-1' },
  reason,
});
const system: Actor = { type: 'system', job: 'housekeeping' };

function ctxFor(
  actor: Actor,
  boardKey = 'PIPE',
  extra: Partial<CommandContext> = {},
): CommandContext {
  return {
    actor,
    boardKey,
    clock,
    requestId: 'req-test-1',
    pool: db.app,
    anson: { writeLimiter: limiter },
    ...extra,
  };
}

async function exec(name: string, input: unknown, actor: Actor, boardKey = 'PIPE') {
  return executeCommand(
    name,
    input,
    ctxFor(await withRun(db, actor, boardKey), boardKey),
    registry,
  );
}

interface EventRow {
  id: string;
  board_id: string;
  occurred_at: Date;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  type: string;
  actor_type: string;
  actor_id: string | null;
  approved_by: string | null;
  trigger_type: string | null;
  trigger_ref: string | null;
  reason: string | null;
  run_id: string | null;
  command_id: string;
  undoable: boolean;
  payload: Record<string, unknown>;
}

async function allEvents(): Promise<EventRow[]> {
  const res = await db.owner.query<EventRow>(
    'select id::text as id, board_id, occurred_at, entity_type, entity_id, item_id, type, actor_type, actor_id, approved_by, trigger_type, trigger_ref, reason, run_id, command_id, undoable, payload from events e order by e.id',
  );
  return res.rows;
}

async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  const res = await db.owner.query<{ v: T }>(sql, values);
  return (res.rows[0] as { v: T }).v;
}

const boardVersion = (): Promise<number> =>
  scalar<number>('select version as v from boards where id = $1', [ID.board]);
const boardName = (): Promise<string> =>
  scalar<string>('select name as v from boards where id = $1', [ID.board]);
const eventCount = (): Promise<number> => scalar<number>('select count(*)::int as v from events');
const auditCount = (): Promise<number> =>
  scalar<number>('select count(*)::int as v from audit_log');

async function setBoard(sql: string, values: unknown[] = []): Promise<void> {
  await db.owner.query(sql, values);
}

/** Collects `anson_board` notifications on a dedicated connection. */
async function listen(): Promise<{ messages: Record<string, unknown>[]; stop(): Promise<void> }> {
  const client = new pg.Client({ connectionString: db.appUrl });
  await client.connect();
  const messages: Record<string, unknown>[] = [];
  client.on('notification', (n) => {
    messages.push(JSON.parse(n.payload ?? '{}') as Record<string, unknown>);
  });
  await client.query('LISTEN anson_board');
  return {
    messages,
    stop: async () => {
      await client.end();
    },
  };
}

/** Polls until some session waits for a lock (the command under test queued behind the holder). */
async function waitUntilBlocked(): Promise<void> {
  const end = Date.now() + 5000;
  for (;;) {
    const waiting = await scalar<number>(
      `select count(*)::int as v from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    if (waiting > 0) return;
    if (Date.now() > end) throw new Error('nothing is waiting for a lock');
    await sleep(10);
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitFor(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  registry = testRegistry();
  const insertUser = (id: string, name: string, role: 'admin' | 'user', active = true) =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, $4)`,
      [id, name, role, active],
    );
  await insertUser(ID.admin, 'admin', 'admin');
  await insertUser(ID.otherAdmin, 'admin2', 'admin');
  await insertUser(ID.owner, 'owner', 'user');
  await insertUser(ID.member, 'member', 'user');
  await insertUser(ID.viewer, 'viewer', 'user');
  await insertUser(ID.stranger, 'stranger', 'user');
  await insertUser(ID.removed, 'removed', 'user');
  await insertUser(ID.inactive, 'inactive', 'user', false);

  for (const [id, key] of [
    [ID.board, 'PIPE'],
    [ID.archived, 'ARCH'],
  ] as const) {
    await db.owner.query(
      `insert into boards (id, key, name, timezone, working_days, sprint_length_days,
         sprint_start_dow, autonomy_mode, created_by)
       values ($1, $2, $2, 'UTC', '{1,2,3,4,5}', 14, 1, 'supervised', $3)`,
      [id, key, ID.owner],
    );
    await db.owner.query('insert into board_state (board_id) values ($1)', [id]);
    // The matrix a board gets at creation (these boards are inserted directly).
    await db.owner.query(
      `insert into autonomy_settings (board_id, action_type, level)
       select $1, t.a, t.l from unnest($2::text[], $3::text[]) as t(a, l)`,
      [id, [...AUTONOMY_ACTION_TYPES], AUTONOMY_ACTION_TYPES.map((t) => SUPERVISED_PRESET[t])],
    );
    const members: [string, string, string | null][] = [
      [ID.owner, 'owner', null],
      [ID.member, 'member', null],
      [ID.viewer, 'viewer', null],
      [ID.inactive, 'member', null],
      [ANSON_USER_ID, 'member', null],
      [ID.removed, 'member', '2026-01-01T00:00:00Z'],
    ];
    for (const [userId, role, removedAt] of members) {
      await db.owner.query(
        `insert into board_members (board_id, user_id, role, removed_at, added_by)
         values ($1, $2, $3, $4, $5)`,
        [id, userId, role, removedAt, ID.owner],
      );
    }
  }
  await db.owner.query('update boards set archived_at = now() where id = $1', [ID.archived]);
  await db.owner.query(
    `insert into columns (id, board_id, name, status_group, rank) values ($1, $2, 'To Do', 'todo', 'V')`,
    [ID.column, ID.board],
  );
  await db.owner.query(
    `insert into items (id, board_id, number, key, type, title, column_id, rank, created_by)
     values ($1, $2, 1, 'PIPE-1', 'story', 'An item', $3, 'V', $4)`,
    [ID.item, ID.board, ID.column, ID.owner],
  );
});

afterAll(async () => {
  await db.drop();
});

beforeEach(() => {
  clock = fakeClock(START);
  limiter = new WriteLimiter();
});

describe('step 1: validation', () => {
  it('rejects an unknown key with its path and changes nothing', async () => {
    const before = await boardVersion();
    const res = await exec(
      'test.rename',
      { name: 'x', expectedVersion: before, extra: 1 },
      user(ID.member),
    );
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'extra' }] },
    });
    expect(await boardVersion()).toBe(before);
  });

  it('rejects a wrong type with the field path', async () => {
    const res = await exec('test.rename', { name: 5, expectedVersion: 'one' }, user(ID.member));
    expect(res.ok).toBe(false);
    if (!res.ok)
      expect(res.error.fields?.map((f) => f.path).sort()).toEqual(['expectedVersion', 'name']);
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['blank', '   '],
    ['too long', 'x'.repeat(201)],
  ])('requires an Anson reason of 1 to 200 characters (%s)', async (_label, reason) => {
    const actor = { ...anson(), reason } as Actor;
    const res = await exec('test.read', {}, actor);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'reason' }] },
    });
  });

  it('accepts a 200 character reason and rejects a bad run id or trigger', async () => {
    expect((await exec('test.touchItem', { itemId: ID.item }, anson('x'.repeat(200)))).ok).toBe(
      true,
    );
    const bad = {
      ...anson(),
      runId: 'nope',
      trigger: { type: 'manual', ref: '' },
    } as unknown as Actor;
    const res = await exec('test.read', {}, bad);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.fields?.map((f) => f.path).sort()).toEqual([
        'actor.runId',
        'actor.trigger.ref',
        'actor.trigger.type',
      ]);
    }
  });

  it('reports input and Anson field errors together', async () => {
    const res = await exec('test.rename', { name: '' }, { ...anson(), reason: '' } as Actor);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      const paths = res.error.fields?.map((f) => f.path) ?? [];
      expect(paths).toEqual(expect.arrayContaining(['name', 'expectedVersion', 'reason']));
    }
  });
});

describe('step 2: board context and permission', () => {
  it('returns not_found to a non-member for every command, the same as a missing board', async () => {
    const inputs: Record<string, unknown> = {
      'test.rename': { name: 'x', expectedVersion: 1 },
      'test.quiet': { retroId: randomUUID() },
      'test.touchItem': { itemId: ID.item },
      'test.fault': { mode: 'throw' },
      'test.touchImplicit': { itemId: ID.item },
      'test.lockUsers': { userIds: [] },
      'test.composite': { name: 'x', expectedVersion: 1, child: 'ok' },
      'test.dbError': { mode: 'unique' },
    };
    for (const def of TEST_COMMANDS.filter((d) => d.scope === 'board')) {
      const input = inputs[def.name] ?? {};
      const before = await eventCount();
      const res = await exec(def.name, input, user(ID.stranger));
      expect(res).toMatchObject({ ok: false, error: { code: 'not_found' } });
      expect(await eventCount()).toBe(before);
    }
    const missing = await exec('test.read', {}, user(ID.stranger), 'NOPE');
    const hidden = await exec('test.read', {}, user(ID.stranger));
    expect(missing).toEqual(hidden);
  });

  it('treats a removed member like a stranger', async () => {
    const res = await exec('test.read', {}, user(ID.removed));
    expect(res).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('lets a viewer read but forbids a member command', async () => {
    expect((await exec('test.read', {}, user(ID.viewer))).ok).toBe(true);
    const before = await boardVersion();
    const res = await exec('test.rename', { name: 'v', expectedVersion: before }, user(ID.viewer));
    expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await boardVersion()).toBe(before);
  });

  it('lets a viewer use a viewer command with no event', async () => {
    const res = await exec('test.quiet', { retroId: randomUUID() }, user(ID.viewer));
    expect(res.ok).toBe(true);
  });

  it('forbids a member an owner command and allows the owner', async () => {
    expect(await exec('test.ownerOnly', {}, user(ID.member))).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect((await exec('test.ownerOnly', {}, user(ID.owner))).ok).toBe(true);
  });

  it('lets an instance Admin act as Owner, member of the board or not', async () => {
    expect((await exec('test.ownerOnly', {}, user(ID.admin, 'admin'))).ok).toBe(true);
    await db.owner.query(
      `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'viewer', $3)
       on conflict do nothing`,
      [ID.board, ID.otherAdmin, ID.owner],
    );
    expect((await exec('test.ownerOnly', {}, user(ID.otherAdmin, 'admin'))).ok).toBe(true);
    expect(
      (
        await exec(
          'test.rename',
          { name: 'PIPE', expectedVersion: await boardVersion() },
          user(ID.otherAdmin),
        )
      ).ok,
    ).toBe(true);
  });

  it('reads the instance role from the database, not from the caller', async () => {
    // Claims admin, is a plain user and not a member.
    expect(await exec('test.read', {}, user(ID.stranger, 'admin'))).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    // Claims user, is an admin.
    expect((await exec('test.ownerOnly', {}, user(ID.admin, 'user'))).ok).toBe(true);
  });

  it('answers an inactive or unknown user, and Anson’s id as a user, like a missing board', async () => {
    const missing = await exec('test.read', {}, user(ID.member), 'NOPE');
    for (const userId of [ID.inactive, randomUUID(), ANSON_USER_ID]) {
      expect(await exec('test.read', {}, user(userId))).toEqual(missing);
    }
    expect(missing).toMatchObject({ ok: false, error: { code: 'not_found' } });
  });

  it('rejects writes on an archived board, except restore by an Admin', async () => {
    for (const actor of [user(ID.owner), user(ID.member), user(ID.admin, 'admin'), anson()]) {
      const res = await exec('test.rename', { name: 'x', expectedVersion: 1 }, actor, 'ARCH');
      expect(res).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    }
    expect(await exec('test.read', {}, user(ID.member), 'ARCH')).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    // The board's Owner who is not an Admin cannot restore.
    expect(await exec('test.restore', {}, user(ID.owner), 'ARCH')).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await exec('test.restore', {}, anson(), 'ARCH')).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    // A stranger still gets not_found.
    expect(await exec('test.restore', {}, user(ID.stranger), 'ARCH')).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    const res = await exec('test.restore', {}, user(ID.admin, 'admin'), 'ARCH');
    expect(res.ok).toBe(true);
    expect(
      await scalar<boolean>('select archived_at is null as v from boards where id = $1', [
        ID.archived,
      ]),
    ).toBe(true);
    await setBoard('update boards set archived_at = now() where id = $1', [ID.archived]);
  });

  it('keeps system-only commands from users and system out of other commands', async () => {
    expect(await exec('test.systemOnly', {}, user(ID.owner))).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await exec('test.systemOnly', {}, anson())).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    const ok = await exec('test.systemOnly', {}, system);
    expect(ok.ok).toBe(true);
    expect(await exec('test.rename', { name: 'x', expectedVersion: 1 }, system)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });
});

describe('Anson callers', () => {
  it('forbids a command that is not ansonAllowed', async () => {
    expect(await exec('test.ansonDenied', {}, anson())).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(await exec('test.ansonDenied', {}, user(ID.member))).toMatchObject({ ok: true });
  });

  it('returns not_found when Anson is not a member of the board', async () => {
    await setBoard(
      'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
      [ID.board, ANSON_USER_ID],
    );
    try {
      expect(await exec('test.rename', { name: 'x', expectedVersion: 1 }, anson())).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
    } finally {
      await setBoard(
        'update board_members set removed_at = null where board_id = $1 and user_id = $2',
        [ID.board, ANSON_USER_ID],
      );
    }
  });

  it('returns paused while the board is paused, and skips the pause when a person approved', async () => {
    const proposalId = await seedProposal(db, {
      boardId: ID.board,
      command: 'test.touchItem',
      input: { itemId: ID.item },
    });
    await setBoard('update board_state set anson_paused = true where board_id = $1', [ID.board]);
    try {
      expect(await exec('test.touchItem', { itemId: ID.item }, anson())).toMatchObject({
        ok: false,
        error: { code: 'paused' },
      });
      // A user is not affected by the pause.
      expect((await exec('test.touchItem', { itemId: ID.item }, user(ID.member))).ok).toBe(true);
      const approved = await exec('proposal.accept', { proposalId }, user(ID.member));
      expect(approved.ok).toBe(true);
      expect((await allEvents()).filter((e) => e.type === 'test.touched').at(-1)).toMatchObject({
        actor_type: 'anson',
        approved_by: ID.member,
        run_id: expect.any(String) as string,
      });
    } finally {
      await setBoard('update board_state set anson_paused = false where board_id = $1', [ID.board]);
    }
  });

  it('checks the approver against the stored command’s minRole', async () => {
    const accept = async (approver: Actor, command = 'test.ansonOwnerOnly') => {
      const proposalId = await seedProposal(db, { boardId: ID.board, command, input: {} });
      return { proposalId, res: await exec('proposal.accept', { proposalId }, approver) };
    };
    const status = (id: string): Promise<string> =>
      scalar<string>('select status as v from proposals where id = $1', [id]);

    // A Viewer cannot decide proposals at all; a stranger or a deactivated user finds no board.
    const viewer = await accept(user(ID.viewer));
    expect(viewer.res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await accept(user(ID.stranger))).toMatchObject({
      res: { ok: false, error: { code: 'not_found' } },
    });
    expect((await accept(user(ID.inactive))).res.ok).toBe(false);
    // A Member can decide proposals but not run an Owner-only stored command.
    const member = await accept(user(ID.member));
    expect(member.res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await status(member.proposalId)).toBe('pending');
    // An Owner can, and so can an instance Admin (who acts as Owner).
    for (const approver of [user(ID.owner), user(ID.admin, 'admin')]) {
      const done = await accept(approver);
      expect(done.res.ok).toBe(true);
      expect(await status(done.proposalId)).toBe('accepted');
    }
    // The approver does not make an Anson-forbidden command allowed.
    const denied = await accept(user(ID.owner), 'test.ansonDenied');
    expect(denied.res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(await status(denied.proposalId)).toBe('pending');
    const row = (await allEvents()).filter((e) => e.type === 'test.owned').at(-1);
    expect(row).toMatchObject({ actor_type: 'anson', approved_by: ID.admin });
  });
});

describe('steps 3 and 4: version check, bump, counters', () => {
  it('bumps the version by exactly one and records the change in one event', async () => {
    const v = await boardVersion();
    const res = await exec('test.rename', { name: 'Renamed', expectedVersion: v }, user(ID.member));
    expect(res.ok).toBe(true);
    if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
    expect(res.value.value).toEqual({ version: v + 1 });
    expect(await boardVersion()).toBe(v + 1);
    expect(await boardName()).toBe('Renamed');
    const rows = await allEvents();
    const ev = rows.at(-1) as EventRow;
    expect(res.value.eventIds).toEqual([Number(ev.id)]);
    expect(ev).toMatchObject({
      board_id: ID.board,
      type: 'test.renamed',
      entity_type: 'board',
      entity_id: ID.board,
      undoable: true,
      payload: { before: { name: expect.any(String) as string }, after: { name: 'Renamed' } },
    });
  });

  it('returns version_conflict with the current values and writes nothing', async () => {
    const v = await boardVersion();
    const name = await boardName();
    const events = await eventCount();
    const res = await exec(
      'test.rename',
      { name: 'Stale', expectedVersion: v - 1 },
      user(ID.member),
    );
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { name, version: v } },
    });
    expect(await boardVersion()).toBe(v);
    expect(await boardName()).toBe(name);
    expect(await eventCount()).toBe(events);
  });

  it('gives one success and one conflict for two edits from the same version', async () => {
    const v = await boardVersion();
    const [a, b] = await Promise.all([
      exec('test.rename', { name: 'Edit A', expectedVersion: v }, user(ID.member)),
      exec('test.rename', { name: 'Edit B', expectedVersion: v }, user(ID.owner)),
    ]);
    const results = [a, b];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const loser = results.find((r) => !r.ok);
    expect(loser).toMatchObject({ ok: false, error: { code: 'version_conflict' } });
    const winnerName = a.ok ? 'Edit A' : 'Edit B';
    expect(await boardName()).toBe(winnerName);
    expect(await boardVersion()).toBe(v + 1);
    // The conflict carries the winner's values, so nothing was silently overwritten.
    if (loser && !loser.ok) {
      expect(loser.error.current).toEqual({ name: winnerName, version: v + 1 });
    }
  });

  it('never bumps boards.version for board_state counters, and numbers never repeat', async () => {
    const v = await boardVersion();
    const first = await scalar<number>(
      'select next_item_number as v from board_state where board_id = $1',
      [ID.board],
    );
    const results = await Promise.all(
      Array.from({ length: 8 }, () => exec('test.bumpCounter', {}, user(ID.member))),
    );
    const numbers = results.map((r) => {
      if (!r.ok || r.value.status !== 'applied') throw new Error('expected applied');
      return (r.value.value as { number: number }).number;
    });
    expect([...numbers].sort((x, y) => x - y)).toEqual(
      Array.from({ length: 8 }, (_, i) => first + i),
    );
    expect(await boardVersion()).toBe(v);
    expect(
      await scalar<number>('select next_item_number as v from board_state where board_id = $1', [
        ID.board,
      ]),
    ).toBe(first + 8);
  });

  it('orders event ids by commit: the lock serialises one board', async () => {
    await Promise.all(
      Array.from({ length: 10 }, () => exec('test.bumpCounter', {}, user(ID.member))),
    );
    const rows = (await allEvents()).filter((e) => e.type === 'test.counterBumped').slice(-10);
    const numbers = rows.map((r) => (r.payload.extra as { number: number }).number);
    // Event id order equals counter order: each command read the counter after the previous commit.
    expect(numbers).toEqual([...numbers].sort((x, y) => x - y));
  });

  it('serialises commands of the same board behind the lock', async () => {
    // A transaction holding the board lock delays a command until it commits.
    const holder = await db.owner.connect();
    await holder.query('BEGIN');
    await holder.query("select 1 from boards where key = 'PIPE' for no key update");
    let done = false;
    const pending = exec('test.read', {}, user(ID.member)).then((r) => {
      done = true;
      return r;
    });
    await waitUntilBlocked();
    expect(done).toBe(false);
    await holder.query('COMMIT');
    holder.release();
    expect((await pending).ok).toBe(true);
  });

  it('does not block another board', async () => {
    const holder = await db.owner.connect();
    await holder.query('BEGIN');
    await holder.query("select 1 from boards where key = 'PIPE' for no key update");
    try {
      const res = await exec('test.read', {}, user(ID.admin, 'admin'), 'ARCH').catch(() => null);
      expect(res).toMatchObject({ ok: false }); // archived, but it answered while PIPE was locked
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  });
});

describe('atomic state and events (fault injection)', () => {
  async function snapshot(): Promise<[number, string, number, number]> {
    return [await boardVersion(), await boardName(), await eventCount(), await auditCount()];
  }

  const expectations: Record<FaultMode, { code: string; leak?: string }> = {
    bad_event: { code: 'internal' },
    throw: { code: 'internal', leak: 'hunter2' },
    unique: { code: 'key_taken' },
    foreign_key: { code: 'invalid_parent' },
    check: { code: 'validation_failed' },
    bad_audit: { code: 'internal' },
    domain_error: { code: 'invalid_state' },
    event_for_missing_item: { code: 'internal' },
    unlisted_unique: { code: 'internal' },
    active_sprints: { code: 'internal' },
    retro_free_text: { code: 'internal' },
  };

  it.each(FAULT_MODES)('rolls everything back and maps the error (%s)', async (mode) => {
    const listener = await listen();
    const logged: unknown[] = [];
    try {
      const before = await snapshot();
      const res = await executeCommand(
        'test.fault',
        { mode },
        ctxFor(user(ID.member), 'PIPE', { logError: (e) => logged.push(e) }),
        registry,
      );
      const expected = expectations[mode];
      expect(res).toMatchObject({ ok: false, error: { code: expected.code } });
      expect(await snapshot()).toEqual(before);
      if (expected.code === 'internal' && !res.ok) {
        expect(res.error.message).toContain('req-test-1');
        expect(JSON.stringify(res.error)).not.toContain('hunter2');
        expect(JSON.stringify(res.error)).not.toMatch(/_pkey|_key|_fkey|_check/);
        expect(res.error.fields).toBeUndefined();
        expect(logged).toHaveLength(1);
      } else {
        expect(logged).toHaveLength(0);
      }
      // No constraint name reaches the client, listed or not.
      if (!res.ok) {
        expect(JSON.stringify(res.error)).not.toMatch(/boards_|board_members_/);
        expect(res.error.constraint).toBeUndefined();
      }
      await sleep(100);
      expect(listener.messages).toEqual([]);
    } finally {
      await listener.stop();
    }
  });

  it.each([
    ['unique', 'key_taken'],
    ['foreign_key', 'invalid_parent'],
    ['check', 'validation_failed'],
  ] as const)('scrubs an error Result a command returns from tryQuery (%s)', async (mode, code) => {
    const before = await snapshot();
    const res = await exec('test.dbError', { mode }, user(ID.member));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    // Exactly the client-safe shape: no constraint field, no constraint name in the message.
    expect(Object.keys(res.error).sort()).toEqual(['code', 'message']);
    expect(res.error.code).toBe(code);
    expect(res.error.message).not.toMatch(/_key|_fkey|_check|_pkey|boards_|board_members_|\(/);
    expect(JSON.stringify(res)).not.toMatch(/boards_key_unique|board_members_user_id_fkey/);
    expect(await snapshot()).toEqual(before);
  });

  it('returns internal for an unknown command name', async () => {
    const res = await exec('test.nothing', {}, user(ID.member));
    expect(res).toMatchObject({ ok: false, error: { code: 'internal' } });
  });

  it('commits the event and the change together on success', async () => {
    const before = await snapshot();
    const res = await exec(
      'test.rename',
      { name: 'Together', expectedVersion: before[0] },
      user(ID.member),
    );
    expect(res.ok).toBe(true);
    const after = await snapshot();
    expect(after[0]).toBe(before[0] + 1);
    expect(after[2]).toBe(before[2] + 1);
  });

  it('writes the audit row with the event, in the same transaction', async () => {
    const [, , events, audits] = await snapshot();
    const res = await exec('test.withAudit', {}, user(ID.owner));
    expect(res.ok).toBe(true);
    expect(await eventCount()).toBe(events + 1);
    expect(await auditCount()).toBe(audits + 1);
    const row = await db.owner.query(
      'select actor_id, action, board_id, occurred_at from audit_log order by id desc limit 1',
    );
    expect(row.rows[0]).toMatchObject({
      actor_id: ID.owner,
      action: 'board.updated',
      board_id: ID.board,
      occurred_at: START,
    });
  });
});

describe('notifications', () => {
  /** A pool whose COMMIT waits for `release()`, to look at the world just before commit. */
  function gatedPool(): {
    pool: Pool;
    atCommit: Promise<void>;
    release(): void;
    end(): Promise<void>;
  } {
    const pool = createPool(db.appUrl, { max: 2 });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const atCommit = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const connect = pool.connect.bind(pool) as (...args: unknown[]) => Promise<pg.PoolClient>;
    (pool as unknown as { connect: unknown }).connect = async (...args: unknown[]) => {
      // pool.query() calls connect with a callback: leave those plain queries alone.
      if (args.length > 0) return connect(...args);
      const client = await connect();
      const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        if (args[0] === 'COMMIT') {
          reached();
          return gate.then(() => query(...args));
        }
        return query(...args);
      };
      return client;
    };
    return { pool, atCommit, release, end: () => pool.end() };
  }

  it('sends pg_notify only once the transaction commits', async () => {
    const listener = await listen();
    const gated = gatedPool();
    try {
      const pending = executeCommand(
        'test.bumpCounter',
        {},
        ctxFor(user(ID.member), 'PIPE', { pool: gated.pool }),
        registry,
      );
      await gated.atCommit;
      await sleep(150);
      expect(listener.messages).toEqual([]);
      gated.release();
      const res = await pending;
      expect(res.ok).toBe(true);
      if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
      await waitFor(() => listener.messages.length === 1);
      expect(listener.messages[0]).toEqual({
        boardId: ID.board,
        eventId: res.value.eventIds[0],
        type: 'test.counterBumped',
        entityType: 'board',
        entityId: ID.board,
      });
    } finally {
      gated.release();
      await gated.end();
      await listener.stop();
    }
  });

  it('sends one notification per event, in event order', async () => {
    const listener = await listen();
    try {
      const res = await exec('test.touchItem', { itemId: ID.item }, user(ID.member));
      if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
      await waitFor(() => listener.messages.length === 2);
      expect(listener.messages.map((m) => m.eventId)).toEqual(res.value.eventIds);
      expect(listener.messages.map((m) => m.type)).toEqual(['test.touched', 'test.touchedAgain']);
    } finally {
      await listener.stop();
    }
  });

  it('sends a no-event notification with only the board id and the extra ids', async () => {
    const listener = await listen();
    try {
      const events = await eventCount();
      const retroId = randomUUID();
      const res = await exec('test.quiet', { retroId }, user(ID.viewer));
      expect(res.ok).toBe(true);
      await waitFor(() => listener.messages.length === 1);
      expect(listener.messages[0]).toEqual({ boardId: ID.board, retroId });
      expect(await eventCount()).toBe(events);
    } finally {
      await listener.stop();
    }
  });

  it('sends nothing for a rejected command', async () => {
    const listener = await listen();
    try {
      await exec('test.rename', { name: 'x', expectedVersion: 1 }, user(ID.viewer));
      await exec('test.rename', { name: 'x', expectedVersion: 99999 }, user(ID.member));
      await sleep(150);
      expect(listener.messages).toEqual([]);
    } finally {
      await listener.stop();
    }
  });
});

describe('event columns: command id, clock, actor rules', () => {
  it('gives the events of one command one command id and the injected clock time', async () => {
    clock = fakeClock('2031-02-03T04:05:06.789Z');
    const res = await exec('test.touchItem', { itemId: ID.item }, user(ID.member));
    if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
    const rows = (await allEvents()).filter(
      (e) => res.value.status === 'applied' && res.value.eventIds.includes(Number(e.id)),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.command_id).toBe(rows[1]?.command_id);
    expect(rows.map((r) => r.occurred_at.toISOString())).toEqual([
      '2031-02-03T04:05:06.789Z',
      '2031-02-03T04:05:06.789Z',
    ]);
    expect(Number(rows[0]?.id)).toBeLessThan(Number(rows[1]?.id));
  });

  it('uses a new command id per command and follows the clock', async () => {
    clock = fakeClock('2020-01-01T00:00:00Z');
    await exec('test.bumpCounter', {}, user(ID.member));
    clock.advance(3_600_000);
    await exec('test.bumpCounter', {}, user(ID.member));
    const rows = (await allEvents()).slice(-2);
    expect(rows[0]?.command_id).not.toBe(rows[1]?.command_id);
    expect(rows.map((r) => r.occurred_at.toISOString())).toEqual([
      '2020-01-01T00:00:00.000Z',
      '2020-01-01T01:00:00.000Z',
    ]);
  });

  it('records a user actor with no reason, no run and no Anson id', async () => {
    await exec('test.bumpCounter', {}, user(ID.member));
    const ev = (await allEvents()).at(-1) as EventRow;
    expect(ev).toMatchObject({
      actor_type: 'user',
      actor_id: ID.member,
      approved_by: null,
      trigger_type: 'manual',
      trigger_ref: null,
      reason: null,
      run_id: null,
    });
    expect(ev.actor_id).not.toBe(ANSON_USER_ID);
  });

  it('records an Anson actor with Anson’s id, trigger, run and reason, and marks the item', async () => {
    const res = await exec('test.touchItem', { itemId: ID.item }, anson('  Moving the story  '));
    if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
    const rows = (await allEvents()).filter(
      (e) => res.value.status === 'applied' && res.value.eventIds.includes(Number(e.id)),
    );
    for (const ev of rows) {
      expect(ev).toMatchObject({
        actor_type: 'anson',
        actor_id: ANSON_USER_ID,
        approved_by: null,
        trigger_type: 'request',
        trigger_ref: 'msg-1',
        reason: 'Moving the story',
        run_id: RUN_ID,
      });
    }
    const item = await db.owner.query<{ last_anson_event_id: string; version: number }>(
      'select last_anson_event_id::text, version from items where id = $1',
      [ID.item],
    );
    expect(item.rows[0]?.last_anson_event_id).toBe(String(res.value.eventIds[1]));
    expect(item.rows[0]?.version).toBe(1);
  });

  it('leaves items.last_anson_event_id alone for a user actor', async () => {
    const before = await scalar<string>(
      'select last_anson_event_id::text as v from items where id = $1',
      [ID.item],
    );
    await exec('test.touchItem', { itemId: ID.item }, user(ID.member));
    expect(
      await scalar<string>('select last_anson_event_id::text as v from items where id = $1', [
        ID.item,
      ]),
    ).toBe(before);
  });

  it('records a system actor with no actor id and the job as reference', async () => {
    await exec('test.systemOnly', {}, system);
    const ev = (await allEvents()).at(-1) as EventRow;
    expect(ev).toMatchObject({
      actor_type: 'system',
      actor_id: null,
      approved_by: null,
      trigger_type: null,
      trigger_ref: 'housekeeping',
      reason: null,
      run_id: null,
    });
  });

  it('keeps the schema rules the pipeline relies on', async () => {
    // actor_id is required for a user or Anson event (events_actor_id_check).
    await expect(
      db.owner.query(
        `insert into events (board_id, entity_type, type, actor_type, command_id, undoable, payload)
         values ($1, 'board', 'x', 'user', gen_random_uuid(), false, '{}')`,
        [ID.board],
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});

describe('board.create style commands', () => {
  it('creates the board, locks it first and writes its events and audit under the new id', async () => {
    const res = await executeCommand(
      'test.createBoard',
      { key: 'NEWB' },
      ctxFor(user(ID.member), ''),
      registry,
    );
    if (!res.ok || res.value.status !== 'applied') throw new Error(JSON.stringify(res));
    const { boardId } = res.value.value as { boardId: string };
    const ev = await db.owner.query<{ board_id: string; actor_id: string }>(
      'select board_id, actor_id from events where id = $1',
      [res.value.eventIds[0]],
    );
    expect(ev.rows[0]).toEqual({ board_id: boardId, actor_id: ID.member });
    const audit = await db.owner.query(
      'select board_id, actor_id from audit_log where board_id = $1',
      [boardId],
    );
    expect(audit.rows).toEqual([{ board_id: boardId, actor_id: ID.member }]);
  });

  it('maps a duplicate key and refuses Anson and the system', async () => {
    expect(
      await executeCommand(
        'test.createBoard',
        { key: 'NEWB' },
        ctxFor(user(ID.member), ''),
        registry,
      ),
    ).toMatchObject({ ok: false, error: { code: 'key_taken' } });
    for (const actor of [anson(), system]) {
      expect(
        await executeCommand('test.createBoard', { key: 'NEWC' }, ctxFor(actor, ''), registry),
      ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect(await scalar<number>("select count(*)::int as v from boards where key = 'NEWC'")).toBe(
      0,
    );
  });

  it('refuses an inactive user', async () => {
    expect(
      await executeCommand(
        'test.createBoard',
        { key: 'NEWD' },
        ctxFor(user(ID.inactive), ''),
        registry,
      ),
    ).toMatchObject({ ok: false, error: { code: 'unauthenticated' } });
  });
});

describe('review fixes', () => {
  it('answers a non-member at once while another transaction holds the board lock', async () => {
    const holder = await db.owner.connect();
    await holder.query('BEGIN');
    await holder.query("select 1 from boards where key = 'PIPE' for no key update");
    let timerId: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<string>((resolve) => {
        timerId = setTimeout(() => resolve('waited'), 1500);
      });
      for (const actor of [user(ID.stranger), user(ID.removed)]) {
        const res = await Promise.race([exec('test.read', {}, actor), timeout]);
        expect(res).toMatchObject({ ok: false, error: { code: 'not_found' } });
      }
      // A missing board answers at once too.
      const missing = await Promise.race([
        exec('test.read', {}, user(ID.stranger), 'NOPE'),
        timeout,
      ]);
      expect(missing).toMatchObject({ ok: false, error: { code: 'not_found' } });
    } finally {
      clearTimeout(timerId);
      await holder.query('ROLLBACK');
      holder.release();
    }
  });

  it('still checks membership under the lock (a member removed while waiting)', async () => {
    const holder = await db.owner.connect();
    await holder.query('BEGIN');
    await holder.query("select 1 from boards where key = 'PIPE' for no key update");
    await holder.query(
      'update board_members set removed_at = now() where board_id = $1 and user_id = $2',
      [ID.board, ID.viewer],
    );
    const pending = exec('test.read', {}, user(ID.viewer));
    await waitUntilBlocked();
    await holder.query('COMMIT');
    holder.release();
    try {
      expect(await pending).toMatchObject({ ok: false, error: { code: 'not_found' } });
    } finally {
      await setBoard(
        'update board_members set removed_at = null where board_id = $1 and user_id = $2',
        [ID.board, ID.viewer],
      );
    }
  });

  it('does not let a throwing logError escape', async () => {
    const res = await executeCommand(
      'test.fault',
      { mode: 'throw' },
      ctxFor(user(ID.member), 'PIPE', {
        logError: () => {
          throw new Error('logger down');
        },
      }),
      registry,
    );
    expect(res).toMatchObject({ ok: false, error: { code: 'internal' } });
  });

  it('refuses an approval handed to executeCommand, made or forged, before anything runs', async () => {
    const forged = { approvedBy: ID.owner, proposalId: randomUUID() } as unknown as OnBehalfOf;
    const made = mintOnBehalfOf(ID.owner, randomUUID());
    const events = await eventCount();
    for (const actor of [user(ID.member), anson(), system]) {
      for (const onBehalfOf of [made, forged]) {
        const res = await executeCommand(
          'test.touchItem',
          { itemId: ID.item },
          ctxFor(actor, 'PIPE', { onBehalfOf }),
          registry,
        );
        expect(res).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      }
    }
    expect(await eventCount()).toBe(events);
  });

  it('runs a proposable command as the system on behalf of an Owner, and only that', async () => {
    const proposalId = await seedProposal(db, {
      boardId: ID.board,
      proposedBy: 'system',
      command: 'test.proposable',
      input: {},
    });
    const res = await exec('proposal.accept', { proposalId }, user(ID.owner));
    expect(res.ok).toBe(true);
    expect((await allEvents()).filter((e) => e.type === 'test.proposed').at(-1)).toMatchObject({
      actor_type: 'system',
      actor_id: null,
      approved_by: ID.owner,
    });
    for (const [command, input] of [
      ['test.systemOnly', {}],
      ['test.rename', { name: 'x', expectedVersion: 1 }],
    ] as const) {
      // Not proposable: an approver does not let the system run it.
      const stored = await seedProposal(db, {
        boardId: ID.board,
        proposedBy: 'system',
        command,
        input,
      });
      const refused = await exec('proposal.accept', { proposalId: stored }, user(ID.owner));
      expect(refused).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    // Proposable, but without an approver the system is refused.
    expect(await exec('test.proposable', {}, system)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    // A Member cannot approve an Owner-level stored command.
    const ownerLevel = await seedProposal(db, {
      boardId: ID.board,
      proposedBy: 'system',
      command: 'test.proposable',
      input: {},
    });
    expect(
      await exec('proposal.accept', { proposalId: ownerLevel }, user(ID.member)),
    ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
  });

  it('re-runs the whole command after a serialization failure: one event set, one notify', async () => {
    const listener = await listen();
    const logged: unknown[] = [];
    try {
      flakyState.calls = [];
      flakyState.failuresLeft = 1;
      const events = await eventCount();
      const counter = await scalar<number>(
        'select next_item_number as v from board_state where board_id = $1',
        [ID.board],
      );
      const res = await executeCommand(
        'test.flaky',
        {},
        ctxFor(user(ID.member), 'PIPE', { logError: (e) => logged.push(e) }),
        registry,
      );
      expect(res.ok).toBe(true);
      if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
      expect(flakyState.calls).toHaveLength(2);
      expect(flakyState.calls[0]).toBe(flakyState.calls[1]);
      expect(await eventCount()).toBe(events + 1);
      // The failed attempt's counter update was rolled back: exactly one increment.
      expect(
        await scalar<number>('select next_item_number as v from board_state where board_id = $1', [
          ID.board,
        ]),
      ).toBe(counter + 1);
      expect((await allEvents()).at(-1)?.command_id).toBe(flakyState.calls[0]);
      await waitFor(() => listener.messages.length >= 1);
      await sleep(150);
      expect(listener.messages).toHaveLength(1);
      expect(listener.messages[0]).toMatchObject({
        eventId: res.value.eventIds[0],
        type: 'test.flaky',
      });
      expect(logged).toHaveLength(0);
    } finally {
      await listener.stop();
    }
  });
});

describe('review B fixes', () => {
  const counter = (): Promise<number> =>
    scalar<number>('select next_item_number as v from board_state where board_id = $1', [ID.board]);

  describe('lockUserIds', () => {
    it('hands the locked target users to the command', async () => {
      const res = await exec(
        'test.lockUsers',
        { userIds: [ID.owner, randomUUID(), ID.inactive] },
        user(ID.viewer),
      );
      if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
      // The owner is active; an unknown id has no row; the inactive user is locked but inactive.
      expect(res.value.value).toEqual([true, false, false]);
    });

    it('never deadlocks when transactions on two boards name overlapping users in opposite order', async () => {
      await db.owner.query(
        `insert into boards (id, key, name, timezone, working_days, sprint_length_days,
           sprint_start_dow, autonomy_mode, created_by)
         values (gen_random_uuid(), 'PIP2', 'Two', 'UTC', '{1,2,3,4,5}', 14, 1, 'supervised', $1)`,
        [ID.owner],
      );
      await db.owner.query(
        `insert into board_state (board_id) select id from boards where key = 'PIP2'`,
      );
      for (const id of [ID.member, ID.viewer]) {
        await db.owner.query(
          `insert into board_members (board_id, user_id, role, added_by)
           select id, $1, 'member', $2 from boards where key = 'PIP2'`,
          [id, ID.owner],
        );
      }
      lockedUsers.runs = 0;
      const jobs = Array.from({ length: 30 }, (_, i) =>
        i % 2 === 0
          ? exec('test.lockUsers', { userIds: [ID.owner, ID.viewer, ID.admin] }, user(ID.member))
          : exec(
              'test.lockUsers',
              { userIds: [ID.admin, ID.viewer, ID.owner] },
              user(ID.viewer),
              'PIP2',
            ),
      );
      const results = await Promise.all(jobs);
      expect(results.every((r) => r.ok)).toBe(true);
      // A deadlock would have made withTx re-run a command.
      expect(lockedUsers.runs).toBe(30);
    });

    it('takes its locks in the same order as updateUser', async () => {
      lockedUsers.runs = 0;
      const jobs: Promise<{ ok: boolean }>[] = [];
      for (let i = 0; i < 15; i += 1) {
        jobs.push(
          updateUser(db.app, ID.owner, ID.admin, { displayName: `Owner ${i}` }, clock),
          exec('test.lockUsers', { userIds: [ID.owner, ID.admin] }, user(ID.member)),
        );
      }
      const results = await Promise.all(jobs);
      expect(results.every((r) => r.ok)).toBe(true);
      expect(lockedUsers.runs).toBe(15);
    });
  });

  describe('applyCommand (a command running other commands)', () => {
    it('runs the steps in one transaction with one command id', async () => {
      const v = await boardVersion();
      const before = await counter();
      const res = await exec(
        'test.composite',
        { name: 'Composite', expectedVersion: v, child: 'ok' },
        user(ID.member),
      );
      if (!res.ok || res.value.status !== 'applied') throw new Error(JSON.stringify(res));
      expect(res.value.eventIds).toHaveLength(2);
      expect(await boardVersion()).toBe(v + 1);
      expect(await counter()).toBe(before + 1);
      const rows = (await allEvents()).filter((e) =>
        (res.value.status === 'applied' ? res.value.eventIds : []).includes(Number(e.id)),
      );
      expect(rows.map((r) => r.type)).toEqual(['test.renamed', 'test.counterBumped']);
      expect(rows[0]?.command_id).toBe(rows[1]?.command_id);
    });

    it.each(CHILD_MODES.filter((m) => m !== 'ok'))(
      'rolls the whole parent back when the third step fails (%s)',
      async (child) => {
        const v = await boardVersion();
        const name = await boardName();
        const before = await counter();
        const events = await eventCount();
        const res = await exec(
          'test.composite',
          { name: 'Should vanish', expectedVersion: v, child },
          user(ID.member),
        );
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.code).toBe(
            { domain_error: 'invalid_state', throw: 'internal', forbidden: 'forbidden' }[child],
          );
        }
        expect(await boardVersion()).toBe(v);
        expect(await boardName()).toBe(name);
        expect(await counter()).toBe(before);
        expect(await eventCount()).toBe(events);
      },
    );

    it('checks the child’s permission, version and input for the same actor', async () => {
      const v = await boardVersion();
      const name = await boardName();
      // A viewer may call the parent but not the child rename.
      expect(
        await exec(
          'test.composite',
          { name: 'x', expectedVersion: v, child: 'ok' },
          user(ID.viewer),
        ),
      ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      // The child's version check runs.
      expect(
        await exec(
          'test.composite',
          { name: 'x', expectedVersion: v - 1, child: 'ok' },
          user(ID.member),
        ),
      ).toMatchObject({ ok: false, error: { code: 'version_conflict', current: { name } } });
      // Anson: the child bumpCounter is not ansonAllowed.
      expect(
        await exec('test.composite', { name: 'x', expectedVersion: v, child: 'ok' }, anson()),
      ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
      expect(await boardVersion()).toBe(v);
      expect(await boardName()).toBe(name);
    });
  });

  describe('event fields and payloads', () => {
    it('fills item_id from entity_id, so Anson’s last event is recorded', async () => {
      const res = await exec('test.touchImplicit', { itemId: ID.item }, anson());
      if (!res.ok || res.value.status !== 'applied') throw new Error('expected applied');
      const ev = (await allEvents()).at(-1) as EventRow;
      expect(ev.item_id).toBe(ID.item);
      expect(
        await scalar<string>('select last_anson_event_id::text as v from items where id = $1', [
          ID.item,
        ]),
      ).toBe(String(res.value.eventIds[0]));
    });
  });
});
