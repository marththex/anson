import path from 'node:path';
import { verify } from '@node-rs/argon2';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { hashPassword } from '../../src/server/auth/password';
import { createSession } from '../../src/server/auth/sessions';
import { withTx } from '../../src/server/db/tx';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import { listen } from '../support/listen';
import type { TestDb } from '../support/db';

const MIGRATIONS = path.join(process.cwd(), 'migrations');
const ANSON_ID = '00000000-0000-4000-8000-00000000a501';
const PASSWORD = 'correct-password-1';
const NEW_PASSWORD = 'brand-new-password-2';
const T0 = '2026-12-16T10:30:45.123Z';
const ORIGIN = 'http://localhost:3000';

let db: TestDb;
let passwordHash: string;
let ipCounter = 0;
let app: FastifyInstance;
let clock: FakeClock;

function freshIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

function send(options: InjectOptions): Promise<Res> {
  const hasBody = options.payload !== undefined;
  return app.inject({
    remoteAddress: freshIp(),
    ...options,
    ...(hasBody ? { payload: JSON.stringify(options.payload) } : {}),
    headers: {
      host: 'localhost:3000',
      ...(hasBody ? { 'content-type': 'application/json' } : {}),
      ...options.headers,
    },
  });
}

async function addUser(
  username: string,
  options: { role?: 'admin' | 'user'; active?: boolean; email?: string } = {},
): Promise<string> {
  const { rows } = await db.owner.query<{ id: string }>(
    `insert into users (kind, username, email, display_name, password_hash, role, is_active)
     values ('human', $1, $2, $3, $4, $5, $6) returning id::text as id`,
    [
      username,
      options.email ?? null,
      `Display ${username}`,
      passwordHash,
      options.role ?? 'user',
      options.active ?? true,
    ],
  );
  return rows[0]?.id ?? '';
}

interface Signed {
  userId: string;
  sessionId: string;
  headers: Record<string, string>;
}

async function signedIn(userId: string): Promise<Signed> {
  const session = await withTx(db.app, async (tx) => ok(await createSession(tx, userId, clock)));
  if (!session.ok) throw new Error('session failed');
  return {
    userId,
    sessionId: session.value.id,
    headers: {
      cookie: `anson_sid=${session.value.token}`,
      'x-csrf-token': session.value.csrfToken,
      origin: ORIGIN,
    },
  };
}

async function adminNamed(name: string): Promise<Signed> {
  return signedIn(await addUser(name, { role: 'admin' }));
}

function patchUser(who: Signed | undefined, id: string, payload: unknown): Promise<Res> {
  return send({
    method: 'PATCH',
    url: `/api/admin/users/${id}`,
    payload: payload as object,
    headers: who?.headers ?? {},
  });
}

function get(who: Signed | undefined, url: string): Promise<Res> {
  return send({ method: 'GET', url, headers: who?.headers ?? {} });
}

function post(who: Signed, url: string, payload?: unknown): Promise<Res> {
  return send({
    method: 'POST',
    url,
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: who.headers,
  });
}

interface AuditRow {
  action: string;
  actor_id: string | null;
  target_id: string | null;
  details: Record<string, unknown>;
}

async function auditRows(): Promise<AuditRow[]> {
  const { rows } = await db.owner.query<AuditRow>(
    'select action, actor_id::text, target_id::text, details from audit_log order by id',
  );
  return rows;
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await db.owner.query<{ n: string }>(sql, values);
  return Number(rows[0]?.n ?? 0);
}

async function userRow(id: string): Promise<{ role: string; is_active: boolean }> {
  const { rows } = await db.owner.query<{ role: string; is_active: boolean }>(
    'select role, is_active from users where id = $1',
    [id],
  );
  return rows[0] ?? { role: '', is_active: false };
}

function tokenOf(res: Res): string {
  return (res.json<{ link?: string }>().link ?? '').split('/').pop() ?? '';
}

beforeAll(async () => {
  db = await createTestDb();
  const hashed = await hashPassword(PASSWORD);
  if (!hashed.ok) throw new Error('hashPassword failed');
  passwordHash = hashed.value;
});

afterAll(async () => {
  await db.drop();
});

beforeEach(async () => {
  await db.owner.query(
    `truncate sessions, invites, password_resets, instance_settings, audit_log;
     delete from users where kind = 'human'`,
  );
  clock = fakeClock(T0);
  app = buildApp({
    version: '1.0.0',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: 'silent',
    publicUrl: 'https://anson.example.com',
    auth: createAuth({ pool: db.app, clock }),
  });
});

afterEach(async () => {
  await app.close();
});

describe('who may use the admin endpoints', () => {
  it('refuses a non-admin with 403 and an anonymous request with 401', async () => {
    const admin = await adminNamed('boss');
    const plain = await signedIn(await addUser('plain'));
    for (const who of [plain]) {
      expect((await get(who, '/api/admin/users')).statusCode).toBe(403);
      expect((await patchUser(who, admin.userId, { role: 'user' })).statusCode).toBe(403);
      expect((await patchUser(who, plain.userId, { role: 'admin' })).statusCode).toBe(403);
    }
    expect((await get(undefined, '/api/admin/users')).statusCode).toBe(401);
    expect((await patchUser(undefined, admin.userId, { role: 'user' })).statusCode).toBe(401);
    expect((await userRow(admin.userId)).role).toBe('admin');
    expect((await userRow(plain.userId)).role).toBe('user');
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('needs the CSRF token on every unsafe route', async () => {
    const admin = await adminNamed('boss');
    const noToken = { cookie: admin.headers.cookie ?? '', origin: ORIGIN };
    const calls: InjectOptions[] = [
      { method: 'PATCH', url: `/api/admin/users/${admin.userId}`, payload: { displayName: 'X' } },
      {
        method: 'POST',
        url: '/api/auth/password',
        payload: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD },
      },
      { method: 'PATCH', url: '/api/auth/account', payload: { displayName: 'X' } },
      { method: 'POST', url: `/api/auth/sessions/${admin.sessionId}/revoke` },
    ];
    for (const call of calls) {
      const res = await send({ ...call, headers: noToken });
      expect([call.url, res.statusCode]).toEqual([call.url, 403]);
      expect(res.json()).toMatchObject({ error: { code: 'csrf_failed' } });
    }
    const anonymous = await send({ method: 'GET', url: '/api/auth/sessions' });
    expect(anonymous.statusCode).toBe(401);
  });
});

describe('GET /api/admin/users', () => {
  it('lists human users including deactivated ones, never Anson and never a hash', async () => {
    const admin = await adminNamed('boss');
    const gone = await addUser('gone', { active: false, email: 'gone@example.com' });
    const res = await get(admin, '/api/admin/users');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const users = res.json<{ users: { id: string; username: string; isActive: boolean }[] }>()
      .users;
    expect(users.map((u) => u.username).sort()).toEqual(['boss', 'gone']);
    expect(users.find((u) => u.id === ANSON_ID)).toBeUndefined();
    const { createdAt, ...rest } = users.find((u) => u.id === gone) as unknown as Record<
      string,
      unknown
    >;
    expect(String(createdAt)).toMatch(/^2026-/);
    expect(rest).toEqual({
      id: gone,
      username: 'gone',
      email: 'gone@example.com',
      displayName: 'Display gone',
      role: 'user',
      isActive: false,
      lastSeenAt: null,
    });
    expect(res.body).not.toContain('argon2');
    expect(res.body).not.toContain('password');
  });
});

describe('PATCH /api/admin/users/:id', () => {
  it('changes role, display name and active state, with one audit row per change (ids only)', async () => {
    const admin = await adminNamed('boss');
    const userId = await addUser('worker');

    const res = await patchUser(admin, userId, {
      role: 'admin',
      displayName: 'Brand New Name',
      isActive: false,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ user: Record<string, unknown> }>().user).toMatchObject({
      id: userId,
      role: 'admin',
      displayName: 'Brand New Name',
      isActive: false,
    });
    const rows = await auditRows();
    expect(rows.map((r) => r.action).sort()).toEqual([
      'user.active_changed',
      'user.display_name_changed',
      'user.role_changed',
    ]);
    for (const row of rows) {
      expect(row.actor_id).toBe(admin.userId);
      expect(row.target_id).toBe(userId);
    }
    expect(rows.find((r) => r.action === 'user.role_changed')?.details).toEqual({
      userId,
      from: 'user',
      to: 'admin',
    });
    expect(rows.find((r) => r.action === 'user.active_changed')?.details).toEqual({
      userId,
      isActive: false,
      invitesRevoked: 0,
      resetLinksConsumed: 0,
    });
    expect(JSON.stringify(rows)).not.toContain('Brand New Name');
    expect(JSON.stringify(rows)).not.toContain('worker');
  });

  it('writes nothing when nothing changes', async () => {
    const admin = await adminNamed('boss');
    const userId = await addUser('worker');
    const res = await patchUser(admin, userId, { role: 'user', isActive: true });
    expect(res.statusCode).toBe(200);
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('refuses unknown fields, an empty body, bad values and bad ids', async () => {
    const admin = await adminNamed('boss');
    const userId = await addUser('worker');
    for (const payload of [
      {},
      { username: 'taken-over' },
      { email: 'x@example.com' },
      { password: 'a-new-password-1' },
      { role: 'owner' },
      { isActive: 'no' },
      { displayName: '' },
      { displayName: 'ok', extra: 1 },
    ]) {
      const res = await patchUser(admin, userId, payload);
      expect([JSON.stringify(payload), res.statusCode]).toEqual([JSON.stringify(payload), 422]);
    }
    expect((await patchUser(admin, 'not-a-uuid', { role: 'user' })).statusCode).toBe(404);
    expect(
      (await patchUser(admin, '11111111-1111-4111-8111-111111111111', { role: 'user' })).statusCode,
    ).toBe(404);
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('never lists, changes, deactivates, promotes or resets the Anson user', async () => {
    const admin = await adminNamed('boss');
    const before = await db.owner.query('select * from users where id = $1', [ANSON_ID]);
    for (const payload of [
      { role: 'admin' },
      { isActive: false },
      { displayName: 'Renamed' },
      { role: 'admin', isActive: false, displayName: 'x' },
    ]) {
      const res = await patchUser(admin, ANSON_ID, payload);
      expect([JSON.stringify(payload), res.statusCode]).toEqual([JSON.stringify(payload), 404]);
    }
    const reset = await post(admin, `/api/admin/users/${ANSON_ID}/reset-link`);
    expect(reset.statusCode).toBe(404);
    const after = await db.owner.query('select * from users where id = $1', [ANSON_ID]);
    expect(after.rows).toEqual(before.rows);
    expect(await count('select count(*) n from audit_log')).toBe(0);
    expect(await count('select count(*) n from password_resets')).toBe(0);
  });
});

describe('the last active admin', () => {
  it('cannot be demoted or deactivated, even by themselves (409 last_admin)', async () => {
    const admin = await adminNamed('boss');
    await addUser('plain');
    for (const payload of [
      { role: 'user' },
      { isActive: false },
      { role: 'user', isActive: false },
    ]) {
      const res = await patchUser(admin, admin.userId, payload);
      expect([JSON.stringify(payload), res.statusCode]).toEqual([JSON.stringify(payload), 409]);
      expect(res.json()).toMatchObject({ error: { code: 'last_admin' } });
    }
    expect(await userRow(admin.userId)).toEqual({ role: 'admin', is_active: true });
    expect(await count('select count(*) n from audit_log')).toBe(0);
    // Other changes to the last admin are fine.
    expect((await patchUser(admin, admin.userId, { displayName: 'Still Boss' })).statusCode).toBe(
      200,
    );
  });

  it('is counted among active admins only: a deactivated admin does not help', async () => {
    const a = await adminNamed('a');
    const b = await addUser('b', { role: 'admin', active: false });
    const res = await patchUser(a, a.userId, { role: 'user' });
    expect(res.statusCode).toBe(409);
    // The deactivated admin may be demoted, since they are not the active one.
    expect((await patchUser(a, b, { role: 'user' })).statusCode).toBe(200);
  });

  it('may be replaced: one of two admins can demote themselves, then the other is last', async () => {
    const a = await adminNamed('a');
    const b = await adminNamed('b');
    expect((await patchUser(a, a.userId, { role: 'user' })).statusCode).toBe(200);
    const last = await patchUser(b, b.userId, { role: 'user' });
    expect(last.statusCode).toBe(409);
    expect(await count(`select count(*) n from users where role = 'admin' and is_active`)).toBe(1);
  });

  it('waits for a concurrent change to the admin set and then counts the committed state', async () => {
    const a = await adminNamed('a');
    const b = await adminNamed('b');
    const c = await adminNamed('c');
    // Another transaction has demoted b and c but not yet committed.
    const other = await db.owner.connect();
    try {
      await other.query('begin');
      await other.query(`update users set role = 'user' where id = any($1::uuid[])`, [
        [b.userId, c.userId],
      ]);
      let finished = false;
      const pending = patchUser(a, a.userId, { role: 'user' }).then((res) => {
        finished = true;
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      // Without the row locks this would already have answered 200 from the old committed state.
      expect(finished).toBe(false);
      await other.query('commit');
      const res = await pending;
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: 'last_admin' } });
    } finally {
      other.release();
    }
    expect(await userRow(a.userId)).toEqual({ role: 'admin', is_active: true });
  });

  it('survives two parallel requests that each demote a different one of two admins', async () => {
    for (let round = 0; round < 6; round += 1) {
      await db.owner.query(
        `truncate sessions, invites, password_resets, audit_log; delete from users where kind = 'human'`,
      );
      const a = await adminNamed(`a${round}`);
      const b = await adminNamed(`b${round}`);
      const results = await Promise.all([
        patchUser(a, b.userId, round % 2 === 0 ? { role: 'user' } : { isActive: false }),
        patchUser(b, a.userId, round % 2 === 0 ? { role: 'user' } : { isActive: false }),
      ]);
      const statuses = results.map((r) => r.statusCode).sort();
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      expect(statuses.filter((s) => s === 409 || s === 403)).toHaveLength(1);
      expect(await count(`select count(*) n from users where role = 'admin' and is_active`)).toBe(
        1,
      );
    }
  });
});

describe('deactivating and demoting', () => {
  it('revokes every session of a deactivated user, and a reactivated user can sign in again', async () => {
    const admin = await adminNamed('boss');
    const userId = await addUser('worker');
    const s1 = await signedIn(userId);
    const s2 = await signedIn(userId);
    expect((await get(s1, '/api/auth/session')).statusCode).toBe(200);

    expect((await patchUser(admin, userId, { isActive: false })).statusCode).toBe(200);
    expect((await get(s1, '/api/auth/session')).statusCode).toBe(401);
    expect((await get(s2, '/api/auth/session')).statusCode).toBe(401);
    expect(
      await count('select count(*) n from sessions where user_id = $1 and revoked_at is null', [
        userId,
      ]),
    ).toBe(0);
    const revoked = (await auditRows()).find((r) => r.action === 'user.sessions_revoked');
    expect(revoked?.details).toEqual({ userId, sessionsRevoked: 2 });

    const denied = await send({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'worker', password: PASSWORD },
      headers: { origin: ORIGIN },
    });
    expect(denied.statusCode).toBe(401);

    expect((await patchUser(admin, userId, { isActive: true })).statusCode).toBe(200);
    const again = await send({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'worker', password: PASSWORD },
      headers: { origin: ORIGIN },
    });
    expect(again.statusCode).toBe(200);
  });

  it('sends one anson_control message with only the user id when a user is deactivated, on commit only', async () => {
    const admin = await adminNamed('boss');
    const userId = await addUser('worker');
    const listener = await listen(db, 'anson_control');
    try {
      // Changes that do not deactivate, and a refused deactivation, send nothing.
      expect((await patchUser(admin, userId, { displayName: 'Renamed' })).statusCode).toBe(200);
      expect((await patchUser(admin, userId, { role: 'admin' })).statusCode).toBe(200);
      expect(await listener.settle()).toEqual([]);
      expect((await patchUser(admin, userId, { isActive: false })).statusCode).toBe(200);
      expect(await listener.waitFor(1)).toEqual([{ userId }]);
      expect(await listener.settle()).toEqual([{ userId }]);
    } finally {
      await listener.stop();
    }
  });

  it('sends no anson_control message when the deactivation is refused (last admin) or the user is already inactive', async () => {
    const admin = await adminNamed('boss');
    const userId = await addUser('worker');
    expect((await patchUser(admin, userId, { isActive: false })).statusCode).toBe(200);
    const listener = await listen(db, 'anson_control');
    try {
      expect((await patchUser(admin, userId, { isActive: false })).statusCode).toBe(200);
      const refused = await patchUser(admin, admin.userId, { isActive: false });
      expect(refused.statusCode).toBe(409);
      expect(await listener.settle()).toEqual([]);
      // Reactivating is not a deactivation.
      const reactivated = await patchUser(admin, userId, { isActive: true });
      expect(reactivated.statusCode).toBe(200);
      expect(await listener.settle()).toEqual([]);
    } finally {
      await listener.stop();
    }
  });

  it('clears the cookie when an admin deactivates themselves', async () => {
    const a = await adminNamed('a');
    await adminNamed('b');
    const res = await patchUser(a, a.userId, { isActive: false });
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await get(a, '/api/auth/session')).statusCode).toBe(401);
  });

  it('consumes the invites a deactivated admin made and the reset links for and by them', async () => {
    const a = await adminNamed('a');
    const b = await adminNamed('b');
    const worker = await addUser('worker');

    const adminInvite = await post(a, '/api/admin/invites', { role: 'admin' });
    const userInvite = await post(a, '/api/admin/invites', { role: 'user' });
    const otherInvite = await post(b, '/api/admin/invites', { role: 'user' });
    const resetForA = await post(b, `/api/admin/users/${a.userId}/reset-link`);
    const resetByA = await post(a, `/api/admin/users/${worker}/reset-link`);
    const resetForOther = await post(b, `/api/admin/users/${worker}/reset-link`);
    for (const res of [adminInvite, userInvite, otherInvite, resetForA, resetByA, resetForOther]) {
      expect(res.statusCode).toBe(201);
    }
    const inviteToken = tokenOf(adminInvite);
    const preview = (token: string) => get(undefined, `/api/invites/${token}`);
    expect((await preview(inviteToken)).statusCode).toBe(200);

    expect((await patchUser(b, a.userId, { isActive: false })).statusCode).toBe(200);
    // The audit row says how many links the deactivation killed: two invites, two reset links.
    const activeRow = (await auditRows()).find((r) => r.action === 'user.active_changed');
    expect(activeRow?.details).toEqual({
      userId: a.userId,
      isActive: false,
      invitesRevoked: 2,
      resetLinksConsumed: 2,
    });

    // The admin-role invite made by the deactivated admin no longer works.
    expect((await preview(inviteToken)).statusCode).toBe(410);
    const accept = await send({
      method: 'POST',
      url: `/api/invites/${inviteToken}/accept`,
      payload: { displayName: 'Intruder', username: 'intruder', password: NEW_PASSWORD },
      headers: { origin: ORIGIN },
    });
    expect(accept.statusCode).toBe(410);
    expect(await count(`select count(*) n from users where username = 'intruder'`)).toBe(0);
    expect((await preview(tokenOf(userInvite))).statusCode).toBe(410);
    // The other admin's invite and the reset link they made for someone else stay valid.
    expect((await preview(tokenOf(otherInvite))).statusCode).toBe(200);
    const useReset = (token: string) =>
      send({
        method: 'POST',
        url: `/api/auth/reset/${token}`,
        payload: { password: NEW_PASSWORD },
        headers: { origin: ORIGIN },
      });
    expect((await useReset(tokenOf(resetForA))).statusCode).toBe(410);
    expect((await useReset(tokenOf(resetByA))).statusCode).toBe(410);
    expect((await useReset(tokenOf(resetForOther))).statusCode).toBe(200);
  });

  it("consumes an admin's invites and reset links when they are demoted", async () => {
    const a = await adminNamed('a');
    const b = await adminNamed('b');
    const invite = await post(a, '/api/admin/invites', { role: 'admin' });
    const reset = await post(a, `/api/admin/users/${b.userId}/reset-link`);
    expect(invite.statusCode).toBe(201);
    expect(reset.statusCode).toBe(201);

    expect((await patchUser(b, a.userId, { role: 'user' })).statusCode).toBe(200);
    const roleRow = (await auditRows()).find((r) => r.action === 'user.role_changed');
    expect(roleRow?.details).toEqual({
      userId: a.userId,
      from: 'admin',
      to: 'user',
      invitesRevoked: 1,
      resetLinksConsumed: 1,
    });

    expect((await get(undefined, `/api/invites/${tokenOf(invite)}`)).statusCode).toBe(410);
    const used = await send({
      method: 'POST',
      url: `/api/auth/reset/${tokenOf(reset)}`,
      payload: { password: NEW_PASSWORD },
      headers: { origin: ORIGIN },
    });
    expect(used.statusCode).toBe(410);
    expect(
      await count(
        'select count(*) n from invites where created_by = $1 and used_at is null and revoked_at is null',
        [a.userId],
      ),
    ).toBe(0);
    // A demotion keeps the user's sessions.
    expect((await get(a, '/api/auth/session')).statusCode).toBe(200);
  });

  it('rolls the whole change back when the last-admin rule refuses it', async () => {
    const a = await adminNamed('a');
    const invite = await post(a, '/api/admin/invites', { role: 'user' });
    expect((await patchUser(a, a.userId, { isActive: false })).statusCode).toBe(409);
    expect((await get(undefined, `/api/invites/${tokenOf(invite)}`)).statusCode).toBe(200);
    expect((await get(a, '/api/auth/session')).statusCode).toBe(200);
  });
});

describe('links made by a creator who is deactivated or demoted meanwhile', () => {
  // The other transaction has the creator's row locked (as the admin update does) and has not
  // committed yet; the link request, authorised before that, must not outlive the change.
  async function withHeldChange(
    creatorId: string,
    change: string,
    request: () => Promise<Res>,
  ): Promise<Res> {
    // Already seen this hour, so the session lookup does not write (and wait on) the user row.
    await db.owner.query('update users set last_seen_at = $2 where id = $1', [
      creatorId,
      '2026-12-16T10:00:00Z',
    ]);
    const other = await db.owner.connect();
    try {
      await other.query('begin');
      await other.query(`update users set ${change} where id = $1`, [creatorId]);
      let finished = false;
      const pending = request().then((res) => {
        finished = true;
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      await other.query('commit');
      return await pending;
    } finally {
      other.release();
    }
  }

  it.each([
    ['deactivated', 'is_active = false'],
    ['demoted', "role = 'user'"],
  ])(
    'refuses an invite from an admin who is %s in parallel (403, nothing stored)',
    async (_n, change) => {
      const a = await adminNamed('a');
      await adminNamed('b');
      const res = await withHeldChange(a.userId, change, () =>
        post(a, '/api/admin/invites', { role: 'admin' }),
      );
      expect(res.statusCode).toBe(403);
      expect(await count('select count(*) n from invites')).toBe(0);
      expect(await count('select count(*) n from audit_log')).toBe(0);
    },
  );

  it.each([
    ['deactivated', 'is_active = false'],
    ['demoted', "role = 'user'"],
  ])(
    'refuses a reset link from an admin who is %s in parallel (403, nothing stored)',
    async (_n, change) => {
      const a = await adminNamed('a');
      await adminNamed('b');
      const worker = await addUser('worker');
      const res = await withHeldChange(a.userId, change, () =>
        post(a, `/api/admin/users/${worker}/reset-link`),
      );
      expect(res.statusCode).toBe(403);
      expect(await count('select count(*) n from password_resets')).toBe(0);
    },
  );
});

describe('lock order between link creation and user changes', () => {
  /** An admin (the creator) and a user (the target) whose id sorts lower, plus a second admin. */
  async function lowTargetHighCreator(): Promise<{
    creator: Signed;
    second: Signed;
    target: string;
  }> {
    const first = await adminNamed(`first-${ipCounter}`);
    const second = await adminNamed(`second-${ipCounter}`);
    const [creator, other] = first.userId > second.userId ? [first, second] : [second, first];
    for (let i = 0; i < 200; i += 1) {
      const target = await addUser(`target-${ipCounter}-${i}`);
      if (target < creator.userId) return { creator, second: other, target };
    }
    throw new Error('no target id below the creator id');
  }

  it('does not deadlock when a reset link is made for a user whose id is below the creator, while that user is changed', async () => {
    const { creator, target } = await lowTargetHighCreator();
    // A side transaction holds the creator row shared, so the change below stops at it after
    // taking the target row, which is the interleaving that used to deadlock.
    const side = await db.owner.connect();
    try {
      await side.query('begin');
      await side.query('select 1 from users where id = $1 for share', [creator.userId]);
      const change = patchUser(creator, target, { isActive: false });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const link = post(creator, `/api/admin/users/${target}/reset-link`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await side.query('commit');
      const [changed, linked] = await Promise.all([change, link]);
      expect(changed.statusCode).toBe(200);
      // The change won the target row, so the link sees a deactivated user (or ran first: 201).
      expect([201, 409]).toContain(linked.statusCode);
    } finally {
      side.release();
    }
  });

  it('never answers 500 over many rounds of parallel link creation and user changes', async () => {
    for (let round = 0; round < 20; round += 1) {
      await db.owner.query(
        `truncate sessions, invites, password_resets, audit_log; delete from users where kind = 'human'`,
      );
      const { creator, second, target } = await lowTargetHighCreator();
      const results = await Promise.all([
        post(creator, `/api/admin/users/${target}/reset-link`),
        post(creator, '/api/admin/invites', { role: 'admin' }),
        patchUser(
          second,
          target,
          round % 2 === 0 ? { isActive: false } : { displayName: 'Changed' },
        ),
        patchUser(creator, target, { isActive: false }),
        post(second, `/api/admin/users/${target}/reset-link`),
        patchUser(second, creator.userId, { role: 'user' }),
      ]);
      const statuses = results.map((r) => r.statusCode);
      expect(statuses.filter((s) => s >= 500)).toEqual([]);
      for (const s of statuses) expect([200, 201, 403, 409]).toContain(s);
      expect(
        await count(`select count(*) n from users where role = 'admin' and is_active`),
      ).toBeGreaterThan(0);
    }
  });
});

describe('lock rule: the users row is locked before dependent rows', () => {
  // A holder transaction has the user row locked, as a deactivation does. The request under test
  // must wait at the user row without having locked any dependent row (checked with NOWAIT from
  // another connection), because a request that holds a dependent row while it waits for the user
  // row deadlocks with the deactivation, which needs those rows next.
  async function whileUserHeld(
    userId: string,
    request: () => Promise<Res>,
    dependentRowsFree: () => Promise<void>,
    holderChange = '',
  ): Promise<Res> {
    const holder = await db.owner.connect();
    try {
      await holder.query('begin');
      await holder.query('select 1 from users where id = $1 for update', [userId]);
      if (holderChange !== '') {
        await holder.query(`update users set ${holderChange} where id = $1`, [userId]);
      }
      let finished = false;
      const pending = request().then((res) => {
        finished = true;
        return res;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(finished).toBe(false);
      await dependentRowsFree();
      await holder.query('commit');
      return await pending;
    } finally {
      holder.release();
    }
  }

  async function seen(userId: string): Promise<void> {
    // Already seen this hour, so the session lookup does not write (and wait on) the user row.
    await db.owner.query('update users set last_seen_at = $2 where id = $1', [
      userId,
      '2026-12-16T10:00:00Z',
    ]);
  }

  it('reset use waits at the user row before claiming the reset row, and never answers 500', async () => {
    const admin = await adminNamed('boss');
    const worker = await addUser('worker');
    const link = await post(admin, `/api/admin/users/${worker}/reset-link`);
    const token = tokenOf(link);
    const res = await whileUserHeld(
      worker,
      () =>
        send({
          method: 'POST',
          url: `/api/auth/reset/${token}`,
          payload: { password: NEW_PASSWORD },
          headers: { origin: ORIGIN },
        }),
      async () => {
        const free = await db.owner.query('select id from password_resets for update nowait');
        expect(free.rowCount).toBe(1);
      },
    );
    expect(res.statusCode).toBe(200);
  });

  it('reset use after a concurrent deactivation answers 410, not 500', async () => {
    const admin = await adminNamed('boss');
    const worker = await addUser('worker');
    const token = tokenOf(await post(admin, `/api/admin/users/${worker}/reset-link`));
    const res = await whileUserHeld(
      worker,
      () =>
        send({
          method: 'POST',
          url: `/api/auth/reset/${token}`,
          payload: { password: NEW_PASSWORD },
          headers: { origin: ORIGIN },
        }),
      () => Promise.resolve(),
      'is_active = false',
    );
    expect(res.statusCode).toBe(410);
  });

  it('revoking an own session waits at the user row before locking the session row', async () => {
    const worker = await addUser('worker');
    await seen(worker);
    const mine = await signedIn(worker);
    const other = await signedIn(worker);
    const res = await whileUserHeld(
      worker,
      () => post(mine, `/api/auth/sessions/${other.sessionId}/revoke`),
      async () => {
        const free = await db.owner.query(
          'select id from sessions where id = $1 for update nowait',
          [other.sessionId],
        );
        expect(free.rowCount).toBe(1);
      },
    );
    expect(res.statusCode).toBe(200);
  });

  it("login waits at the user row before revoking the browser's previous session", async () => {
    const worker = await addUser('worker');
    await seen(worker);
    const previous = await signedIn(worker);
    const res = await whileUserHeld(
      worker,
      () =>
        send({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'worker', password: PASSWORD },
          headers: { origin: ORIGIN, cookie: previous.headers.cookie ?? '' },
        }),
      async () => {
        const free = await db.owner.query(
          'select id from sessions where id = $1 for update nowait',
          [previous.sessionId],
        );
        expect(free.rowCount).toBe(1);
      },
    );
    expect(res.statusCode).toBe(200);
  });

  it('login of a user deactivated meanwhile answers 401, not 500', async () => {
    const worker = await addUser('worker');
    const res = await whileUserHeld(
      worker,
      () =>
        send({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: 'worker', password: PASSWORD },
          headers: { origin: ORIGIN },
        }),
      () => Promise.resolve(),
      'is_active = false',
    );
    expect(res.statusCode).toBe(401);
    expect(await count('select count(*) n from sessions')).toBe(0);
  });

  it('revoking an invite waits at the admin row before locking the invite row', async () => {
    const a = await adminNamed('a');
    await adminNamed('b');
    await seen(a.userId);
    const invite = await post(a, '/api/admin/invites', { role: 'user' });
    const inviteId = invite.json<{ invite: { id: string } }>().invite.id;
    const res = await whileUserHeld(
      a.userId,
      () => post(a, `/api/admin/invites/${inviteId}/revoke`),
      async () => {
        const free = await db.owner.query(
          'select id from invites where id = $1 for update nowait',
          [inviteId],
        );
        expect(free.rowCount).toBe(1);
      },
    );
    expect(res.statusCode).toBe(200);
  });

  it('never answers 500 over many rounds of deactivation against reset use, session revoke and login', async () => {
    for (let round = 0; round < 15; round += 1) {
      await db.owner.query(
        `truncate sessions, invites, password_resets, audit_log; delete from users where kind = 'human'`,
      );
      const admin = await adminNamed(`boss${round}`);
      const worker = await addUser(`worker${round}`);
      const mine = await signedIn(worker);
      const other = await signedIn(worker);
      const token = tokenOf(await post(admin, `/api/admin/users/${worker}/reset-link`));
      const results = await Promise.all([
        patchUser(admin, worker, { isActive: false }),
        send({
          method: 'POST',
          url: `/api/auth/reset/${token}`,
          payload: { password: NEW_PASSWORD },
          headers: { origin: ORIGIN },
        }),
        post(mine, `/api/auth/sessions/${other.sessionId}/revoke`),
        send({
          method: 'POST',
          url: '/api/auth/login',
          payload: { username: `worker${round}`, password: PASSWORD },
          headers: { origin: ORIGIN, cookie: other.headers.cookie ?? '' },
        }),
      ]);
      const statuses = results.map((r) => r.statusCode);
      expect(statuses.filter((s) => s >= 500)).toEqual([]);
      expect(statuses[0]).toBe(200);
    }
  });
});

describe('POST /api/auth/password', () => {
  const change = (who: Signed, body: unknown) => post(who, '/api/auth/password', body);

  it('needs the current password and changes nothing when it is wrong', async () => {
    const userId = await addUser('worker');
    const who = await signedIn(userId);
    const other = await signedIn(userId);
    const before = await db.owner.query('select password_hash from users where id = $1', [userId]);
    const res = await change(who, {
      currentPassword: 'not-the-password',
      newPassword: NEW_PASSWORD,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: { code: 'validation_failed', fields: [{ path: 'currentPassword' }] },
    });
    expect(res.body).not.toContain(NEW_PASSWORD);
    const after = await db.owner.query('select password_hash from users where id = $1', [userId]);
    expect(after.rows).toEqual(before.rows);
    expect((await get(other, '/api/auth/session')).statusCode).toBe(200);
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('refuses a short new password and unknown fields', async () => {
    const who = await signedIn(await addUser('worker'));
    const short = await change(who, { currentPassword: PASSWORD, newPassword: 'short' });
    expect(short.statusCode).toBe(422);
    expect(short.json()).toMatchObject({ error: { fields: [{ path: 'newPassword' }] } });
    const extra = await change(who, {
      currentPassword: PASSWORD,
      newPassword: NEW_PASSWORD,
      role: 'admin',
    });
    expect(extra.statusCode).toBe(422);
    expect((await change(who, { newPassword: NEW_PASSWORD })).statusCode).toBe(422);
  });

  it('sets the password, keeps this session, revokes the others and writes an audit row', async () => {
    const userId = await addUser('worker');
    const current = await signedIn(userId);
    const other1 = await signedIn(userId);
    const other2 = await signedIn(userId);
    const bystander = await signedIn(await addUser('bystander'));

    const res = await change(current, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, otherSessionsRevoked: 2 });
    expect(res.body).not.toContain(NEW_PASSWORD);

    const { rows } = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [userId],
    );
    expect(await verify(rows[0]?.password_hash ?? '', NEW_PASSWORD)).toBe(true);
    expect(await verify(rows[0]?.password_hash ?? '', PASSWORD)).toBe(false);

    expect((await get(current, '/api/auth/session')).statusCode).toBe(200);
    expect((await get(other1, '/api/auth/session')).statusCode).toBe(401);
    expect((await get(other2, '/api/auth/session')).statusCode).toBe(401);
    expect((await get(bystander, '/api/auth/session')).statusCode).toBe(200);

    expect(await auditRows()).toEqual([
      {
        action: 'user.password_changed',
        actor_id: userId,
        target_id: userId,
        details: { userId, otherSessionsRevoked: 2 },
      },
    ]);
    const login = await send({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'worker', password: NEW_PASSWORD },
      headers: { origin: ORIGIN },
    });
    expect(login.statusCode).toBe(200);
  });

  it('limits attempts per user', async () => {
    const who = await signedIn(await addUser('worker'));
    for (let i = 0; i < 10; i += 1) {
      expect(
        (await change(who, { currentPassword: 'wrong-password-x', newPassword: NEW_PASSWORD }))
          .statusCode,
      ).toBe(422);
    }
    const over = await change(who, { currentPassword: PASSWORD, newPassword: NEW_PASSWORD });
    expect(over.statusCode).toBe(429);
  });
});

describe('PATCH /api/auth/account', () => {
  const patch = (who: Signed, body: unknown) =>
    send({
      method: 'PATCH',
      url: '/api/auth/account',
      payload: body as object,
      headers: who.headers,
    });

  it('changes the display name, username and email, and audits them without values', async () => {
    const userId = await addUser('worker');
    const who = await signedIn(userId);
    const res = await patch(who, {
      displayName: 'Worker Bee',
      username: 'Worker.Bee',
      email: 'bee@example.com',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      user: {
        id: userId,
        username: 'worker.bee',
        email: 'bee@example.com',
        displayName: 'Worker Bee',
        role: 'user',
      },
    });
    const session = await get(who, '/api/auth/session');
    expect(session.json()).toMatchObject({
      user: { username: 'worker.bee', displayName: 'Worker Bee' },
    });
    const rows = await auditRows();
    expect(rows.map((r) => [r.action, r.details])).toEqual([
      ['user.display_name_changed', { userId }],
      ['user.login_changed', { userId, usernameChanged: true, emailChanged: true }],
    ]);
    expect(JSON.stringify(rows)).not.toContain('bee');

    const cleared = await patch(who, { email: '' });
    expect(cleared.json()).toMatchObject({ user: { email: null } });
  });

  it('refuses a username or email that someone else has, ignoring case', async () => {
    await addUser('taken-name', { email: 'taken@example.com' });
    const userId = await addUser('worker');
    const who = await signedIn(userId);
    const nameClash = await patch(who, { username: 'TAKEN-NAME' });
    expect(nameClash.statusCode).toBe(422);
    expect(nameClash.json()).toMatchObject({ error: { fields: [{ path: 'username' }] } });
    const mailClash = await patch(who, { email: 'Taken@Example.com' });
    expect(mailClash.statusCode).toBe(422);
    expect(mailClash.json()).toMatchObject({ error: { fields: [{ path: 'email' }] } });
    // The violated constraint name is for the server only.
    for (const clash of [nameClash, mailClash]) {
      expect(clash.json<{ error: Record<string, unknown> }>().error).not.toHaveProperty(
        'constraint',
      );
      expect(clash.body).not.toContain('users_');
    }
    // The Anson username is reserved too.
    expect((await patch(who, { username: 'anson' })).statusCode).toBe(422);
    const { rows } = await db.owner.query<{ username: string; email: string | null }>(
      'select username, email from users where id = $1',
      [userId],
    );
    expect(rows[0]).toEqual({ username: 'worker', email: null });
    expect(await count('select count(*) n from audit_log')).toBe(0);
    // Keeping your own username (any case) is not a clash.
    expect((await patch(who, { username: 'WORKER' })).statusCode).toBe(200);
  });

  it('cannot change the role, active flag or anything else about yourself', async () => {
    const userId = await addUser('worker');
    const who = await signedIn(userId);
    for (const body of [{ role: 'admin' }, { isActive: false }, { id: ANSON_ID }, {}]) {
      expect((await patch(who, body)).statusCode).toBe(422);
    }
    expect((await userRow(userId)).role).toBe('user');
  });
});

describe('own sessions', () => {
  it("lists only the caller's live sessions and marks the current one", async () => {
    const userId = await addUser('worker');
    const mine1 = await signedIn(userId);
    const mine2 = await signedIn(userId);
    const revoked = await signedIn(userId);
    await post(revoked, `/api/auth/sessions/${revoked.sessionId}/revoke`);
    const theirs = await signedIn(await addUser('other'));

    const res = await get(mine1, '/api/auth/sessions');
    expect(res.statusCode).toBe(200);
    const sessions = res.json<{ sessions: { id: string; current: boolean }[] }>().sessions;
    expect(sessions.map((s) => s.id).sort()).toEqual([mine1.sessionId, mine2.sessionId].sort());
    expect(sessions.find((s) => s.id === mine1.sessionId)?.current).toBe(true);
    expect(sessions.find((s) => s.id === mine2.sessionId)?.current).toBe(false);
    expect(sessions.find((s) => s.id === theirs.sessionId)).toBeUndefined();
    expect(Object.keys(sessions[0] ?? {}).sort()).toEqual(
      ['createdAt', 'current', 'expiresAt', 'id', 'idleExpiresAt'].sort(),
    );
    expect(res.body).not.toContain(mine1.headers['x-csrf-token'] ?? 'x');
  });

  it("revokes another of your sessions, and answers 404 for someone else's", async () => {
    const userId = await addUser('worker');
    const mine1 = await signedIn(userId);
    const mine2 = await signedIn(userId);
    const theirs = await signedIn(await addUser('other'));

    const denied = await post(mine1, `/api/auth/sessions/${theirs.sessionId}/revoke`);
    expect(denied.statusCode).toBe(404);
    expect((await get(theirs, '/api/auth/session')).statusCode).toBe(200);
    expect((await post(mine1, '/api/auth/sessions/not-a-uuid/revoke')).statusCode).toBe(404);
    expect(
      (await post(mine1, '/api/auth/sessions/11111111-1111-4111-8111-111111111111/revoke'))
        .statusCode,
    ).toBe(404);

    const done = await post(mine1, `/api/auth/sessions/${mine2.sessionId}/revoke`);
    expect(done.statusCode).toBe(200);
    expect(done.json()).toEqual({ ok: true });
    expect((await get(mine2, '/api/auth/session')).statusCode).toBe(401);
    expect((await get(mine1, '/api/auth/session')).statusCode).toBe(200);
    // Already dead: the same 404.
    expect((await post(mine1, `/api/auth/sessions/${mine2.sessionId}/revoke`)).statusCode).toBe(
      404,
    );

    const audit = (await auditRows()).filter((r) => r.action === 'user.sessions_revoked');
    expect(audit.map((r) => r.details)).toEqual([{ userId, sessionsRevoked: 1 }]);
  });

  it('signs the browser out when the current session is revoked', async () => {
    const who = await signedIn(await addUser('worker'));
    const res = await post(who, `/api/auth/sessions/${who.sessionId}/revoke`);
    expect(res.statusCode).toBe(200);
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await get(who, '/api/auth/session')).statusCode).toBe(401);
  });
});
