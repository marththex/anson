import { createHash } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { z } from 'zod';
import type { QueryResultRow } from 'pg';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { createSession } from '../../src/server/auth/sessions';
import { defineCommand } from '../../src/server/commands/define';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry, createRegistry } from '../../src/server/commands/registry';
import type { Actor, CommandContext } from '../../src/server/commands/types';
import { withTx } from '../../src/server/db/tx';
import { ANSON_USER_ID } from '../../src/shared/anson';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { DEFAULT_BOARD_COLUMNS, DEFAULT_BOARD_SETTINGS } from '../../src/shared/commands/boards';
import { ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { listen } from '../support/listen';

const U = {
  admin: '12000000-0000-4000-8000-000000000001',
  owner: '12000000-0000-4000-8000-000000000002',
  owner2: '12000000-0000-4000-8000-000000000003',
  member: '12000000-0000-4000-8000-000000000004',
  viewer: '12000000-0000-4000-8000-000000000005',
  stranger: '12000000-0000-4000-8000-000000000006',
  otherOwner: '12000000-0000-4000-8000-000000000007',
  inactive: '12000000-0000-4000-8000-000000000008',
  joiner: '12000000-0000-4000-8000-000000000009',
};
const MIGRATIONS = path.join(process.cwd(), 'migrations');
const RUN_ID = '52000000-0000-4000-8000-000000000001';
const START = '2026-12-22T10:00:00.000Z';
const ORIGIN = 'http://localhost:3000';
const DAY = 86_400_000;
const NEW_PASSWORD = 'brand-new-password-2';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let db: TestDb;
let clock: FakeClock;
let app: FastifyInstance;
let ipCounter = 0;
let boardCounter = 0;

const user = (userId: string, claim: 'admin' | 'user' = 'user'): Actor => ({
  type: 'user',
  userId,
  instanceRole: claim,
});
const admin = (): Actor => user(U.admin, 'admin');
const anson: Actor = {
  type: 'anson',
  runId: RUN_ID,
  trigger: { type: 'request', ref: 'msg-1' },
  reason: 'Trying to change a member',
};
const system: Actor = { type: 'system', job: 'housekeeping' };

function exec(name: string, input: unknown, actor: Actor, boardKey: string) {
  const ctx: CommandContext = { actor, boardKey, clock, requestId: 'req-members', pool: db.app };
  return executeCommand(name, input, ctx, commandRegistry);
}

async function rows<T extends QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  return (await db.owner.query<T>(sql, values)).rows;
}
async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  return ((await rows<{ v: T }>(sql, values))[0] as { v: T }).v;
}

const eventCount = (): Promise<number> => scalar<number>('select count(*)::int as v from events');
const auditCount = (): Promise<number> =>
  scalar<number>('select count(*)::int as v from audit_log');
const userCount = (): Promise<number> => scalar<number>('select count(*)::int as v from users');
const memberCount = (): Promise<number> =>
  scalar<number>('select count(*)::int as v from board_members');

interface MemberRow {
  user_id: string;
  role: string;
  removed_at: Date | null;
  added_by: string;
  created_at: Date;
}
const memberRow = async (boardId: string, userId: string): Promise<MemberRow | undefined> =>
  (
    await rows<MemberRow>(
      'select user_id, role, removed_at, added_by, created_at from board_members where board_id = $1 and user_id = $2',
      [boardId, userId],
    )
  )[0];

interface EventRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  entity_version: number | null;
  actor_type: string;
  actor_id: string | null;
  undoable: boolean;
  occurred_at: Date;
  command_id: string;
  payload: Record<string, Record<string, unknown>>;
}
const eventsOf = (boardId: string, type: string): Promise<EventRow[]> =>
  rows<EventRow>(
    `select id::text as id, type, entity_type, entity_id, entity_version, actor_type, actor_id,
            undoable, occurred_at, command_id, payload
       from events where board_id = $1 and type = $2 order by id`,
    [boardId, type],
  );
interface AuditRow {
  actor_id: string | null;
  target_type: string;
  target_id: string | null;
  board_id: string | null;
  details: Record<string, unknown>;
}
const auditsOf = (action: string, boardId?: string): Promise<AuditRow[]> =>
  rows<AuditRow>(
    `select actor_id, target_type, target_id, board_id, details from audit_log
      where action = $1 and ($2::uuid is null or board_id = $2) order by id`,
    [action, boardId ?? null],
  );

/** An audit or event body that holds only uuids and short enum words. */
function expectIdsOnly(details: Record<string, unknown>): void {
  for (const value of Object.values(details)) {
    expect(typeof value === 'string' && (UUID.test(value) || /^[a-z_]{1,20}$/.test(value))).toBe(
      true,
    );
  }
}

/** A board made through `board.create` by the Owner, plus the standard team. */
async function teamBoard(): Promise<{ key: string; id: string }> {
  boardCounter += 1;
  const key = `MB${boardCounter}`;
  const res = await exec(
    'board.create',
    {
      name: `Members ${key}`,
      key,
      timezone: 'Europe/Berlin',
      ...DEFAULT_BOARD_SETTINGS,
      columns: [...DEFAULT_BOARD_COLUMNS],
    },
    user(U.owner),
    '',
  );
  if (!res.ok) throw new Error(`fixture board ${key}: ${res.error.code}`);
  const id = await scalar<string>('select id as v from boards where key = $1', [key]);
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by) values
       ($1, $2, 'member', $4), ($1, $3, 'viewer', $4)`,
    [id, U.member, U.viewer, U.owner],
  );
  return { key, id };
}

/** `owner` and `owner2` both Owners (and nobody else but Anson). */
async function twoOwnerBoard(): Promise<{ key: string; id: string }> {
  const board = await teamBoard();
  await db.owner.query(
    `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'owner', $3)`,
    [board.id, U.owner2, U.owner],
  );
  return board;
}

// ---------------------------------------------------------------------------------------------
// HTTP harness for the invite routes
// ---------------------------------------------------------------------------------------------

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

function send(options: InjectOptions): Promise<Res> {
  ipCounter += 1;
  const hasBody = options.payload !== undefined;
  return app.inject({
    remoteAddress: `10.0.${(ipCounter >> 8) & 255}.${ipCounter & 255}`,
    ...options,
    ...(hasBody ? { payload: JSON.stringify(options.payload) } : {}),
    headers: {
      host: 'localhost:3000',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
}

interface Signed {
  userId: string;
  cookie: string;
  headers: Record<string, string>;
}

async function signedIn(userId: string): Promise<Signed> {
  const session = await withTx(db.app, async (tx) => ok(await createSession(tx, userId, clock)));
  if (!session.ok) throw new Error('session failed');
  const cookie = `anson_sid=${session.value.token}`;
  return {
    userId,
    cookie,
    headers: { cookie, 'x-csrf-token': session.value.csrfToken, origin: ORIGIN },
  };
}

interface Created {
  res: Res;
  id: string;
  token: string;
}

async function createBoardInvite(
  who: Signed,
  key: string,
  body: unknown = { role: 'member' },
): Promise<Created> {
  const res = await send({
    method: 'POST',
    url: `/api/boards/${key}/invites`,
    payload: body as object,
    headers: who.headers,
  });
  const json = res.json<{ link?: string; invite?: { id: string } }>();
  return { res, id: json.invite?.id ?? '', token: (json.link ?? '').split('/').pop() ?? '' };
}

const acceptBody = (username: string): object => ({
  displayName: 'New Person',
  username,
  password: NEW_PASSWORD,
});

function accept(token: string, username: string, headers: Record<string, string> = {}) {
  return send({
    method: 'POST',
    url: `/api/invites/${token}/accept`,
    payload: acceptBody(username),
    headers: { origin: ORIGIN, ...headers },
  });
}

const join = (who: Signed, token: string) =>
  send({ method: 'POST', url: `/api/invites/${token}/join`, headers: who.headers });

const revoke = (who: Signed, key: string, inviteId: string) =>
  send({
    method: 'POST',
    url: `/api/boards/${key}/invites/${inviteId}/revoke`,
    headers: who.headers,
  });

interface InviteRow {
  board_id: string | null;
  board_role: string | null;
  instance_role: string;
  created_by: string;
  used_at: Date | null;
  used_by: string | null;
  revoked_at: Date | null;
  token_hash: Buffer;
}
const inviteRow = async (id: string): Promise<InviteRow> =>
  (await rows<InviteRow>('select * from invites where id = $1', [id]))[0] as InviteRow;

const boardInviteCount = (): Promise<number> =>
  scalar<number>('select count(*)::int as v from invites where board_id is not null');
const usedInviteCount = (): Promise<number> =>
  scalar<number>('select count(*)::int as v from invites where used_at is not null');

const errorCode = (res: Res): string => res.json<{ error: { code: string } }>().error.code;

beforeAll(async () => {
  db = await createTestDb({ max: 16 });
  const insertUser = (id: string, name: string, role: 'admin' | 'user', active = true) =>
    db.owner.query(
      `insert into users (id, username, display_name, role, is_active) values ($1, $2, $2, $3, $4)`,
      [id, name, role, active],
    );
  await insertUser(U.admin, 'mb-admin', 'admin');
  await insertUser(U.owner, 'mb-owner', 'user');
  await insertUser(U.owner2, 'mb-owner2', 'user');
  await insertUser(U.member, 'mb-member', 'user');
  await insertUser(U.viewer, 'mb-viewer', 'user');
  await insertUser(U.stranger, 'mb-stranger', 'user');
  await insertUser(U.otherOwner, 'mb-other-owner', 'user');
  await insertUser(U.inactive, 'mb-inactive', 'user', false);
  await insertUser(U.joiner, 'mb-joiner', 'user');
});

afterAll(async () => {
  await db.drop();
});

beforeEach(async () => {
  clock = fakeClock(START);
  app = buildApp({
    version: '1.0.0',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: 'silent',
    publicUrl: 'https://anson.example.com',
    auth: createAuth({ pool: db.app, clock }),
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
});

/** Waits until some backend waits on a lock whose statement matches `pattern`. */
async function waitForLockWaiter(pattern: RegExp): Promise<string> {
  const end = Date.now() + 5000;
  for (;;) {
    const found = await rows<{ query: string }>(
      `select query from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`,
    );
    const hit = found.find((f) => pattern.test(f.query));
    if (hit !== undefined) return hit.query;
    if (Date.now() > end) throw new Error(`nothing waited for a lock matching ${String(pattern)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('registry', () => {
  it('registers the three member commands for Owners only, unversioned and closed to Anson', () => {
    for (const name of ['member.add', 'member.setRole', 'member.remove']) {
      const def = commandRegistry.get(name);
      expect(def).toMatchObject({
        scope: 'board',
        minRole: 'owner',
        ansonAllowed: false,
        requiresAdmin: false,
        allowsArchivedBoard: false,
        versioned: false,
      });
      expect(def?.lockUserIds({ userId: U.member, role: 'viewer' })).toEqual([U.member]);
    }
  });
});

describe('permissions', () => {
  const commands = [
    { name: 'member.add', input: { userId: U.stranger, role: 'viewer' } },
    { name: 'member.setRole', input: { userId: U.viewer, role: 'member' } },
    { name: 'member.remove', input: { userId: U.viewer } },
  ];

  it.each(commands)(
    '$name: not_found for non-members, forbidden below Owner, ok for Owner and Admin',
    async ({ name, input }) => {
      const { key } = await teamBoard();
      const other = await teamBoard();
      // A non-member, even one who owns another board, learns nothing about this board.
      for (const actor of [user(U.stranger), user(U.otherOwner), user(U.inactive)]) {
        const res = await exec(name, input, actor, key);
        expect([name, res]).toMatchObject([name, { ok: false, error: { code: 'not_found' } }]);
      }
      expect(await exec(name, input, user(U.owner), 'NOSUCH')).toMatchObject({
        ok: false,
        error: { code: 'not_found' },
      });
      const before = [await eventCount(), await auditCount(), await memberCount()];
      for (const actor of [user(U.member), user(U.viewer), anson, system]) {
        const res = await exec(name, input, actor, key);
        expect([name, actor.type, res]).toMatchObject([
          name,
          actor.type,
          { ok: false, error: { code: 'forbidden' } },
        ]);
      }
      // The board's roster is untouched by every refusal.
      expect([await eventCount(), await auditCount(), await memberCount()]).toEqual(before);

      // An Owner may; an instance Admin who is not a member acts as Owner.
      expect(await exec(name, input, user(U.owner), key)).toMatchObject({ ok: true });
      const adminInput =
        name === 'member.remove'
          ? { userId: U.member }
          : name === 'member.add'
            ? { userId: U.joiner, role: 'viewer' }
            : { userId: U.member, role: 'viewer' };
      expect(await exec(name, adminInput, admin(), other.key)).toMatchObject({
        ok: true,
        value: { status: 'applied' },
      });
    },
  );

  it('refuses unknown fields and bad roles with validation_failed', async () => {
    const { key } = await teamBoard();
    for (const [name, input] of [
      ['member.add', { userId: U.stranger, role: 'admin' }],
      ['member.add', { userId: U.stranger, role: 'viewer', extra: 1 }],
      ['member.setRole', { userId: U.viewer }],
      ['member.remove', { userId: 'not-a-uuid' }],
      ['member.remove', { userId: U.viewer, role: 'viewer' }],
    ] as const) {
      expect(await exec(name, input, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
  });

  it('refuses every member command on an archived board', async () => {
    const { key, id } = await teamBoard();
    await db.owner.query('update boards set archived_at = now() where id = $1', [id]);
    for (const { name, input } of commands) {
      expect(await exec(name, input, user(U.owner), key)).toMatchObject({
        ok: false,
        error: { code: 'invalid_state' },
      });
    }
  });
});

describe('member.add', () => {
  it('adds a member with an event, an audit row of ids only, and no board version change', async () => {
    const { key, id } = await teamBoard();
    const versionBefore = await scalar<number>('select version as v from boards where id = $1', [
      id,
    ]);
    const res = await exec(
      'member.add',
      { userId: U.stranger, role: 'member' },
      user(U.owner),
      key,
    );
    expect(res).toMatchObject({ ok: true, value: { status: 'applied' } });

    expect(await memberRow(id, U.stranger)).toMatchObject({
      role: 'member',
      removed_at: null,
      added_by: U.owner,
    });
    // Members are not a versioned entity: the board's version stays.
    expect(await scalar('select version as v from boards where id = $1', [id])).toBe(versionBefore);

    const [event] = await eventsOf(id, 'board.memberAdded');
    expect(event).toMatchObject({
      entity_type: 'member',
      entity_id: U.stranger,
      entity_version: null,
      actor_type: 'user',
      actor_id: U.owner,
      undoable: false,
      payload: { after: { role: 'member' } },
    });
    expect(event?.occurred_at).toEqual(new Date(START));
    const audits = await auditsOf('member.added', id);
    expect(audits).toEqual([
      {
        actor_id: U.owner,
        target_type: 'member',
        target_id: U.stranger,
        board_id: id,
        details: { boardId: id, userId: U.stranger, role: 'member' },
      },
    ]);
    expectIdsOnly(audits[0]?.details ?? {});
  });

  it('records an Admin who is not a member as the adder', async () => {
    const { key, id } = await teamBoard();
    expect(
      await exec('member.add', { userId: U.stranger, role: 'owner' }, admin(), key),
    ).toMatchObject({
      ok: true,
    });
    expect(await memberRow(id, U.stranger)).toMatchObject({ role: 'owner', added_by: U.admin });
  });

  it('refuses Anson, unknown and inactive users, and a live member, and writes nothing', async () => {
    const { key } = await teamBoard();
    const before = [await eventCount(), await auditCount(), await memberCount()];
    const cases: [unknown, string][] = [
      [{ userId: ANSON_USER_ID, role: 'owner' }, 'invalid_state'],
      [{ userId: ANSON_USER_ID, role: 'viewer' }, 'invalid_state'],
      [{ userId: '12000000-0000-4000-8000-0000000000ff', role: 'member' }, 'not_found'],
      [{ userId: U.inactive, role: 'member' }, 'invalid_state'],
      [{ userId: U.member, role: 'viewer' }, 'invalid_state'],
    ];
    for (const [input, code] of cases) {
      expect([input, await exec('member.add', input, user(U.owner), key)]).toMatchObject([
        input,
        { ok: false, error: { code } },
      ]);
    }
    expect([await eventCount(), await auditCount(), await memberCount()]).toEqual(before);
  });
});

describe('member.setRole', () => {
  it('changes the role with before and after in the event and from and to in the audit row', async () => {
    const { key, id } = await teamBoard();
    expect(
      await exec('member.setRole', { userId: U.viewer, role: 'owner' }, user(U.owner), key),
    ).toMatchObject({ ok: true, value: { value: { userId: U.viewer, role: 'owner' } } });
    expect((await memberRow(id, U.viewer))?.role).toBe('owner');
    const [event] = await eventsOf(id, 'board.memberRoleSet');
    expect(event).toMatchObject({
      entity_type: 'member',
      entity_id: U.viewer,
      payload: { before: { role: 'viewer' }, after: { role: 'owner' } },
    });
    const audits = await auditsOf('member.role_set', id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_id: U.owner,
      target_id: U.viewer,
      details: { boardId: id, userId: U.viewer, from: 'viewer', to: 'owner' },
    });
    expectIdsOnly(audits[0]?.details ?? {});
  });

  it('succeeds without an event or audit row when the role is unchanged', async () => {
    const { key } = await teamBoard();
    const before = [await eventCount(), await auditCount()];
    expect(
      await exec('member.setRole', { userId: U.member, role: 'member' }, user(U.owner), key),
    ).toMatchObject({ ok: true, value: { eventIds: [] } });
    expect([await eventCount(), await auditCount()]).toEqual(before);
  });

  it('gives not_found for a user who is not a member here, a removed member, and a member of another board', async () => {
    const { key } = await teamBoard();
    const other = await teamBoard();
    await db.owner.query(
      `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'member', $3)`,
      [other.id, U.stranger, U.owner],
    );
    await exec('member.remove', { userId: U.viewer }, user(U.owner), key);
    for (const userId of [U.stranger, U.viewer, U.otherOwner]) {
      expect(
        await exec('member.setRole', { userId, role: 'member' }, user(U.owner), key),
      ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    }
    expect((await memberRow(other.id, U.stranger))?.role).toBe('member');
  });

  it('can never change Anson, not even for an Admin, and Anson cannot be made Owner', async () => {
    const { key, id } = await teamBoard();
    for (const role of ['owner', 'viewer', 'member']) {
      for (const actor of [user(U.owner), admin()]) {
        expect(
          await exec('member.setRole', { userId: ANSON_USER_ID, role }, actor, key),
        ).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
      }
    }
    expect(await exec('member.remove', { userId: ANSON_USER_ID }, admin(), key)).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(await memberRow(id, ANSON_USER_ID)).toMatchObject({ role: 'member', removed_at: null });
    // And the database says the same.
    await expect(
      db.owner.query(
        `update board_members set role = 'owner' where board_id = $1 and user_id = $2`,
        [id, ANSON_USER_ID],
      ),
    ).rejects.toMatchObject({ constraint: 'board_members_anson_not_owner_check' });
  });
});

describe('last-owner rule', () => {
  it('refuses to demote or remove the only Owner with 409 last_owner and changes nothing', async () => {
    const { key, id } = await teamBoard();
    const before = [await eventCount(), await auditCount()];
    for (const actor of [user(U.owner), admin()]) {
      expect(
        await exec('member.setRole', { userId: U.owner, role: 'member' }, actor, key),
      ).toMatchObject({ ok: false, error: { code: 'last_owner' } });
      expect(await exec('member.remove', { userId: U.owner }, actor, key)).toMatchObject({
        ok: false,
        error: { code: 'last_owner' },
      });
    }
    expect(await memberRow(id, U.owner)).toMatchObject({ role: 'owner', removed_at: null });
    expect([await eventCount(), await auditCount()]).toEqual(before);
    // Staying an Owner is not a demotion.
    expect(
      await exec('member.setRole', { userId: U.owner, role: 'owner' }, user(U.owner), key),
    ).toMatchObject({ ok: true });
  });

  it('allows the demotion once another Owner exists, then protects the remaining one', async () => {
    const { key, id } = await twoOwnerBoard();
    expect(
      await exec('member.setRole', { userId: U.owner, role: 'member' }, user(U.owner2), key),
    ).toMatchObject({ ok: true });
    expect(
      await exec('member.setRole', { userId: U.owner2, role: 'viewer' }, user(U.owner2), key),
    ).toMatchObject({ ok: false, error: { code: 'last_owner' } });
    expect((await memberRow(id, U.owner2))?.role).toBe('owner');
  });

  it('does not count a removed Owner', async () => {
    const { key } = await twoOwnerBoard();
    expect(await exec('member.remove', { userId: U.owner2 }, user(U.owner), key)).toMatchObject({
      ok: true,
    });
    expect(await exec('member.remove', { userId: U.owner }, admin(), key)).toMatchObject({
      ok: false,
      error: { code: 'last_owner' },
    });
  });

  it('lets exactly one of two concurrent self-demotions of the last two Owners succeed', async () => {
    for (let round = 0; round < 6; round += 1) {
      const { key, id } = await twoOwnerBoard();
      const results = await Promise.all([
        exec('member.setRole', { userId: U.owner, role: 'member' }, user(U.owner), key),
        exec('member.setRole', { userId: U.owner2, role: 'viewer' }, user(U.owner2), key),
      ]);
      const outcomes = results.map((r) => (r.ok ? 'ok' : r.error.code)).sort();
      expect(outcomes).toEqual(['last_owner', 'ok']);
      const owners = await rows('select 1 from board_members where board_id = $1 and role = $2', [
        id,
        'owner',
      ]);
      expect(owners).toHaveLength(1);
      expect(await eventsOf(id, 'board.memberRoleSet')).toHaveLength(1);
      expect(await auditsOf('member.role_set', id)).toHaveLength(1);
    }
  });

  it('lets exactly one of two concurrent Admin demotions or removals of the last two Owners succeed', async () => {
    for (const mode of ['demote', 'remove', 'mixed'] as const) {
      const { key, id } = await twoOwnerBoard();
      const first =
        mode === 'remove'
          ? exec('member.remove', { userId: U.owner }, admin(), key)
          : exec('member.setRole', { userId: U.owner, role: 'member' }, admin(), key);
      const second =
        mode === 'demote'
          ? exec('member.setRole', { userId: U.owner2, role: 'viewer' }, admin(), key)
          : exec('member.remove', { userId: U.owner2 }, admin(), key);
      const results = await Promise.all([first, second]);
      expect([mode, results.map((r) => (r.ok ? 'ok' : r.error.code)).sort()]).toEqual([
        mode,
        ['last_owner', 'ok'],
      ]);
      const live = await rows(
        `select 1 from board_members where board_id = $1 and role = 'owner' and removed_at is null`,
        [id],
      );
      expect(live).toHaveLength(1);
    }
  });

  it('serializes many parallel changes: the board never ends with no Owner', async () => {
    const { key, id } = await twoOwnerBoard();
    await db.owner.query(
      `insert into board_members (board_id, user_id, role, added_by) values ($1, $2, 'owner', $3)`,
      [id, U.stranger, U.owner],
    );
    const owners = [U.owner, U.owner2, U.stranger];
    const results = await Promise.all(
      owners.map((userId) => exec('member.remove', { userId }, admin(), key)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(2);
    expect(results.filter((r) => !r.ok && r.error.code === 'last_owner')).toHaveLength(1);
  });
});

describe('the per-board lock', () => {
  it.each([
    ['member.add', { userId: U.stranger, role: 'member' }],
    ['member.setRole', { userId: U.member, role: 'viewer' }],
    ['member.remove', { userId: U.member }],
  ])('%s waits for the board lock before reading owners', async (name, input) => {
    const { key } = await teamBoard();
    const holder = await db.owner.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM boards WHERE key = $1 FOR NO KEY UPDATE', [key]);
      let finished = false;
      const pending = exec(name, input, user(U.owner), key).then((r) => {
        finished = true;
        return r;
      });
      // The command's first statement under the transaction is the board lock itself.
      const waiting = await waitForLockWaiter(/FROM boards/i);
      expect(waiting).toMatch(/FOR NO KEY UPDATE/i);
      await new Promise((r) => setTimeout(r, 150));
      expect(finished).toBe(false);
      await holder.query('COMMIT');
      expect(await pending).toMatchObject({ ok: true });
    } finally {
      holder.release();
    }
  });
});

describe('member.remove', () => {
  it('sets removed_at, keeps the row, and writes an event and an audit row of ids only', async () => {
    const { key, id } = await teamBoard();
    expect(await exec('member.remove', { userId: U.member }, user(U.owner), key)).toMatchObject({
      ok: true,
      value: { value: { userId: U.member } },
    });
    expect(await memberRow(id, U.member)).toMatchObject({
      role: 'member',
      removed_at: new Date(START),
    });
    const [event] = await eventsOf(id, 'board.memberRemoved');
    expect(event).toMatchObject({
      entity_id: U.member,
      actor_id: U.owner,
      payload: { before: { role: 'member' } },
    });
    const audits = await auditsOf('member.removed', id);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toEqual({ boardId: id, userId: U.member });
    expectIdsOnly(audits[0]?.details ?? {});

    // The removed person no longer sees the board, and removing again finds nobody.
    expect(
      await exec('member.add', { userId: U.stranger, role: 'viewer' }, user(U.member), key),
    ).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(await exec('member.remove', { userId: U.member }, user(U.owner), key)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
  });

  it('keeps naming a removed person in history', async () => {
    const { key, id } = await twoOwnerBoard();
    // owner2 does some work as Owner: a column and a role change.
    expect(
      await exec(
        'column.create',
        { name: 'Blocked', statusGroup: 'in_progress', position: 1 },
        user(U.owner2),
        key,
      ),
    ).toMatchObject({ ok: true });
    await exec('member.setRole', { userId: U.viewer, role: 'member' }, user(U.owner2), key);
    expect(await exec('member.remove', { userId: U.owner2 }, user(U.owner), key)).toMatchObject({
      ok: true,
    });

    const history = await rows<{ type: string; actor_id: string; display_name: string }>(
      `select e.type, e.actor_id, u.display_name
         from events e join users u on u.id = e.actor_id
        where e.board_id = $1 and e.actor_id = $2 order by e.id`,
      [id, U.owner2],
    );
    expect(history.map((h) => h.type)).toEqual(['board.columnCreated', 'board.memberRoleSet']);
    expect(history.every((h) => h.display_name === 'mb-owner2')).toBe(true);
    // The audit rows that name them survive too, and so does the membership row.
    expect((await auditsOf('member.role_set', id))[0]?.actor_id).toBe(U.owner2);
    expect(await memberRow(id, U.owner2)).toMatchObject({ role: 'owner' });
    expect((await memberRow(id, U.owner2))?.removed_at).not.toBeNull();
  });

  it('can re-add a removed member: the upsert clears removed_at under the runtime role', async () => {
    const { key, id } = await teamBoard();
    const original = await memberRow(id, U.viewer);
    await exec('member.remove', { userId: U.viewer }, user(U.owner), key);
    clock.advance(DAY);
    expect(
      await exec('member.add', { userId: U.viewer, role: 'member' }, user(U.owner), key),
    ).toMatchObject({ ok: true });

    const again = await memberRow(id, U.viewer);
    expect(again).toMatchObject({ role: 'member', removed_at: null, added_by: U.owner });
    // The original membership row is reused: created_at is the first one.
    expect(again?.created_at).toEqual(original?.created_at);
    expect(
      await scalar(
        'select count(*)::int as v from board_members where board_id = $1 and user_id = $2',
        [id, U.viewer],
      ),
    ).toBe(1);
    const events = await eventsOf(id, 'board.memberAdded');
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toEqual({ after: { role: 'member' }, extra: { readded: true } });
    expect(await eventsOf(id, 'board.memberRemoved')).toHaveLength(1);
    // Back on the board with the new role: a Member cannot add people, so the role really changed.
    expect(
      await exec('member.add', { userId: U.stranger, role: 'viewer' }, user(U.viewer), key),
    ).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    // Re-adding as Owner works the same way.
    await exec('member.remove', { userId: U.viewer }, user(U.owner), key);
    expect(
      await exec('member.add', { userId: U.viewer, role: 'owner' }, user(U.owner), key),
    ).toMatchObject({ ok: true });
    expect((await memberRow(id, U.viewer))?.role).toBe('owner');
  });

  it('runs as anson_app, which has no DELETE on board_members', async () => {
    await expect(db.app.query('delete from board_members')).rejects.toMatchObject({
      code: '42501',
    });
  });
});

// ---------------------------------------------------------------------------------------------
// Board invites
// ---------------------------------------------------------------------------------------------

describe('creating a board invite', () => {
  it('lets an Owner create one with a board role, storing only the hash and auditing ids', async () => {
    const { key, id } = await teamBoard();
    const owner = await signedIn(U.owner);
    const {
      res,
      id: inviteId,
      token,
    } = await createBoardInvite(owner, key, {
      role: 'viewer',
      expiresInDays: 3,
    });
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      invite: {
        id: inviteId,
        boardRole: 'viewer',
        expiresAt: new Date(Date.parse(START) + 3 * DAY).toISOString(),
      },
      link: `http://localhost:3000/invite/${token}`,
    });
    const row = await inviteRow(inviteId);
    expect(row).toMatchObject({
      board_id: id,
      board_role: 'viewer',
      instance_role: 'user',
      created_by: U.owner,
      used_at: null,
    });
    expect(row.token_hash.equals(createHash('sha256').update(token).digest())).toBe(true);
    const audits = await auditsOf('invite.created', id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_id: U.owner,
      details: { inviteId, role: 'user', boardId: id, boardRole: 'viewer' },
    });
    expect(JSON.stringify(audits)).not.toContain(token);
  });

  it('defaults to seven days, lets an Admin who is not a member create one, and takes the Owner role', async () => {
    const { key } = await teamBoard();
    const made = await createBoardInvite(await signedIn(U.admin), key, { role: 'owner' });
    expect(made.res.statusCode).toBe(201);
    expect((await inviteRow(made.id)).board_role).toBe('owner');
    expect(made.res.json<{ invite: { expiresAt: string } }>().invite.expiresAt).toBe(
      new Date(Date.parse(START) + 7 * DAY).toISOString(),
    );
  });

  it('is 404 for non-members and unknown boards, 403 below Owner, 401 without a session, 403 without CSRF', async () => {
    const { key } = await teamBoard();
    const invitesBefore = await boardInviteCount();
    for (const [who, status] of [
      [U.stranger, 404],
      [U.otherOwner, 404],
      [U.member, 403],
      [U.viewer, 403],
    ] as const) {
      const res = (await createBoardInvite(await signedIn(who), key)).res;
      expect([who, res.statusCode]).toEqual([who, status]);
    }
    expect((await createBoardInvite(await signedIn(U.owner), 'NOSUCH')).res.statusCode).toBe(404);
    const anonymous = await send({
      method: 'POST',
      url: `/api/boards/${key}/invites`,
      payload: { role: 'member' },
      headers: { origin: ORIGIN },
    });
    expect(anonymous.statusCode).toBe(401);
    const owner = await signedIn(U.owner);
    const noCsrf = await send({
      method: 'POST',
      url: `/api/boards/${key}/invites`,
      payload: { role: 'member' },
      headers: { cookie: owner.cookie, origin: ORIGIN },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(await boardInviteCount()).toBe(invitesBefore);
  });

  it('refuses bad bodies, instance fields and archived boards', async () => {
    const { key, id } = await teamBoard();
    const invitesBefore = await boardInviteCount();
    const owner = await signedIn(U.owner);
    const bad: unknown[] = [
      {},
      { role: 'admin' },
      { role: 'member', boardId: id },
      { role: 'member', instanceRole: 'admin' },
      { role: 'member', expiresInDays: 0 },
      { role: 'member', expiresInDays: 31 },
      'text',
      [],
    ];
    for (const body of bad) {
      expect([body, (await createBoardInvite(owner, key, body)).res.statusCode]).toEqual([
        body,
        422,
      ]);
    }
    await db.owner.query('update boards set archived_at = now() where id = $1', [id]);
    const archived = await createBoardInvite(owner, key);
    expect(archived.res.statusCode).toBe(409);
    expect(errorCode(archived.res)).toBe('invalid_state');
    expect(await boardInviteCount()).toBe(invitesBefore);
  });

  it('keeps the Admin invite route closed to board fields', async () => {
    const { id } = await teamBoard();
    const res = await send({
      method: 'POST',
      url: '/api/admin/invites',
      payload: { boardId: id, boardRole: 'member' },
      headers: (await signedIn(U.admin)).headers,
    });
    expect(res.statusCode).toBe(422);
  });
});

describe('previewing a board invite', () => {
  it('shows the board and role to anyone with the link, and null for an instance invite', async () => {
    const { key } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key, { role: 'viewer' });
    const res = await send({ method: 'GET', url: `/api/invites/${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      invite: {
        role: 'user',
        expiresAt: new Date(Date.parse(START) + 7 * DAY).toISOString(),
        board: { key, name: `Members ${key}`, role: 'viewer' },
      },
    });
    const instance = await send({
      method: 'POST',
      url: '/api/admin/invites',
      payload: {},
      headers: (await signedIn(U.admin)).headers,
    });
    const instanceToken = (instance.json<{ link: string }>().link ?? '').split('/').pop() ?? '';
    const preview = await send({ method: 'GET', url: `/api/invites/${instanceToken}` });
    expect(preview.json<{ invite: { board: unknown } }>().invite.board).toBeNull();
  });
});

describe('accepting a board invite with a new account', () => {
  it('creates the user and the membership in one transaction, with event and audit rows', async () => {
    const { key, id } = await teamBoard();
    const { token, id: inviteId } = await createBoardInvite(await signedIn(U.owner), key, {
      role: 'member',
    });
    const users = await userCount();
    const events = await eventCount();
    const res = await accept(token, 'invited-one');
    expect(res.statusCode).toBe(201);
    const newId = res.json<{ user: { id: string; role: string } }>().user.id;
    expect(res.json<{ user: { role: string } }>().user.role).toBe('user');
    expect(res.headers['set-cookie']).toBeDefined();

    expect(await userCount()).toBe(users + 1);
    expect(await memberRow(id, newId)).toMatchObject({
      role: 'member',
      removed_at: null,
      added_by: U.owner,
    });
    expect(await inviteRow(inviteId)).toMatchObject({ used_by: newId });
    expect((await inviteRow(inviteId)).used_at).toEqual(new Date(START));

    const [event] = await eventsOf(id, 'board.memberAdded');
    expect(event).toMatchObject({
      entity_id: newId,
      actor_type: 'user',
      actor_id: newId,
      payload: { after: { role: 'member' }, extra: { viaInvite: true } },
    });
    expect(await eventCount()).toBe(events + 1);
    const added = await auditsOf('member.added', id);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({
      actor_id: newId,
      details: { boardId: id, userId: newId, role: 'member' },
    });
    const accepted = (await auditsOf('invite.accepted')).filter(
      (a) => (a.details as { inviteId?: string }).inviteId === inviteId,
    );
    expect(accepted).toHaveLength(1);
    expect(accepted[0]?.details).toEqual({ inviteId, userId: newId });

    // The new person really is a member with that role: a Member passes the board lookup (403
    // on an Owner-only command), where a stranger gets 404.
    expect(await exec('member.remove', { userId: U.viewer }, user(newId), key)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
  });

  it('grants the role of the invite, including Owner', async () => {
    const { key, id } = await teamBoard();
    const owner = await signedIn(U.owner);
    for (const role of ['viewer', 'owner'] as const) {
      const { token } = await createBoardInvite(owner, key, { role });
      const res = await accept(token, `invited-${role}`);
      const newId = res.json<{ user: { id: string } }>().user.id;
      expect((await memberRow(id, newId))?.role).toBe(role);
      // Never an instance Admin.
      expect(res.json<{ user: { role: string } }>().user.role).toBe('user');
    }
  });

  it('adds nothing when the username is taken, and the invite stays usable', async () => {
    const { key, id } = await teamBoard();
    const { token, id: inviteId } = await createBoardInvite(await signedIn(U.owner), key);
    const users = await userCount();
    const members = await memberCount();
    const events = await eventCount();
    const audits = await auditCount();
    const taken = await accept(token, 'mb-owner');
    expect(taken.statusCode).toBe(422);
    expect([
      await userCount(),
      await memberCount(),
      await eventCount(),
      await auditCount(),
    ]).toEqual([users, members, events, audits]);
    expect((await inviteRow(inviteId)).used_at).toBeNull();
    expect((await accept(token, 'free-name')).statusCode).toBe(201);
    expect(await eventsOf(id, 'board.memberAdded')).toHaveLength(1);
  });

  it('adds one membership when the same token is accepted in parallel', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    const results = await Promise.all([accept(token, 'racer-a'), accept(token, 'racer-b')]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 410]);
    expect(await eventsOf(id, 'board.memberAdded')).toHaveLength(1);
    expect(
      await scalar(
        `select count(*)::int as v from board_members where board_id = $1 and user_id not in ($2, $3, $4, $5)`,
        [id, U.owner, U.member, U.viewer, ANSON_USER_ID],
      ),
    ).toBe(1);
  });
});

describe('a board invite that is expired, revoked, used or orphaned', () => {
  async function expectDead(token: string, key: string, id: string): Promise<void> {
    const before = [await userCount(), await memberCount(), await eventCount()];
    const dead = await accept(token, 'ghost');
    expect(dead.statusCode).toBe(410);
    expect(errorCode(dead)).toBe('gone');
    const joined = await join(await signedIn(U.stranger), token);
    expect(joined.statusCode).toBe(410);
    expect((await send({ method: 'GET', url: `/api/invites/${token}` })).statusCode).toBe(410);
    expect([await userCount(), await memberCount(), await eventCount()]).toEqual(before);
    expect(await memberRow(id, U.stranger)).toBeUndefined();
    expect(key).not.toBe('');
  }

  it('answers 410 and adds no membership once it has expired (exactly at the expiry time)', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key, {
      role: 'member',
      expiresInDays: 1,
    });
    clock.advance(DAY - 1);
    expect((await send({ method: 'GET', url: `/api/invites/${token}` })).statusCode).toBe(200);
    clock.advance(1);
    await expectDead(token, key, id);
  });

  it('answers 410 and adds no membership once it has been revoked', async () => {
    const { key, id } = await teamBoard();
    const owner = await signedIn(U.owner);
    const { token, id: inviteId } = await createBoardInvite(owner, key);
    expect((await revoke(owner, key, inviteId)).statusCode).toBe(200);
    await expectDead(token, key, id);
  });

  it('answers 410 for a used invite', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    expect((await accept(token, 'first-user')).statusCode).toBe(201);
    await expectDead(token, key, id);
  });

  it('answers 410 when the creator is no longer an Owner, was removed, or was deactivated', async () => {
    for (const how of ['demoted', 'removed', 'deactivated'] as const) {
      const { key, id } = await twoOwnerBoard();
      const { token } = await createBoardInvite(await signedIn(U.owner2), key);
      if (how === 'demoted') {
        await exec('member.setRole', { userId: U.owner2, role: 'member' }, user(U.owner), key);
      } else if (how === 'removed') {
        await exec('member.remove', { userId: U.owner2 }, user(U.owner), key);
      } else {
        await db.owner.query('update users set is_active = false where id = $1', [U.owner2]);
      }
      try {
        await expectDead(token, key, id);
      } finally {
        await db.owner.query('update users set is_active = true where id = $1', [U.owner2]);
      }
    }
  });

  it('answers 410 for an archived board, and works again after it is restored', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    await db.owner.query('update boards set archived_at = now() where id = $1', [id]);
    await expectDead(token, key, id);
    await db.owner.query('update boards set archived_at = null where id = $1', [id]);
    expect((await accept(token, 'after-restore')).statusCode).toBe(201);
  });

  it('keeps working when the creator is an Admin who is not a member', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.admin), key, { role: 'viewer' });
    const res = await accept(token, 'admin-invited');
    expect(res.statusCode).toBe(201);
    const newId = res.json<{ user: { id: string } }>().user.id;
    expect(await memberRow(id, newId)).toMatchObject({ role: 'viewer', added_by: U.admin });
  });
});

describe('a signed-in user using a board invite', () => {
  it('joins with their own account: no new user, the session stays, event and audit rows written', async () => {
    const { key, id } = await teamBoard();
    const { token, id: inviteId } = await createBoardInvite(await signedIn(U.owner), key, {
      role: 'viewer',
    });
    const me = await signedIn(U.stranger);
    const users = await userCount();
    const res = await join(me, token);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ board: { key, name: `Members ${key}` }, role: 'viewer' });
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await userCount()).toBe(users);
    expect(await memberRow(id, U.stranger)).toMatchObject({
      role: 'viewer',
      removed_at: null,
      added_by: U.owner,
    });
    expect(await inviteRow(inviteId)).toMatchObject({ used_by: U.stranger });
    const [event] = await eventsOf(id, 'board.memberAdded');
    expect(event).toMatchObject({ entity_id: U.stranger, actor_id: U.stranger });
    expect(await auditsOf('member.added', id)).toHaveLength(1);
    // Their session still works.
    expect(
      (await send({ method: 'GET', url: '/api/auth/session', headers: { cookie: me.cookie } }))
        .statusCode,
    ).toBe(200);
    // A second use of the same token is gone.
    expect((await join(me, token)).statusCode).toBe(410);
  });

  it('brings a removed member back with the role of the invite', async () => {
    const { key, id } = await teamBoard();
    await exec('member.remove', { userId: U.member }, user(U.owner), key);
    const { token } = await createBoardInvite(await signedIn(U.owner), key, { role: 'owner' });
    expect((await join(await signedIn(U.member), token)).statusCode).toBe(200);
    expect(await memberRow(id, U.member)).toMatchObject({ role: 'owner', removed_at: null });
    const events = await eventsOf(id, 'board.memberAdded');
    expect(events[0]?.payload).toEqual({
      after: { role: 'owner' },
      extra: { viaInvite: true, readded: true },
    });
  });

  it('refuses a live member with 409 and leaves the invite open', async () => {
    const { key } = await teamBoard();
    const { token, id: inviteId } = await createBoardInvite(await signedIn(U.owner), key);
    const events = await eventCount();
    const res = await join(await signedIn(U.member), token);
    expect(res.statusCode).toBe(409);
    expect(errorCode(res)).toBe('invalid_state');
    expect((await inviteRow(inviteId)).used_at).toBeNull();
    expect(await eventCount()).toBe(events);
  });

  it('refuses an instance invite (it would create an account), without consuming it', async () => {
    const usedBefore = await usedInviteCount();
    const instance = await send({
      method: 'POST',
      url: '/api/admin/invites',
      payload: {},
      headers: (await signedIn(U.admin)).headers,
    });
    const token = (instance.json<{ link: string }>().link ?? '').split('/').pop() ?? '';
    const res = await join(await signedIn(U.stranger), token);
    expect(res.statusCode).toBe(409);
    expect(await usedInviteCount()).toBe(usedBefore);
    expect((await accept(token, 'instance-user')).statusCode).toBe(201);
  });

  it('needs a session and the CSRF token', async () => {
    const { key } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    expect(
      (
        await send({
          method: 'POST',
          url: `/api/invites/${token}/join`,
          headers: { origin: ORIGIN },
        })
      ).statusCode,
    ).toBe(401);
    const me = await signedIn(U.stranger);
    expect(
      (
        await send({
          method: 'POST',
          url: `/api/invites/${token}/join`,
          headers: { cookie: me.cookie, origin: ORIGIN },
        })
      ).statusCode,
    ).toBe(403);
    expect(await memberRow(await teamBoardIdOf(key), U.stranger)).toBeUndefined();
  });

  it('answers a malformed token with the same 410', async () => {
    const res = await join(await signedIn(U.stranger), 'A'.repeat(43));
    expect(res.statusCode).toBe(410);
    const long = await join(await signedIn(U.stranger), 'A'.repeat(400));
    expect(long.statusCode).toBe(410);
  });
});

const teamBoardIdOf = (key: string): Promise<string> =>
  scalar<string>('select id as v from boards where key = $1', [key]);

describe('revoking a board invite', () => {
  it('lets the creating Owner revoke an open invite once, with an audit row holding ids only', async () => {
    const { key, id } = await twoOwnerBoard();
    const owner = await signedIn(U.owner);
    const { id: inviteId, token } = await createBoardInvite(owner, key);
    const res = await revoke(owner, key, inviteId);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect((await inviteRow(inviteId)).revoked_at).toEqual(new Date(START));
    const audits = await auditsOf('invite.revoked', id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actor_id: U.owner,
      target_id: inviteId,
      details: { inviteId, boardId: id },
    });
    expectIdsOnly(audits[0]?.details ?? {});
    expect((await accept(token, 'too-late')).statusCode).toBe(410);
    const again = await revoke(owner, key, inviteId);
    expect(again.statusCode).toBe(409);
    expect(errorCode(again)).toBe('invalid_state');
  });

  it('lets an Admin revoke it, through the board route and through the admin route', async () => {
    const { key, id } = await teamBoard();
    const owner = await signedIn(U.owner);
    const adminSession = await signedIn(U.admin);
    const first = await createBoardInvite(owner, key);
    expect((await revoke(adminSession, key, first.id)).statusCode).toBe(200);
    const second = await createBoardInvite(owner, key);
    const viaAdmin = await send({
      method: 'POST',
      url: `/api/admin/invites/${second.id}/revoke`,
      headers: adminSession.headers,
    });
    expect(viaAdmin.statusCode).toBe(200);
    expect((await inviteRow(second.id)).revoked_at).not.toBeNull();
    const audits = await auditsOf('invite.revoked', id);
    expect(audits.map((a) => a.details)).toEqual([
      { inviteId: first.id, boardId: id },
      { inviteId: second.id, boardId: id },
    ]);
  });

  it('refuses another Owner, a member, a non-member, and an invite of another board', async () => {
    const { key } = await twoOwnerBoard();
    const other = await teamBoard();
    const { id: inviteId } = await createBoardInvite(await signedIn(U.owner), key);
    for (const [who, status] of [
      [U.owner2, 403],
      [U.member, 403],
      [U.viewer, 403],
      [U.stranger, 404],
      [U.otherOwner, 404],
    ] as const) {
      const res = await revoke(await signedIn(who), key, inviteId);
      expect([who, res.statusCode]).toEqual([who, status]);
    }
    // The invite id of this board used under another board's key is simply not there.
    const cross = await revoke(await signedIn(U.owner), other.key, inviteId);
    expect(cross.statusCode).toBe(404);
    expect(errorCode(cross)).toBe('not_found');
    const unknown = await revoke(
      await signedIn(U.owner),
      key,
      '12000000-0000-4000-8000-0000000000aa',
    );
    expect(unknown.statusCode).toBe(404);
    const malformed = await revoke(await signedIn(U.owner), key, 'not-a-uuid');
    expect(malformed.statusCode).toBe(404);
    expect((await inviteRow(inviteId)).revoked_at).toBeNull();
  });

  it('answers 409 for an invite that was used or has expired', async () => {
    const { key } = await teamBoard();
    const owner = await signedIn(U.owner);
    const used = await createBoardInvite(owner, key);
    await accept(used.token, 'used-up');
    expect((await revoke(owner, key, used.id)).statusCode).toBe(409);
    const old = await createBoardInvite(owner, key, { role: 'member', expiresInDays: 1 });
    clock.advance(DAY);
    expect((await revoke(owner, key, old.id)).statusCode).toBe(409);
  });
});

describe('lock order of the invite paths', () => {
  async function ownsNoUserLocks(userIds: string[]): Promise<void> {
    // FOR UPDATE NOWAIT fails when the transaction holds even a share lock on the row.
    const probe = await db.owner.connect();
    try {
      await probe.query('BEGIN');
      for (const userId of userIds) {
        await probe.query('SELECT 1 FROM users WHERE id = $1 FOR UPDATE NOWAIT', [userId]);
      }
    } finally {
      await probe.query('ROLLBACK');
      probe.release();
    }
  }

  it('accept waits for the board lock before it locks any user', async () => {
    const { key } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    const holder = await db.owner.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM boards WHERE key = $1 FOR NO KEY UPDATE', [key]);
      const pending = accept(token, 'lock-order');
      const waiting = await waitForLockWaiter(/FROM boards/i);
      expect(waiting).toMatch(/FOR NO KEY UPDATE/i);
      // While it waits, no user row is locked by it: the creator can still be locked FOR UPDATE.
      await ownsNoUserLocks([U.owner]);
      await holder.query('COMMIT');
      expect((await pending).statusCode).toBe(201);
    } finally {
      holder.release();
    }
  });

  it('a signed-in join waits for the board lock before it locks any user', async () => {
    const { key } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    const me = await signedIn(U.joiner);
    const holder = await db.owner.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM boards WHERE key = $1 FOR NO KEY UPDATE', [key]);
      const pending = join(me, token);
      await waitForLockWaiter(/FROM boards/i);
      await ownsNoUserLocks([U.owner, U.joiner]);
      await holder.query('COMMIT');
      expect((await pending).statusCode).toBe(200);
    } finally {
      holder.release();
    }
  });

  it('creating and revoking take the board lock first as well', async () => {
    const { key } = await teamBoard();
    const owner = await signedIn(U.owner);
    const made = await createBoardInvite(owner, key);
    const acts: (() => Promise<number>)[] = [
      async () => (await createBoardInvite(owner, key)).res.statusCode,
      async () => (await revoke(owner, key, made.id)).statusCode,
    ];
    for (const act of acts) {
      const holder = await db.owner.connect();
      try {
        await holder.query('BEGIN');
        await holder.query('SELECT 1 FROM boards WHERE key = $1 FOR NO KEY UPDATE', [key]);
        const pending = act();
        await waitForLockWaiter(/FROM boards/i);
        await ownsNoUserLocks([U.owner]);
        await holder.query('COMMIT');
        expect([200, 201]).toContain(await pending);
      } finally {
        holder.release();
      }
    }
  });

  it('a demotion of the creator racing an accept ends consistently', async () => {
    for (let round = 0; round < 4; round += 1) {
      const { key, id } = await twoOwnerBoard();
      const { token } = await createBoardInvite(await signedIn(U.owner2), key);
      const [demoted, accepted] = await Promise.all([
        exec('member.setRole', { userId: U.owner2, role: 'member' }, user(U.owner), key),
        accept(token, `racing-${round}-${boardCounter}`),
      ]);
      expect(demoted.ok).toBe(true);
      // Either the accept ran first (membership exists) or the dead link answered 410.
      const members = await scalar<number>(
        `select count(*)::int as v from board_members where board_id = $1 and user_id not in ($2, $3, $4, $5, $6)`,
        [id, U.owner, U.owner2, U.member, U.viewer, ANSON_USER_ID],
      );
      expect([accepted.statusCode, members]).toEqual(
        accepted.statusCode === 201 ? [201, 1] : [410, 0],
      );
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Live notifications (design 4.5)
// ---------------------------------------------------------------------------------------------

describe('anson_control', () => {
  it('member.remove sends one message {userId, boardId} on commit, and nothing for other commands', async () => {
    const { key, id } = await teamBoard();
    const listener = await listen(db, 'anson_control');
    try {
      await exec('member.add', { userId: U.stranger, role: 'member' }, user(U.owner), key);
      await exec('member.setRole', { userId: U.member, role: 'viewer' }, user(U.owner), key);
      expect(await listener.settle()).toEqual([]);
      expect(await exec('member.remove', { userId: U.viewer }, user(U.owner), key)).toMatchObject({
        ok: true,
      });
      expect(await listener.waitFor(1)).toEqual([{ userId: U.viewer, boardId: id }]);
      expect(await listener.settle()).toHaveLength(1);
    } finally {
      await listener.stop();
    }
  });

  it('sends nothing when the removal is refused (last owner, Anson, not a member, forbidden)', async () => {
    const { key } = await teamBoard();
    const listener = await listen(db, 'anson_control');
    try {
      for (const [input, actor] of [
        [{ userId: U.owner }, user(U.owner)],
        [{ userId: ANSON_USER_ID }, admin()],
        [{ userId: U.stranger }, user(U.owner)],
        [{ userId: U.viewer }, user(U.member)],
      ] as const) {
        expect(await exec('member.remove', input, actor, key)).toMatchObject({ ok: false });
      }
      expect(await listener.settle()).toEqual([]);
    } finally {
      await listener.stop();
    }
  });

  it('sends nothing when the command fails after producing the message (rollback)', async () => {
    const { key } = await teamBoard();
    const failing = createRegistry([
      defineCommand({
        name: 'test.control',
        input: z.strictObject({}),
        minRole: 'owner',
        versionOf: null,
        run: () =>
          Promise.resolve(
            ok({
              value: null,
              // An event type over 64 characters violates a check constraint: the command rolls back.
              events: [{ entityType: 'board', type: 'x'.repeat(65), undoable: false }],
              control: [{ userId: U.member }],
            }),
          ),
      }),
    ]);
    const listener = await listen(db, 'anson_control');
    try {
      const ctx: CommandContext = {
        actor: user(U.owner),
        boardKey: key,
        clock,
        requestId: 'req-rollback',
        pool: db.app,
      };
      expect(await executeCommand('test.control', {}, ctx, failing)).toMatchObject({
        ok: false,
        error: { code: 'internal' },
      });
      expect(await listener.settle()).toEqual([]);
    } finally {
      await listener.stop();
    }
  });
});

describe('anson_board from the invite paths', () => {
  const FAIL_MEMBER_AUDIT = `
    create function public.fail_member_audit() returns trigger language plpgsql as $$
    begin
      if new.action = 'member.added' then raise exception 'forced failure'; end if;
      return new;
    end $$`;

  async function failMemberAudit(on: boolean): Promise<void> {
    if (on) {
      await db.owner.query('drop function if exists public.fail_member_audit() cascade');
      await db.owner.query(FAIL_MEMBER_AUDIT);
      await db.owner.query(
        `create trigger zz_fail_member_audit before insert on audit_log
           for each row execute function public.fail_member_audit()`,
      );
    } else {
      await db.owner.query('drop function if exists public.fail_member_audit() cascade');
    }
  }

  it('accept sends one board.memberAdded message on commit and none when it rolls back after the event', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    const listener = await listen(db, 'anson_board');
    try {
      // A taken username fails before anything is written.
      expect((await accept(token, 'mb-owner')).statusCode).toBe(422);
      // A failure after the event and the notify were queued rolls both back.
      await failMemberAudit(true);
      try {
        expect((await accept(token, 'rolled-back')).statusCode).toBe(500);
      } finally {
        await failMemberAudit(false);
      }
      expect(await listener.settle()).toEqual([]);
      expect(await eventsOf(id, 'board.memberAdded')).toHaveLength(0);

      const ok201 = await accept(token, 'committed');
      expect(ok201.statusCode).toBe(201);
      const newId = ok201.json<{ user: { id: string } }>().user.id;
      const got = await listener.waitFor(1);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({
        boardId: id,
        type: 'board.memberAdded',
        entityType: 'member',
        entityId: newId,
      });
      expect(await listener.settle()).toHaveLength(1);
    } finally {
      await listener.stop();
    }
  });

  it('join sends one board.memberAdded message on commit and none when it rolls back', async () => {
    const { key, id } = await teamBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner), key);
    const me = await signedIn(U.stranger);
    const listener = await listen(db, 'anson_board');
    try {
      await failMemberAudit(true);
      try {
        expect((await join(me, token)).statusCode).toBe(500);
      } finally {
        await failMemberAudit(false);
      }
      expect(await listener.settle()).toEqual([]);
      expect(await memberRow(id, U.stranger)).toBeUndefined();

      expect((await join(me, token)).statusCode).toBe(200);
      const got = await listener.waitFor(1);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatchObject({
        boardId: id,
        type: 'board.memberAdded',
        entityId: U.stranger,
      });
      expect(await listener.settle()).toHaveLength(1);
    } finally {
      await listener.stop();
    }
  });
});

describe('/join on an instance invite', () => {
  const instanceInvite = async (days: number): Promise<Created> => {
    const res = await send({
      method: 'POST',
      url: '/api/admin/invites',
      payload: { expiresInDays: days },
      headers: (await signedIn(U.admin)).headers,
    });
    const json = res.json<{ link: string; invite: { id: string } }>();
    return { res, id: json.invite.id, token: json.link.split('/').pop() ?? '' };
  };

  it('answers 410 for a used, expired or revoked one, and 409 only for a live one', async () => {
    const me = await signedIn(U.stranger);
    const live = await instanceInvite(7);
    expect((await join(me, live.token)).statusCode).toBe(409);

    const adminSession = await signedIn(U.admin);
    const revoked = await instanceInvite(7);
    await send({
      method: 'POST',
      url: `/api/admin/invites/${revoked.id}/revoke`,
      headers: adminSession.headers,
    });
    const used = await instanceInvite(7);
    expect((await accept(used.token, 'instance-used')).statusCode).toBe(201);
    const expiring = await instanceInvite(1);

    for (const token of [revoked.token, used.token]) {
      const res = await join(me, token);
      expect([res.statusCode, errorCode(res)]).toEqual([410, 'gone']);
    }
    clock.advance(DAY);
    const expired = await join(me, expiring.token);
    expect([expired.statusCode, errorCode(expired)]).toEqual([410, 'gone']);
  });
});

describe('creators who regain their rights', () => {
  it('revives their unexpired board invites after a demotion and re-promotion (documented)', async () => {
    const { key } = await twoOwnerBoard();
    const { token } = await createBoardInvite(await signedIn(U.owner2), key);
    await exec('member.setRole', { userId: U.owner2, role: 'member' }, user(U.owner), key);
    expect((await send({ method: 'GET', url: `/api/invites/${token}` })).statusCode).toBe(410);
    await exec('member.setRole', { userId: U.owner2, role: 'owner' }, user(U.owner), key);
    expect((await send({ method: 'GET', url: `/api/invites/${token}` })).statusCode).toBe(200);
  });
});
