import { createHash } from 'node:crypto';
import path from 'node:path';
import { Writable } from 'node:stream';
import { verify } from '@node-rs/argon2';
import type { FastifyInstance, InjectOptions, RouteOptions } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { hashPassword } from '../../src/server/auth/password';
import { createSession } from '../../src/server/auth/sessions';
import { withTx } from '../../src/server/db/tx';
import { LIMITS } from '../../src/server/security/rate-limit';
import { PRE_SESSION_ENDPOINTS } from '../../src/server/security/csrf';
import { fakeClock } from '../../src/shared/clock';
import type { FakeClock } from '../../src/shared/clock';
import { ok } from '../../src/shared/result';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

const MIGRATIONS = path.join(process.cwd(), 'migrations');
const PUBLIC_URL = 'https://anson.example.com';
const ANSON_ID = '00000000-0000-4000-8000-00000000a501';
const PASSWORD = 'correct-password-1';
const NEW_PASSWORD = 'brand-new-password-2';
const T0 = '2026-12-16T10:30:45.123Z';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ORIGIN = 'http://localhost:3000';
const UNKNOWN_TOKEN = 'A'.repeat(43);

let db: TestDb;
let passwordHash: string;
let ipCounter = 0;

function freshIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  routes: RouteOptions[];
  logs: () => string;
}

function makeApp(publicUrl: string = PUBLIC_URL): Harness {
  const clock = fakeClock(T0);
  const routes: RouteOptions[] = [];
  const chunks: string[] = [];
  const logStream = new Writable({
    write(chunk: Buffer, _enc, done) {
      chunks.push(chunk.toString());
      done();
    },
  });
  const app = buildApp({
    version: '1.0.0',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: 'debug',
    logStream,
    publicUrl,
    auth: createAuth({ pool: db.app, clock }),
    onRoute: (route) => routes.push(route),
  });
  return { app, clock, routes, logs: () => chunks.join('') };
}

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

function send(options: InjectOptions): Promise<Res> {
  // A payload is always sent as JSON text, so a string or an array body reaches the handler.
  const hasBody = options.payload !== undefined;
  return h.app.inject({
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
  options: { role?: 'admin' | 'user'; active?: boolean } = {},
): Promise<string> {
  const { rows } = await db.owner.query<{ id: string }>(
    `insert into users (kind, username, display_name, password_hash, role, is_active)
     values ('human', $1, $2, $3, $4, $5) returning id::text as id`,
    [username, `Display ${username}`, passwordHash, options.role ?? 'user', options.active ?? true],
  );
  return rows[0]?.id ?? '';
}

interface Signed {
  userId: string;
  headers: Record<string, string>;
}

/** A live session for a user, made directly (the login route has its own tests). */
async function signedIn(userId: string): Promise<Signed> {
  const session = await withTx(db.app, async (tx) => ok(await createSession(tx, userId, h.clock)));
  if (!session.ok) throw new Error('session failed');
  return {
    userId,
    headers: {
      cookie: `anson_sid=${session.value.token}`,
      'x-csrf-token': session.value.csrfToken,
      origin: ORIGIN,
    },
  };
}

async function admin(): Promise<Signed> {
  return signedIn(await addUser('admin', { role: 'admin' }));
}

async function createInviteLink(
  who: Signed,
  body: unknown = {},
  headers: Record<string, string> = {},
): Promise<{ res: Res; link: string; token: string; id: string }> {
  const res = await send({
    method: 'POST',
    url: '/api/admin/invites',
    payload: body as object,
    headers: { ...who.headers, ...headers },
  });
  const json = res.json<{ link?: string; invite?: { id: string } }>();
  const link = json.link ?? '';
  return { res, link, token: link.split('/').pop() ?? '', id: json.invite?.id ?? '' };
}

function accept(
  token: string,
  body: unknown,
  headers: Record<string, string> = {},
  remoteAddress?: string,
): Promise<Res> {
  return send({
    ...(remoteAddress === undefined ? {} : { remoteAddress }),
    method: 'POST',
    url: `/api/invites/${token}/accept`,
    payload: body as object,
    headers: { origin: ORIGIN, ...headers },
  });
}

function acceptBody(username = 'newbie', extra: Record<string, unknown> = {}): object {
  return { displayName: 'New Person', username, password: NEW_PASSWORD, ...extra };
}

async function createResetLink(
  who: Signed,
  userId: string,
): Promise<{ res: Res; link: string; token: string }> {
  const res = await send({
    method: 'POST',
    url: `/api/admin/users/${userId}/reset-link`,
    headers: who.headers,
  });
  const link = res.json<{ link?: string }>().link ?? '';
  return { res, link, token: link.split('/').pop() ?? '' };
}

function useReset(token: string, password: string, headers: Record<string, string> = {}) {
  return send({
    method: 'POST',
    url: `/api/auth/reset/${token}`,
    payload: { password },
    headers: { origin: ORIGIN, ...headers },
  });
}

function withoutRequestId(res: Res): unknown {
  const rest = { ...res.json<{ error: Record<string, unknown> }>().error };
  delete rest.requestId;
  return { status: res.statusCode, error: rest, cookies: res.headers['set-cookie'] };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

async function count(sql: string, values: unknown[] = []): Promise<number> {
  const { rows } = await db.owner.query<{ n: string }>(sql, values);
  return Number(rows[0]?.n ?? 0);
}

function cookieOf(res: Res): string {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)];
  const header = list.find((c) => !c.includes('Max-Age=0'));
  if (header === undefined) throw new Error('no session cookie');
  return header.split(';')[0] ?? '';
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

let h: Harness;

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
  // Back to a fresh instance: only the Anson user. audit_log is append-only for the runtime role,
  // so it is truncated as the owner.
  await db.owner.query(
    `truncate sessions, invites, password_resets, instance_settings, audit_log;
     delete from users where kind = 'human'`,
  );
  h = makeApp();
});

afterEach(async () => {
  await h.app.close();
});

describe('creating an invite', () => {
  it('returns the link once, stores only the SHA-256, and defaults to a user invite for 7 days', async () => {
    const who = await admin();
    const { res, link, token, id } = await createInviteLink(who);
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    // The request came from http://localhost:3000, which passes the origin rules.
    expect(link).toBe(`http://localhost:3000/invite/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.json()).toEqual({
      invite: { id, role: 'user', expiresAt: new Date(Date.parse(T0) + 7 * DAY).toISOString() },
      link,
    });

    const { rows } = await db.owner.query<{
      token_hash: Buffer;
      instance_role: string;
      board_id: string | null;
      board_role: string | null;
      created_by: string;
      expires_at: Date;
      used_at: Date | null;
    }>('select * from invites');
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row?.token_hash.equals(sha256(token))).toBe(true);
    expect(row?.instance_role).toBe('user');
    expect(row?.created_by).toBe(who.userId);
    expect(row?.expires_at.toISOString()).toBe(new Date(Date.parse(T0) + 7 * DAY).toISOString());
    // An instance invite names no board; board invites come from POST /api/boards/:key/invites.
    expect(row?.board_id).toBeNull();
    expect(row?.board_role).toBeNull();
    expect(JSON.stringify(row)).not.toContain(token);
  });

  it('accepts a role and an expiry, and refuses board fields and bad values (board invites have their own route)', async () => {
    const who = await admin();
    const custom = await createInviteLink(who, { role: 'admin', expiresInDays: 2 });
    expect(custom.res.statusCode).toBe(201);
    expect(custom.res.json<{ invite: { role: string } }>().invite.role).toBe('admin');
    const { rows } = await db.owner.query<{ instance_role: string; expires_at: Date }>(
      'select instance_role, expires_at from invites',
    );
    expect(rows[0]?.instance_role).toBe('admin');
    expect(rows[0]?.expires_at.getTime()).toBe(Date.parse(T0) + 2 * DAY);

    const bad: unknown[] = [
      { boardId: ANSON_ID, boardRole: 'member' },
      { boardRole: 'member' },
      { role: 'owner' },
      { expiresInDays: 0 },
      { expiresInDays: 31 },
      { expiresInDays: 1.5 },
      'text',
      [],
    ];
    for (const body of bad) {
      const res = await createInviteLink(who, body);
      expect([body, res.res.statusCode]).toEqual([body, 422]);
    }
    expect(await count('select count(*) n from invites')).toBe(1);
  });

  it('builds the link from an allowed Origin or Referer, else from ANSON_PUBLIC_URL', async () => {
    const who = await admin();
    const cases: [Record<string, string>, string][] = [
      [{ origin: 'http://127.0.0.1:3000' }, 'http://127.0.0.1:3000'],
      [{ origin: PUBLIC_URL }, PUBLIC_URL],
      [{ origin: 'https://evil.example.net' }, PUBLIC_URL],
      [{ origin: 'null' }, PUBLIC_URL],
      [{ origin: 'http://localhost:3000/path' }, PUBLIC_URL],
      [{ origin: '', referer: 'http://localhost:3000/admin/users' }, 'http://localhost:3000'],
      [{ origin: '', referer: 'https://evil.example.net/x' }, PUBLIC_URL],
      [{ origin: '' }, PUBLIC_URL],
    ];
    for (const [headers, base] of cases) {
      const { res, token } = await createInviteLink(who, {}, headers);
      expect([headers, res.statusCode]).toEqual([headers, 201]);
      expect([headers, res.json<{ link: string }>().link]).toEqual([
        headers,
        `${base}/invite/${token}`,
      ]);
    }
  });

  it('is admin-only, and needs the CSRF token', async () => {
    const user = await signedIn(await addUser('plain'));
    const denied = await createInviteLink(user);
    expect(denied.res.statusCode).toBe(403);
    expect(denied.res.json()).toMatchObject({ error: { code: 'forbidden' } });
    expect(denied.res.body).not.toContain('/invite/');

    const who = await admin();
    const noCsrf = await send({
      method: 'POST',
      url: '/api/admin/invites',
      payload: {},
      headers: { cookie: who.headers.cookie ?? '' },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect(noCsrf.json()).toMatchObject({ error: { code: 'csrf_failed' } });

    const anonymous = await send({ method: 'POST', url: '/api/admin/invites', payload: {} });
    expect(anonymous.statusCode).toBe(401);
    expect(await count('select count(*) n from invites')).toBe(0);
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('writes an audit row in the same commit, with ids only and no token', async () => {
    const who = await admin();
    const { id, token } = await createInviteLink(who, { role: 'admin' });
    const rows = await auditRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      action: 'invite.created',
      actor_id: who.userId,
      target_id: id,
      details: { inviteId: id, role: 'admin', boardId: null, boardRole: null },
    });
    expect(JSON.stringify(rows)).not.toContain(token);
  });
});

describe('opening and accepting an invite', () => {
  it('shows the invite to anyone with the link, without a session', async () => {
    const { token } = await createInviteLink(await admin(), { role: 'admin' });
    const res = await send({ method: 'GET', url: `/api/invites/${token}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      invite: {
        role: 'admin',
        expiresAt: new Date(Date.parse(T0) + 7 * DAY).toISOString(),
        // An instance invite names no board (board invites are covered by members.int.test.ts).
        board: null,
      },
    });
    expect(res.body).not.toContain(token);
  });

  it('creates a human user, marks the invite used, signs the user in and audits it', async () => {
    const who = await admin();
    const { token, id } = await createInviteLink(who, { role: 'admin' });
    const res = await accept(token, acceptBody('Newbie', { email: 'new@example.com' }));
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<{ user: Record<string, unknown>; csrfToken: string }>();
    expect(body.user).toEqual({
      id: String(body.user.id),
      username: 'newbie',
      email: 'new@example.com',
      displayName: 'New Person',
      role: 'admin',
    });
    expect(res.body).not.toContain(token);
    expect(res.body).not.toContain(NEW_PASSWORD);

    const { rows: users } = await db.owner.query<{
      kind: string;
      password_hash: string;
      is_active: boolean;
    }>(`select kind, password_hash, is_active from users where username = 'newbie'`);
    expect(users[0]).toMatchObject({ kind: 'human', is_active: true });
    expect(users[0]?.password_hash.startsWith('$argon2id$')).toBe(true);
    expect(await verify(users[0]?.password_hash ?? '', NEW_PASSWORD)).toBe(true);

    const { rows: invites } = await db.owner.query<{ used_at: Date; used_by: string }>(
      'select used_at, used_by::text from invites where id = $1',
      [id],
    );
    expect(invites[0]?.used_at.toISOString()).toBe(T0);
    expect(invites[0]?.used_by).toBe(body.user.id);

    // The cookie it sets is a working session, with the csrf token in the body.
    const session = await send({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: cookieOf(res) },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json<{ user: { id: string }; csrfToken: string }>()).toMatchObject({
      user: { id: body.user.id },
      csrfToken: body.csrfToken,
    });
    expect(String(res.headers['set-cookie'])).toMatch(/HttpOnly/);

    const userId = String(body.user.id);
    const audit = (await auditRows()).slice(1);
    expect(audit).toEqual([
      {
        action: 'user.created',
        actor_id: userId,
        target_id: userId,
        details: { userId, role: 'admin', viaInvite: true },
      },
      {
        action: 'invite.accepted',
        actor_id: userId,
        target_id: id,
        details: { inviteId: id, userId },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('answers 410 for an unknown, malformed, used, expired and revoked token, all alike', async () => {
    const who = await admin();
    const used = await createInviteLink(who);
    expect((await accept(used.token, acceptBody('first'))).statusCode).toBe(201);
    const expired = await createInviteLink(who, { expiresInDays: 1 });
    const revoked = await createInviteLink(who);
    const open = await createInviteLink(who);
    await send({
      method: 'POST',
      url: `/api/admin/invites/${revoked.id}/revoke`,
      headers: who.headers,
    });
    h.clock.advance(DAY);
    const fresh = await createInviteLink(who);
    const users = await count('select count(*) n from users');
    await send({
      method: 'POST',
      url: `/api/admin/invites/${open.id}/revoke`,
      headers: who.headers,
    });

    const tokens = [
      UNKNOWN_TOKEN,
      'short',
      `${'A'.repeat(42)}!`,
      used.token,
      expired.token,
      revoked.token,
      open.token,
    ];
    const seen: string[] = [];
    for (const token of tokens) {
      // The body is valid and invalid in turn: it must not change the answer for a dead link.
      for (const body of [acceptBody('late'), {}, 'junk']) {
        const res = await accept(token, body);
        expect([token, res.statusCode]).toEqual([token, 410]);
        expect(res.json()).toMatchObject({ error: { code: 'gone' } });
        seen.push(JSON.stringify(withoutRequestId(res)));
      }
      const preview = await send({ method: 'GET', url: `/api/invites/${token}` });
      expect([token, preview.statusCode]).toEqual([token, 410]);
      seen.push(JSON.stringify(withoutRequestId(preview)));
    }
    expect(new Set(seen).size).toBe(1);
    expect(await count('select count(*) n from users')).toBe(users);
    expect(await count(`select count(*) n from users where username = 'late'`)).toBe(0);
    // The fresh invite is untouched by all of it.
    expect((await send({ method: 'GET', url: `/api/invites/${fresh.token}` })).statusCode).toBe(
      200,
    );
  });

  it('expires exactly at its expiry time', async () => {
    const { token } = await createInviteLink(await admin());
    h.clock.advance(7 * DAY - 1);
    expect((await send({ method: 'GET', url: `/api/invites/${token}` })).statusCode).toBe(200);
    h.clock.advance(1);
    expect((await accept(token, acceptBody())).statusCode).toBe(410);
    expect(await count(`select count(*) n from users where username = 'newbie'`)).toBe(0);
  });

  it('creates exactly one user when the same token is accepted in parallel', async () => {
    const { token } = await createInviteLink(await admin());
    const before = await count('select count(*) n from users');
    const results = await Promise.all(
      ['par-1', 'par-2', 'par-3', 'par-4', 'par-5', 'par-6'].map((name) =>
        accept(token, acceptBody(name)),
      ),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 410, 410, 410, 410, 410]);
    expect(results.filter((r) => r.statusCode === 410)).toHaveLength(results.length - 1);
    expect(await count('select count(*) n from users')).toBe(before + 1);
    expect(await count(`select count(*) n from audit_log where action = 'invite.accepted'`)).toBe(
      1,
    );
    expect(await count(`select count(*) n from audit_log where action = 'user.created'`)).toBe(1);
    // The admin's own session is the only other one.
    expect(await count('select count(*) n from sessions')).toBe(2);
    const losers = results.filter((r) => r.statusCode === 410);
    for (const loser of losers) expect(loser.headers['set-cookie']).toBeUndefined();
  });

  it('leaves the invite usable, and writes nothing, when the username is taken', async () => {
    const { token, id } = await createInviteLink(await admin());
    const auditBefore = await count('select count(*) n from audit_log');
    for (const name of ['ADMIN', 'anson']) {
      const res = await accept(token, acceptBody(name));
      expect([name, res.statusCode]).toEqual([name, 422]);
      expect(res.json()).toMatchObject({
        error: { code: 'validation_failed', fields: [{ path: 'username' }] },
      });
    }
    const { rows } = await db.owner.query<{ used_at: Date | null; used_by: string | null }>(
      'select used_at, used_by::text from invites where id = $1',
      [id],
    );
    expect(rows[0]).toEqual({ used_at: null, used_by: null });
    expect(await count('select count(*) n from audit_log')).toBe(auditBefore);
    expect((await accept(token, acceptBody('fine'))).statusCode).toBe(201);
  });

  it('rejects a bad body with 422 and leaves the invite open', async () => {
    const { token } = await createInviteLink(await admin());
    const bad: unknown[] = [
      {},
      'text',
      acceptBody('x'),
      acceptBody('ok-name', { password: 'short' }),
      acceptBody('ok-name', { email: 'not-an-email' }),
      acceptBody('ok-name', { role: 'admin' }),
      { displayName: '', username: 'ok-name', password: NEW_PASSWORD },
    ];
    for (const body of bad) {
      const res = await accept(token, body);
      expect([body, res.statusCode]).toEqual([body, 422]);
      expect(res.body).not.toContain(NEW_PASSWORD);
    }
    expect(await count(`select count(*) n from users where kind = 'human'`)).toBe(1);
    expect((await accept(token, acceptBody('ok-name'))).statusCode).toBe(201);
  });

  it('refuses a request without a same-origin Origin or Referer, and replaces a held session', async () => {
    const who = await admin();
    const { token } = await createInviteLink(who);
    const noOrigin = await send({
      method: 'POST',
      url: `/api/invites/${token}/accept`,
      payload: acceptBody(),
    });
    expect(noOrigin.statusCode).toBe(403);
    const foreign = await accept(token, acceptBody(), { origin: 'https://evil.example.net' });
    expect(foreign.statusCode).toBe(403);
    expect(await count(`select count(*) n from users where username = 'newbie'`)).toBe(0);

    // A browser that already holds a session (here the admin's) is signed out of it.
    const res = await accept(token, acceptBody(), { cookie: who.headers.cookie ?? '' });
    expect(res.statusCode).toBe(201);
    const old = await send({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: who.headers.cookie ?? '' },
    });
    expect(old.statusCode).toBe(401);
  });
});

describe('revoking an invite', () => {
  it('lets an admin revoke an open invite once, and writes an audit row', async () => {
    const who = await admin();
    const { token, id } = await createInviteLink(who);
    const res = await send({
      method: 'POST',
      url: `/api/admin/invites/${id}/revoke`,
      headers: who.headers,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect((await accept(token, acceptBody())).statusCode).toBe(410);
    expect((await send({ method: 'GET', url: `/api/invites/${token}` })).statusCode).toBe(410);

    const again = await send({
      method: 'POST',
      url: `/api/admin/invites/${id}/revoke`,
      headers: who.headers,
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ error: { code: 'invalid_state' } });

    const audit = (await auditRows()).filter((r) => r.action === 'invite.revoked');
    expect(audit).toEqual([
      {
        action: 'invite.revoked',
        actor_id: who.userId,
        target_id: id,
        details: { inviteId: id },
      },
    ]);
  });

  it('answers 404 for an unknown or malformed id, 409 for a used or expired invite, 403 to a non-admin', async () => {
    const who = await admin();
    const revoke = (target: string, headers = who.headers) =>
      send({ method: 'POST', url: `/api/admin/invites/${target}/revoke`, headers });
    expect((await revoke(ANSON_ID)).statusCode).toBe(404);
    expect((await revoke('not-a-uuid')).statusCode).toBe(404);

    const used = await createInviteLink(who);
    await accept(used.token, acceptBody());
    expect((await revoke(used.id)).statusCode).toBe(409);

    const expired = await createInviteLink(who, { expiresInDays: 1 });
    h.clock.advance(DAY);
    expect((await revoke(expired.id)).statusCode).toBe(409);

    const open = await createInviteLink(who);
    const user = await signedIn(await addUser('plain'));
    expect((await revoke(open.id, user.headers)).statusCode).toBe(403);
    expect((await send({ method: 'GET', url: `/api/invites/${open.token}` })).statusCode).toBe(200);
  });
});

describe('creating a reset link', () => {
  it('returns a 24 h link once and stores only its SHA-256', async () => {
    const who = await admin();
    const target = await addUser('target');
    const { res, link, token } = await createResetLink(who, target);
    expect(res.statusCode).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(link).toBe(`http://localhost:3000/reset/${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(res.json<{ expiresAt: string }>().expiresAt).toBe(
      new Date(Date.parse(T0) + DAY).toISOString(),
    );

    const { rows } = await db.owner.query<{
      token_hash: Buffer;
      user_id: string;
      created_by: string;
      expires_at: Date;
      used_at: Date | null;
    }>('select * from password_resets');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.token_hash.equals(sha256(token))).toBe(true);
    expect(rows[0]?.user_id).toBe(target);
    expect(rows[0]?.created_by).toBe(who.userId);
    expect(rows[0]?.expires_at.getTime()).toBe(Date.parse(T0) + DAY);
    expect(JSON.stringify(rows[0])).not.toContain(token);

    const audit = await auditRows();
    expect(audit).toEqual([
      {
        action: 'user.reset_link_created',
        actor_id: who.userId,
        target_id: target,
        details: { userId: target },
      },
    ]);
    expect(JSON.stringify(audit)).not.toContain(token);
  });

  it('is admin-only, and refuses the Anson user, unknown ids and deactivated users', async () => {
    const who = await admin();
    const target = await addUser('target');
    const user = await signedIn(await addUser('plain'));
    expect((await createResetLink(user, target)).res.statusCode).toBe(403);
    expect(
      (await send({ method: 'POST', url: `/api/admin/users/${target}/reset-link` })).statusCode,
    ).toBe(401);
    const noCsrf = await send({
      method: 'POST',
      url: `/api/admin/users/${target}/reset-link`,
      headers: { cookie: who.headers.cookie ?? '' },
    });
    expect(noCsrf.statusCode).toBe(403);

    const anson = await createResetLink(who, ANSON_ID);
    expect(anson.res.statusCode).toBe(404);
    expect(anson.res.body).not.toContain('/reset/');
    expect(
      (await createResetLink(who, '11111111-1111-4111-8111-111111111111')).res.statusCode,
    ).toBe(404);
    expect((await createResetLink(who, 'not-a-uuid')).res.statusCode).toBe(404);
    const inactive = await addUser('gone', { active: false });
    const refused = await createResetLink(who, inactive);
    expect(refused.res.statusCode).toBe(409);
    expect(await count('select count(*) n from password_resets')).toBe(0);
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('is impossible for the Anson user at the database too', async () => {
    const who = await admin();
    for (const pool of [db.owner, db.app]) {
      await expect(
        pool.query(
          `insert into password_resets (token_hash, user_id, created_by, expires_at)
           values ($1, $2, $3, now() + interval '1 day')`,
          [sha256('anson'), ANSON_ID, who.userId],
        ),
      ).rejects.toThrow(/Anson user cannot have/);
    }
    expect(await count('select count(*) n from password_resets')).toBe(0);
  });
});

describe('using a reset link', () => {
  it('sets the password, revokes every session of the user, starts a new one, and audits it', async () => {
    const who = await admin();
    const target = await addUser('target');
    const first = await signedIn(target);
    const second = await signedIn(target);
    const other = await signedIn(await addUser('bystander'));
    const { token } = await createResetLink(who, target);

    const res = await useReset(token, NEW_PASSWORD, { cookie: first.headers.cookie ?? '' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain(token);
    expect(res.body).not.toContain(NEW_PASSWORD);
    const body = res.json<{ user: { id: string; username: string }; csrfToken: string }>();
    expect(body.user).toMatchObject({ id: target, username: 'target' });

    const stored = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [target],
    );
    expect(await verify(stored.rows[0]?.password_hash ?? '', NEW_PASSWORD)).toBe(true);
    expect(await verify(stored.rows[0]?.password_hash ?? '', PASSWORD)).toBe(false);

    for (const old of [first, second]) {
      const check = await send({
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie: old.headers.cookie ?? '' },
      });
      expect(check.statusCode).toBe(401);
    }
    // Someone else's session is untouched; the new one works.
    const bystander = await send({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: other.headers.cookie ?? '' },
    });
    expect(bystander.statusCode).toBe(200);
    const fresh = await send({
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: cookieOf(res) },
    });
    expect(fresh.statusCode).toBe(200);
    expect(fresh.json<{ user: { id: string } }>().user.id).toBe(target);
    expect(
      await count('select count(*) n from sessions where user_id = $1 and revoked_at is null', [
        target,
      ]),
    ).toBe(1);

    // The new password logs in; the old one does not.
    const login = (password: string) =>
      send({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'target', password },
        headers: { origin: ORIGIN },
      });
    expect((await login(NEW_PASSWORD)).statusCode).toBe(200);
    expect((await login(PASSWORD)).statusCode).toBe(401);

    const audit = (await auditRows()).filter((r) => r.action === 'user.password_reset');
    expect(audit).toEqual([
      {
        action: 'user.password_reset',
        actor_id: target,
        target_id: target,
        details: { userId: target, sessionsRevoked: 2 },
      },
    ]);
    expect(JSON.stringify(await auditRows())).not.toContain(token);
  });

  it('works once: a second use, an expired, an unknown and a malformed link all answer the same 410', async () => {
    const who = await admin();
    const target = await addUser('target');
    const used = await createResetLink(who, target);
    expect((await useReset(used.token, NEW_PASSWORD)).statusCode).toBe(200);
    const expired = await createResetLink(who, target);
    h.clock.advance(DAY);
    const fresh = await createResetLink(who, target);

    const seen: string[] = [];
    for (const token of [used.token, expired.token, UNKNOWN_TOKEN, 'short']) {
      for (const password of ['another-password-3', 'x']) {
        const res = await useReset(token, password);
        expect([token, res.statusCode]).toEqual([token, 410]);
        expect(res.json()).toMatchObject({ error: { code: 'gone' } });
        seen.push(JSON.stringify(withoutRequestId(res)));
      }
    }
    expect(new Set(seen).size).toBe(1);
    // None of that changed the password.
    const { rows } = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [target],
    );
    expect(await verify(rows[0]?.password_hash ?? '', NEW_PASSWORD)).toBe(true);
    expect((await useReset(fresh.token, 'another-password-3')).statusCode).toBe(200);
  });

  it('expires exactly 24 hours after creation', async () => {
    const target = await addUser('target');
    const { token } = await createResetLink(await admin(), target);
    h.clock.advance(DAY - 1);
    expect((await useReset(token, 'short')).statusCode).toBe(422);
    h.clock.advance(1);
    expect((await useReset(token, NEW_PASSWORD)).statusCode).toBe(410);
  });

  it('resets the password once when the same link is used in parallel', async () => {
    const who = await admin();
    const target = await addUser('target');
    await signedIn(target);
    const { token } = await createResetLink(who, target);
    const passwords = [
      'parallel-password-1',
      'parallel-password-2',
      'parallel-password-3',
      'parallel-password-4',
    ];
    const results = await Promise.all(passwords.map((p) => useReset(token, p)));
    expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
    expect(results.filter((r) => r.statusCode === 410)).toHaveLength(passwords.length - 1);
    for (const loser of results.filter((r) => r.statusCode === 410)) {
      expect(loser.headers['set-cookie']).toBeUndefined();
    }
    const winner = passwords[results.findIndex((r) => r.statusCode === 200)] ?? '';
    const { rows } = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [target],
    );
    expect(await verify(rows[0]?.password_hash ?? '', winner)).toBe(true);
    expect(
      await count(`select count(*) n from audit_log where action = 'user.password_reset'`),
    ).toBe(1);
    expect(
      await count('select count(*) n from sessions where user_id = $1 and revoked_at is null', [
        target,
      ]),
    ).toBe(1);
  });

  it("consumes the user's other open links, and refuses a link whose user was deactivated", async () => {
    const who = await admin();
    const target = await addUser('target');
    const a = await createResetLink(who, target);
    const b = await createResetLink(who, target);
    expect((await useReset(a.token, NEW_PASSWORD)).statusCode).toBe(200);
    expect((await useReset(b.token, 'another-password-3')).statusCode).toBe(410);

    const sleeper = await addUser('sleeper');
    const c = await createResetLink(who, sleeper);
    await db.owner.query('update users set is_active = false where id = $1', [sleeper]);
    const res = await useReset(c.token, NEW_PASSWORD);
    expect(res.statusCode).toBe(410);
    const { rows } = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [sleeper],
    );
    expect(rows[0]?.password_hash).toBe(passwordHash);
  });

  it('needs a same-origin Origin or Referer, and no CSRF token', async () => {
    const target = await addUser('target');
    const { token } = await createResetLink(await admin(), target);
    const none = await send({
      method: 'POST',
      url: `/api/auth/reset/${token}`,
      payload: { password: NEW_PASSWORD },
    });
    expect(none.statusCode).toBe(403);
    const foreign = await useReset(token, NEW_PASSWORD, { origin: 'https://evil.example.net' });
    expect(foreign.statusCode).toBe(403);
    const referer = await send({
      method: 'POST',
      url: `/api/auth/reset/${token}`,
      payload: { password: NEW_PASSWORD },
      headers: { referer: 'http://localhost:3000/reset/abc' },
    });
    expect(referer.statusCode).toBe(200);
  });
});

describe('secrets and limits', () => {
  it('never puts a token in the logs, the audit log, the database or any response but the creating one', async () => {
    const who = await admin();
    const target = await addUser('target');
    const invite = await createInviteLink(who);
    const reset = await createResetLink(who, target);
    const responses: Res[] = [
      await send({ method: 'GET', url: `/api/invites/${invite.token}` }),
      await accept(invite.token, acceptBody('x')),
      await accept(invite.token, acceptBody('newbie')),
      await accept(invite.token, acceptBody('newbie')),
      await useReset(reset.token, 'x'),
      await useReset(reset.token, NEW_PASSWORD),
      await useReset(reset.token, NEW_PASSWORD),
      await send({ method: 'GET', url: `/api/invites/${UNKNOWN_TOKEN}` }),
    ];
    const tokens = [invite.token, reset.token, UNKNOWN_TOKEN];
    const everything = [
      h.logs(),
      JSON.stringify(await auditRows()),
      JSON.stringify((await db.owner.query('select * from invites')).rows),
      JSON.stringify((await db.owner.query('select * from password_resets')).rows),
      ...responses.map((r) => `${r.body}${JSON.stringify(r.headers)}`),
    ].join('\n');
    for (const token of tokens) expect(everything).not.toContain(token);
    expect(h.logs()).not.toContain(NEW_PASSWORD);
    // The logs did record the requests, by route pattern.
    expect(h.logs()).toContain('/api/invites/:token/accept');
  });

  it('limits invite and reset use to 10 per 15 minutes per IP, with Retry-After', async () => {
    const ip = freshIp();
    expect(LIMITS.tokenUse).toEqual({ max: 10, windowMs: 15 * 60_000 });
    for (let i = 0; i < LIMITS.tokenUse.max; i++) {
      const url =
        i % 2 === 0 ? `/api/invites/${UNKNOWN_TOKEN}/accept` : `/api/auth/reset/${UNKNOWN_TOKEN}`;
      const res = await send({
        method: 'POST',
        url,
        payload: { password: 'x' },
        headers: { origin: ORIGIN },
        remoteAddress: ip,
      });
      expect(res.statusCode).toBe(410);
    }
    for (const url of [
      `/api/invites/${UNKNOWN_TOKEN}/accept`,
      `/api/auth/reset/${UNKNOWN_TOKEN}`,
    ]) {
      const res = await send({
        method: 'POST',
        url,
        payload: {},
        headers: { origin: ORIGIN },
        remoteAddress: ip,
      });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBeDefined();
      expect(res.json()).toMatchObject({ error: { code: 'rate_limited' } });
    }
    // Another address is not affected.
    expect((await accept(UNKNOWN_TOKEN, acceptBody())).statusCode).toBe(410);
  });
});

describe('further cases', () => {
  it('keeps invite previews out of the accept budget, with a bucket and limit of their own', async () => {
    const { token } = await createInviteLink(await admin());
    const ip = freshIp();
    expect(LIMITS.tokenPreview).toEqual({ max: 60, windowMs: 15 * 60_000 });
    for (let i = 0; i < LIMITS.tokenPreview.max; i++) {
      const res = await send({ method: 'GET', url: `/api/invites/${token}`, remoteAddress: ip });
      expect(res.statusCode).toBe(200);
    }
    // Sixty previews later the same address can still accept: its own bucket is untouched.
    const accepted = await accept(token, acceptBody('after-previews'), {}, ip);
    expect(accepted.statusCode).toBe(201);
    const over = await send({ method: 'GET', url: `/api/invites/${token}`, remoteAddress: ip });
    expect(over.statusCode).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
  });

  it('answers an over-long or badly percent-encoded token like any dead link', async () => {
    const attempts: ['GET' | 'POST', string][] = [
      ['GET', `/api/invites/${UNKNOWN_TOKEN}`],
      ['POST', `/api/invites/${UNKNOWN_TOKEN}/accept`],
      ['POST', `/api/auth/reset/${UNKNOWN_TOKEN}`],
    ];
    for (const [method, url] of attempts) {
      const seen: string[] = [];
      for (const bad of [
        url,
        url.replace(UNKNOWN_TOKEN, 'A'.repeat(500)),
        url.replace(UNKNOWN_TOKEN, '%FF'),
        url.replace(UNKNOWN_TOKEN, `${UNKNOWN_TOKEN}%`),
      ]) {
        const res = await send({
          method,
          url: bad,
          ...(method === 'POST' ? { payload: { password: NEW_PASSWORD } } : {}),
          headers: { origin: ORIGIN },
        });
        expect([bad.slice(0, 40), res.statusCode]).toEqual([bad.slice(0, 40), 410]);
        expect(res.json()).toMatchObject({ error: { code: 'gone' } });
        seen.push(JSON.stringify(withoutRequestId(res)));
      }
      expect(new Set(seen).size).toBe(1);
    }
    // Elsewhere a bad URL is still a plain bad request.
    const other = await send({ method: 'GET', url: '/api/health/%FF' });
    expect(other.statusCode).not.toBe(410);
  });

  it('reports a taken email against the email field, and leaves the invite usable', async () => {
    const { token } = await createInviteLink(await admin());
    await db.owner.query(`update users set email = 'taken@example.com' where username = 'admin'`);
    const res = await accept(token, acceptBody('someone', { email: 'TAKEN@example.com' }));
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: { code: 'validation_failed', fields: [{ path: 'email' }] },
    });
    expect(await count(`select count(*) n from users where username = 'someone'`)).toBe(0);
    expect(
      (await accept(token, acceptBody('someone', { email: 'free@example.com' }))).statusCode,
    ).toBe(201);
  });

  it('refuses a bad reset body with 422 and leaves the link usable', async () => {
    const target = await addUser('target');
    const { token } = await createResetLink(await admin(), target);
    const bad: unknown[] = [
      {},
      'text',
      { password: 'short' },
      { password: 'x'.repeat(129) },
      { password: 12345678901234 },
      { password: NEW_PASSWORD, confirm: NEW_PASSWORD },
    ];
    for (const body of bad) {
      const res = await send({
        method: 'POST',
        url: `/api/auth/reset/${token}`,
        payload: body as object,
        headers: { origin: ORIGIN },
      });
      expect([body, res.statusCode]).toEqual([body, 422]);
      expect(res.body).not.toContain(NEW_PASSWORD);
    }
    expect((await useReset(token, NEW_PASSWORD)).statusCode).toBe(200);
  });

  it('falls back to the public URL when the Referer is not a URL, and to its text when it is not valid', async () => {
    const who = await admin();
    const odd = await createInviteLink(who, {}, { origin: '', referer: 'not a url' });
    expect(odd.res.json<{ link: string }>().link).toBe(`${PUBLIC_URL}/invite/${odd.token}`);

    await h.app.close();
    h = makeApp('not-a-url//');
    const fallback = await createInviteLink(who, {}, { origin: '' });
    expect(fallback.res.statusCode).toBe(201);
    expect(fallback.res.json<{ link: string }>().link).toBe(`not-a-url/invite/${fallback.token}`);
  });
});

describe('the route table', () => {
  it('marks the new routes: accept and reset are pre-session, preview is public, admin routes need a session', async () => {
    await h.app.ready();
    interface Row {
      method: string;
      url: string;
      config: { csrf?: unknown; auth?: unknown };
    }
    const rows: Row[] = h.routes.flatMap((route) =>
      (Array.isArray(route.method) ? route.method : [route.method]).map((method) => ({
        method: String(method).toUpperCase(),
        url: route.url,
        config: (route.config ?? {}) as Row['config'],
      })),
    );
    const find = (method: string, url: string): Row | undefined =>
      rows.find((r) => r.method === method && r.url === url);

    expect(PRE_SESSION_ENDPOINTS).toContainEqual({
      method: 'POST',
      url: '/api/invites/:token/accept',
    });
    expect(PRE_SESSION_ENDPOINTS).toContainEqual({ method: 'POST', url: '/api/auth/reset/:token' });
    expect(find('POST', '/api/invites/:token/accept')?.config.csrf).toBe('pre-session');
    expect(find('POST', '/api/auth/reset/:token')?.config.csrf).toBe('pre-session');
    expect(find('GET', '/api/invites/:token')?.config.auth).toBe('public');
    for (const [method, url] of [
      ['POST', '/api/admin/invites'],
      ['POST', '/api/admin/invites/:id/revoke'],
      ['POST', '/api/admin/users/:id/reset-link'],
    ] as const) {
      const row = find(method, url);
      expect(row).toBeDefined();
      expect(row?.config.csrf).toBeUndefined();
      expect(row?.config.auth).toBeUndefined();
    }
  });
});
