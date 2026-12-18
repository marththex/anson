import { createHash } from 'node:crypto';
import path from 'node:path';
import { Writable } from 'node:stream';
import { hash, parseOptions, verify } from '@node-rs/argon2';
import type { Algorithm } from '@node-rs/argon2';
import type { FastifyInstance, InjectOptions, RouteOptions } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { DUMMY_PASSWORD_HASH, hashPassword } from '../../src/server/auth/password';
import { createSession, revokeUserSessions } from '../../src/server/auth/sessions';
import { withTx } from '../../src/server/db/tx';
import type { CookieSecure } from '../../src/server/config';
import { PRE_SESSION_CONFIG, PRE_SESSION_ENDPOINTS } from '../../src/server/security/csrf';
import { fakeClock } from '../../src/shared/clock';
import { commandError } from '../../src/shared/errors';
import { err, ok } from '../../src/shared/result';
import type { FakeClock } from '../../src/shared/clock';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

// A module boundary spy: the real Argon2 runs, and the test sees which hash each login verified.
jest.mock('@node-rs/argon2', () => {
  const actual = jest.requireActual<typeof import('@node-rs/argon2')>('@node-rs/argon2');
  return { ...actual, verify: jest.fn(actual.verify) };
});
const verifySpy = verify as unknown as jest.Mock<Promise<boolean>, [string, string]>;

const MIGRATIONS = path.join(process.cwd(), 'migrations');
const PUBLIC_URL = 'https://anson.example.com';
const ANSON_ID = '00000000-0000-4000-8000-00000000a501';
const PASSWORD = 'correct-password-1';
const WRONG = 'Wrong-password-abc';
const T0 = '2026-12-16T10:30:45.123Z';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let db: TestDb;
let passwordHash: string;
let ipCounter = 0;

/** A fresh peer address, so per-IP limits never couple unrelated tests. */
function freshIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

async function addUser(
  username: string,
  options: { email?: string; role?: 'admin' | 'user'; active?: boolean; hash?: string } = {},
): Promise<string> {
  const { rows } = await db.owner.query<{ id: string }>(
    `insert into users (kind, username, email, display_name, password_hash, role, is_active)
     values ('human', $1, $2, $3, $4, $5, $6) returning id::text as id`,
    [
      username,
      options.email ?? null,
      `Display ${username}`,
      options.hash ?? passwordHash,
      options.role ?? 'user',
      options.active ?? true,
    ],
  );
  return rows[0]?.id ?? '';
}

interface Harness {
  app: FastifyInstance;
  clock: FakeClock;
  routes: RouteOptions[];
  logs: () => string;
}

function makeApp(
  options: { cookieSecure?: CookieSecure; logLevel?: 'debug' | 'silent' } = {},
): Harness {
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
    version: '1.2.3',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: options.logLevel ?? 'silent',
    logStream,
    publicUrl: PUBLIC_URL,
    allowedHosts: ['anson.lan'],
    auth: createAuth({ pool: db.app, clock, cookieSecure: options.cookieSecure ?? 'auto' }),
    onRoute: (route) => routes.push(route),
  });
  return { app, clock, routes, logs: () => chunks.join('') };
}

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

function send(app: FastifyInstance, options: InjectOptions): Promise<Res> {
  return app.inject({ ...options, headers: { host: 'localhost:3000', ...options.headers } });
}

function login(
  app: FastifyInstance,
  username: string,
  password: string,
  extra: { ip?: string; headers?: Record<string, string> } = {},
): Promise<Res> {
  return send(app, {
    method: 'POST',
    url: '/api/auth/login',
    payload: { username, password },
    remoteAddress: extra.ip ?? freshIp(),
    headers: { origin: 'http://localhost:3000', ...extra.headers },
  });
}

function setCookies(res: Res): string[] {
  const value = res.headers['set-cookie'];
  return value === undefined ? [] : Array.isArray(value) ? value : [String(value)];
}

/** The live session cookie of a login response: `{name, token, header}`. */
function sessionCookie(res: Res): { name: string; token: string; header: string } {
  const header = setCookies(res).find((c) => !c.includes('Max-Age=0'));
  if (header === undefined) throw new Error('no session cookie in the response');
  const [pair = ''] = header.split(';');
  const eq = pair.indexOf('=');
  return { name: pair.slice(0, eq), token: pair.slice(eq + 1), header };
}

interface LoggedIn {
  cookie: string;
  token: string;
  csrfToken: string;
}

async function signIn(app: FastifyInstance, username: string): Promise<LoggedIn> {
  const res = await login(app, username, PASSWORD);
  expect(res.statusCode).toBe(200);
  const { name, token } = sessionCookie(res);
  return {
    cookie: `${name}=${token}`,
    token,
    csrfToken: res.json<{ csrfToken: string }>().csrfToken,
  };
}

function getSession(app: FastifyInstance, cookie: string): Promise<Res> {
  return send(app, { method: 'GET', url: '/api/auth/session', headers: { cookie } });
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

function withoutRequestId(res: Res): unknown {
  const rest = { ...res.json<{ error: Record<string, unknown> }>().error };
  delete rest.requestId;
  return { status: res.statusCode, error: rest, cookies: setCookies(res) };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

interface SessionRow {
  token_hash: Buffer;
  csrf_token: string;
  created_at: Date;
  expires_at: Date;
  idle_expires_at: Date;
  revoked_at: Date | null;
}

async function sessionRows(userId: string): Promise<SessionRow[]> {
  const { rows } = await db.owner.query<SessionRow>(
    `select token_hash, csrf_token, created_at, expires_at, idle_expires_at, revoked_at
       from sessions where user_id = $1 order by created_at, id`,
    [userId],
  );
  return rows;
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

let h: Harness;
afterEach(async () => {
  await h.app.close();
  verifySpy.mockClear();
});

describe('login', () => {
  it('starts a session for a username or an email, in any letter case', async () => {
    h = makeApp();
    const id = await addUser('bob', { email: 'Bob@Example.com', role: 'admin' });
    for (const typed of ['bob', 'BOB', 'bob@example.com', ' Bob@EXAMPLE.com ']) {
      const res = await login(h.app, typed, PASSWORD);
      expect(res.statusCode).toBe(200);
      const body = res.json<{ user: Record<string, unknown>; csrfToken: string }>();
      expect(body.user).toEqual({
        id,
        username: 'bob',
        email: 'Bob@Example.com',
        displayName: 'Display bob',
        role: 'admin',
      });
      expect(body.csrfToken).toMatch(/^[A-Za-z0-9_-]{32}$/);
    }
    expect(await sessionRows(id)).toHaveLength(4);
  });

  it('needs a same-origin Origin or Referer, not a CSRF token', async () => {
    h = makeApp();
    await addUser('origin-user');
    const none = await send(h.app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'origin-user', password: PASSWORD },
    });
    expect(none.statusCode).toBe(403);
    expect(none.json()).toMatchObject({ error: { code: 'csrf_failed' } });
    const foreign = await login(h.app, 'origin-user', PASSWORD, {
      headers: { origin: 'https://evil.example' },
    });
    expect(foreign.statusCode).toBe(403);
  });

  it('rejects a body that is not a username and a password with field paths only', async () => {
    h = makeApp();
    const res = await send(h.app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'x', password: 12345 },
      headers: { origin: 'http://localhost:3000' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({
      error: { code: 'validation_failed', fields: [{ path: 'password' }] },
    });
  });

  it('rewrites a hash made with outdated parameters', async () => {
    h = makeApp();
    const weak = await hash(PASSWORD, {
      algorithm: 2 as Algorithm,
      memoryCost: 8192,
      timeCost: 1,
      parallelism: 1,
    });
    const id = await addUser('weak-hash', { hash: weak });
    expect((await login(h.app, 'weak-hash', WRONG)).statusCode).toBe(401);
    const unchanged = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [id],
    );
    expect(unchanged.rows[0]?.password_hash).toBe(weak);

    expect((await login(h.app, 'weak-hash', PASSWORD)).statusCode).toBe(200);
    const { rows } = await db.owner.query<{ password_hash: string }>(
      'select password_hash from users where id = $1',
      [id],
    );
    const upgraded = rows[0]?.password_hash ?? '';
    expect(upgraded).not.toBe(weak);
    expect(parseOptions(upgraded)).toMatchObject({
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
    });
    expect((await login(h.app, 'weak-hash', PASSWORD)).statusCode).toBe(200);
  });
});

describe('failed logins', () => {
  it('give the same response for a wrong password and an unknown user', async () => {
    h = makeApp();
    await addUser('same-answer');
    const wrong = await login(h.app, 'same-answer', WRONG);
    const unknown = await login(h.app, 'nobody-by-this-name', WRONG);
    expect(wrong.statusCode).toBe(401);
    expect(withoutRequestId(wrong)).toEqual(withoutRequestId(unknown));
    expect(withoutRequestId(wrong)).toMatchObject({
      status: 401,
      error: { code: 'unauthenticated' },
      cookies: [],
    });
  });

  it('verify against the dummy hash when there is no usable user, and the real hash otherwise', async () => {
    h = makeApp();
    await addUser('real-user');
    await addUser('gone-user', { active: false });

    await login(h.app, 'real-user', WRONG);
    expect(verifySpy).toHaveBeenCalledTimes(1);
    expect(verifySpy.mock.calls[0]?.[0]).toBe(passwordHash);

    for (const typed of ['nobody-at-all', 'anson', 'gone-user']) {
      verifySpy.mockClear();
      const res = await login(h.app, typed, PASSWORD);
      expect(res.statusCode).toBe(401);
      expect(verifySpy).toHaveBeenCalledTimes(1);
      expect(verifySpy.mock.calls[0]?.[0]).toBe(DUMMY_PASSWORD_HASH);
    }
  });

  it('take similar time for a wrong password and an unknown user', async () => {
    h = makeApp();
    await addUser('timing-user');
    const timeOf = async (username: string): Promise<number> => {
      const start = process.hrtime.bigint();
      await login(h.app, username, WRONG);
      return Number(process.hrtime.bigint() - start) / 1e6;
    };
    await timeOf('timing-user'); // warm up the hasher and the pool
    const wrong: number[] = [];
    const unknown: number[] = [];
    for (let i = 0; i < 12; i++) {
      wrong.push(await timeOf('timing-user'));
      unknown.push(await timeOf(`timing-nobody-${i}`));
    }
    const a = median(wrong);
    const b = median(unknown);
    expect(Math.abs(a - b)).toBeLessThan(Math.max(30, Math.max(a, b)));
  });

  it('never let the Anson user in, and the database refuses a session for it', async () => {
    h = makeApp();
    const wrong = await login(h.app, 'nobody-by-this-name', 'whatever-password');
    for (const typed of ['anson', 'ANSON']) {
      const res = await login(h.app, typed, 'whatever-password');
      expect(res.statusCode).toBe(401);
      expect(withoutRequestId(res)).toEqual(withoutRequestId(wrong));
    }
    await expect(
      db.owner.query(
        `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
         values (decode(repeat('ab', 32), 'hex'), 'c', $1, now(), now(), now())`,
        [ANSON_ID],
      ),
    ).rejects.toThrow(/cannot have/);
  });

  it('refuse a deactivated user even with the right password, with the same answer', async () => {
    h = makeApp();
    await addUser('deactivated', { active: false });
    const res = await login(h.app, 'deactivated', PASSWORD);
    const unknown = await login(h.app, 'nobody-by-this-name', PASSWORD);
    expect(res.statusCode).toBe(401);
    expect(withoutRequestId(res)).toEqual(withoutRequestId(unknown));
  });
});

describe('login rate limits', () => {
  it('allows 10 attempts per IP and username per 15 minutes, then 429 with Retry-After', async () => {
    h = makeApp();
    await addUser('limited');
    const ip = freshIp();
    for (let i = 0; i < 10; i++) {
      expect((await login(h.app, 'limited', WRONG, { ip })).statusCode).toBe(401);
    }
    const limited = await login(h.app, 'LIMITED', PASSWORD, { ip });
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    expect(limited.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(setCookies(limited)).toEqual([]);
    // Another address and another name are separate keys.
    expect((await login(h.app, 'limited', PASSWORD)).statusCode).toBe(200);
    expect((await login(h.app, 'someone-else', WRONG, { ip })).statusCode).toBe(401);
  });

  it('locks a known user after 30 failures from any addresses, and audits it with the user id', async () => {
    h = makeApp();
    const id = await addUser('lockable');
    for (let i = 0; i < 30; i++) {
      expect((await login(h.app, 'lockable', WRONG)).statusCode).toBe(401);
    }
    const locked = await login(h.app, 'lockable', PASSWORD); // even the right password
    expect(locked.statusCode).toBe(429);
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(3000);
    expect(setCookies(locked)).toEqual([]);

    const { rows } = await db.owner.query(
      `select actor_id, action, target_type, target_id, details from audit_log
        where action = 'login_locked' and target_id = $1`,
      [id],
    );
    expect(rows).toEqual([
      {
        actor_id: null,
        action: 'login_locked',
        target_type: 'user',
        target_id: id,
        details: { userId: id, failureCount: 30 },
      },
    ]);
  });

  it('locks an unknown name the same way and audits only a count', async () => {
    h = makeApp();
    const typed = 'typed-by-an-attacker';
    for (let i = 0; i < 30; i++) {
      expect((await login(h.app, typed, WRONG)).statusCode).toBe(401);
    }
    expect((await login(h.app, typed, WRONG)).statusCode).toBe(429);
    const { rows } = await db.owner.query(
      `select actor_id, target_id, details from audit_log
        where action = 'login_locked' and details = '{"failureCount": 30}'::jsonb`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ actor_id: null, target_id: null, details: { failureCount: 30 } });
    const dump = await db.owner.query<{ t: string }>('select a::text as t from audit_log a');
    expect(dump.rows.map((r) => r.t).join('\n')).not.toContain(typed);
  });
});

describe('lockout under parallel attempts', () => {
  it('lets at most 30 attempts reach the password check, however they arrive', async () => {
    h = makeApp();
    const id = await addUser('burst-target');
    verifySpy.mockClear();
    const results = await Promise.all(
      Array.from({ length: 60 }, () => login(h.app, 'burst-target', WRONG)),
    );
    const statuses = results.map((r) => r.statusCode);
    expect(statuses.filter((c) => c === 401)).toHaveLength(30);
    expect(statuses.filter((c) => c === 429)).toHaveLength(30);
    expect(verifySpy).toHaveBeenCalledTimes(30);
    const { rows } = await db.owner.query<{ n: number }>(
      `select count(*)::int as n from audit_log
        where action = 'login_locked' and target_id = $1 and details->>'failureCount' = '30'`,
      [id],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('counts a typed username and an email as one account', async () => {
    h = makeApp();
    await addUser('one-account', { email: 'one@account.example' });
    for (let i = 0; i < 15; i++) await login(h.app, 'one-account', WRONG);
    for (let i = 0; i < 15; i++) await login(h.app, 'ONE@account.example', WRONG);
    expect((await login(h.app, 'one-account', PASSWORD)).statusCode).toBe(429);
    expect((await login(h.app, 'one@account.example', PASSWORD)).statusCode).toBe(429);
  });

  it('a successful login clears the count', async () => {
    h = makeApp();
    await addUser('clears');
    for (let i = 0; i < 29; i++) await login(h.app, 'clears', WRONG);
    expect((await login(h.app, 'clears', PASSWORD)).statusCode).toBe(200);
    for (let i = 0; i < 29; i++) expect((await login(h.app, 'clears', WRONG)).statusCode).toBe(401);
  });
});

describe('invalid login input', () => {
  const post = (payload: unknown) =>
    send(h.app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: payload as object,
      remoteAddress: freshIp(),
      headers: { origin: 'http://localhost:3000' },
    });

  it('answers 422 validation_failed, never 500, for NUL and control characters', async () => {
    h = makeApp();
    const nul = String.fromCharCode(0);
    const bell = String.fromCharCode(7);
    for (const payload of [
      { username: `a${nul}b`, password: PASSWORD },
      { username: nul, password: PASSWORD },
      { username: `a${bell}b`, password: PASSWORD },
      { username: 'alice', password: `pass${nul}word` },
      { username: 'x'.repeat(321), password: PASSWORD },
      { username: 'alice', password: 'p'.repeat(1025) },
      { username: '   ', password: PASSWORD },
      { username: ['alice'], password: PASSWORD },
      {},
    ]) {
      const res = await post(payload);
      expect(res.statusCode).toBe(422);
      expect(res.json()).toMatchObject({ error: { code: 'validation_failed' } });
      expect(res.body).not.toContain(PASSWORD);
    }
  });

  it('still treats a lone surrogate or an emoji as an ordinary failed login', async () => {
    h = makeApp();
    const lone = String.fromCharCode(0xd800);
    expect((await post({ username: `a${lone}b`, password: WRONG })).statusCode).toBe(401);
    expect((await post({ username: '\u{1F600}', password: WRONG })).statusCode).toBe(401);
  });

  it('answers malformed JSON with 400', async () => {
    h = makeApp();
    const res = await send(h.app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: '{"username": ',
      headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('global rate limit', () => {
  it('counts unauthenticated 401 responses (and runs before the session lookup)', async () => {
    h = makeApp();
    const ip = freshIp();
    const cookie = `anson_sid=${'A'.repeat(43)}`;
    const get = () =>
      send(h.app, {
        method: 'GET',
        url: '/api/auth/session',
        headers: { cookie },
        remoteAddress: ip,
      });
    for (let i = 0; i < 300; i++) expect((await get()).statusCode).toBe(401);
    const limited = await get();
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThanOrEqual(1);
    // Another address is unaffected.
    expect((await getSession(h.app, cookie)).statusCode).toBe(401);
  });
});

describe('signing in again', () => {
  it('issues a new token, ignores a planted one, and revokes the presented session', async () => {
    h = makeApp();
    const id = await addUser('fixation');
    const first = await signIn(h.app, 'fixation');
    const planted = 'B'.repeat(43);

    const res = await login(h.app, 'fixation', PASSWORD, { headers: { cookie: first.cookie } });
    expect(res.statusCode).toBe(200);
    const next = sessionCookie(res);
    expect(next.token).not.toBe(first.token);
    expect(next.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await getSession(h.app, first.cookie)).statusCode).toBe(401);
    expect((await getSession(h.app, `${next.name}=${next.token}`)).statusCode).toBe(200);
    expect((await sessionRows(id)).filter((r) => r.revoked_at === null)).toHaveLength(1);

    // A cookie the attacker planted is not adopted as the session.
    const second = await login(h.app, 'fixation', PASSWORD, {
      headers: { cookie: `anson_sid=${planted}` },
    });
    expect(second.statusCode).toBe(200);
    expect(sessionCookie(second).token).not.toBe(planted);
    expect((await getSession(h.app, `anson_sid=${planted}`)).statusCode).toBe(401);
  });
});

describe('revokeUserSessions', () => {
  it('revokes all of a users sessions, or all but one, inside the callers transaction', async () => {
    const clock = fakeClock(T0);
    const id = await addUser('revoke-many');
    const other = await addUser('revoke-other');
    const made = await withTx(db.app, async (tx) => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i++) ids.push((await createSession(tx, id, clock)).id);
      await createSession(tx, other, clock);
      return ok(ids);
    });
    if (!made.ok) throw new Error('setup failed');
    const live = async (user: string): Promise<number> =>
      (await sessionRows(user)).filter((r) => r.revoked_at === null).length;

    const kept = await withTx(db.app, async (tx) =>
      ok(await revokeUserSessions(tx, id, clock, made.value[0])),
    );
    expect(kept).toEqual({ ok: true, value: 2 });
    expect(await live(id)).toBe(1);

    const rolledBack = await withTx(db.app, async (tx) => {
      await revokeUserSessions(tx, id, clock);
      return err(commandError('internal', 'undo'));
    });
    expect(rolledBack.ok).toBe(false);
    expect(await live(id)).toBe(1);

    const all = await withTx(db.app, async (tx) => ok(await revokeUserSessions(tx, id, clock)));
    expect(all).toEqual({ ok: true, value: 1 });
    expect(await live(id)).toBe(0);
    expect(await live(other)).toBe(1);
  });
});

describe('cookies', () => {
  const attributes = (header: string): string[] => header.split(';').map((p) => p.trim());

  it('sets HttpOnly, SameSite=Lax, Path=/ and no Secure on plain HTTP loopback', async () => {
    h = makeApp();
    await addUser('cookie-loopback');
    const res = await login(h.app, 'cookie-loopback', PASSWORD);
    const cookie = sessionCookie(res);
    expect(cookie.name).toBe('anson_sid');
    expect(cookie.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const parts = attributes(cookie.header);
    expect(parts).toEqual(expect.arrayContaining(['Path=/', 'HttpOnly', 'SameSite=Lax']));
    expect(parts).not.toContain('Secure');
    expect(parts.some((p) => p.toLowerCase().startsWith('domain'))).toBe(false);
    const maxAge = Number(parts.find((p) => p.startsWith('Max-Age='))?.slice(8));
    expect(maxAge).toBeGreaterThan(29 * 86_400);
    expect(maxAge).toBeLessThanOrEqual(30 * 86_400);
    // The other name is expired so a stale cookie cannot shadow this one.
    const stale = setCookies(res).find((c) => c.startsWith('__Host-anson_sid='));
    expect(stale).toContain('Max-Age=0');
  });

  it('uses the __Host- name with Secure on a LAN name over HTTP (auto) and when forced', async () => {
    for (const mode of ['auto', 'always'] as const) {
      h = makeApp({ cookieSecure: mode });
      const username = `cookie-secure-${mode}`;
      await addUser(username);
      const res = await login(h.app, username, PASSWORD, {
        headers: { host: 'anson.lan', origin: 'http://anson.lan' },
      });
      expect(res.statusCode).toBe(200);
      const cookie = sessionCookie(res);
      expect(cookie.name).toBe('__Host-anson_sid');
      const parts = attributes(cookie.header);
      expect(parts).toEqual(
        expect.arrayContaining(['Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']),
      );
      expect(parts.some((p) => p.toLowerCase().startsWith('domain'))).toBe(false);
      const ok = await send(h.app, {
        method: 'GET',
        url: '/api/auth/session',
        headers: { host: 'anson.lan', cookie: `${cookie.name}=${cookie.token}` },
      });
      expect(ok.statusCode).toBe(200);
      await h.app.close();
    }
    h = makeApp();
  });

  it('is never Secure with ANSON_COOKIE_SECURE=never', async () => {
    h = makeApp({ cookieSecure: 'never' });
    await addUser('cookie-never');
    const res = await login(h.app, 'cookie-never', PASSWORD, {
      headers: { host: 'anson.lan', origin: 'http://anson.lan' },
    });
    expect(sessionCookie(res).name).toBe('anson_sid');
    expect(attributes(sessionCookie(res).header)).not.toContain('Secure');
  });
});

describe('sessions in the database', () => {
  it('store only the SHA-256 of the token, and no IP address or user agent', async () => {
    h = makeApp();
    const id = await addUser('stored-hashed');
    const ip = '10.77.66.55';
    const res = await login(h.app, 'stored-hashed', PASSWORD, {
      ip,
      headers: { 'user-agent': 'UA-MARKER-9000/1.0' },
    });
    const { token } = sessionCookie(res);
    const [row] = await sessionRows(id);
    expect(row?.token_hash.equals(sha256(token))).toBe(true);
    expect(row?.csrf_token).toBe(res.json<{ csrfToken: string }>().csrfToken);

    const columns = await db.owner.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_schema = 'public' and table_name = 'sessions' order by column_name`,
    );
    expect(columns.rows.map((c) => c.column_name)).toEqual([
      'created_at',
      'csrf_token',
      'expires_at',
      'id',
      'idle_expires_at',
      'revoked_at',
      'token_hash',
      'user_id',
    ]);
    const dump = await db.owner.query<{ t: string }>(
      `select s::text as t from sessions s union all select u::text from users u`,
    );
    const all = dump.rows.map((r) => r.t).join('\n');
    for (const secret of [token, ip, 'UA-MARKER', PASSWORD]) expect(all).not.toContain(secret);
  });

  it('cut every timestamp to the hour', async () => {
    h = makeApp();
    const id = await addUser('hour-cut');
    const { cookie } = await signIn(h.app, 'hour-cut');
    h.clock.advance(5 * HOUR + 1234);
    expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    expect((await getSession(h.app, cookie)).statusCode).toBe(200); // same hour: no second write
    const [row] = await sessionRows(id);
    for (const when of [row?.created_at, row?.expires_at, row?.idle_expires_at]) {
      expect(when?.getTime() ?? 1).toBe(Math.floor((when?.getTime() ?? 1) / HOUR) * HOUR);
    }
    const seen = await db.owner.query<{ last_seen_at: Date }>(
      'select last_seen_at from users where id = $1',
      [id],
    );
    const lastSeen = seen.rows[0]?.last_seen_at.getTime() ?? 1;
    expect(lastSeen % HOUR).toBe(0);
    expect(lastSeen).toBe(Date.parse('2026-12-16T15:00:00Z'));
  });

  it('slide the idle expiry at most once an hour, up to 30 days in all', async () => {
    h = makeApp();
    const id = await addUser('sliding');
    const { cookie } = await signIn(h.app, 'sliding');
    const idle = async (): Promise<number> =>
      (await sessionRows(id))[0]?.idle_expires_at.getTime() ?? 0;
    const first = await idle();
    expect(first).toBe(Date.parse('2026-12-30T10:00:00Z'));

    h.clock.advance(20 * 60_000); // 10:50, same hour
    expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    expect(await idle()).toBe(first);

    h.clock.advance(HOUR); // 11:50
    expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    expect(await idle()).toBe(Date.parse('2026-12-30T11:00:00Z'));

    for (let i = 0; i < 3; i++) {
      h.clock.advance(9 * DAY);
      expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    }
    const [row] = await sessionRows(id);
    expect(row?.idle_expires_at.getTime()).toBe(row?.expires_at.getTime());

    h.clock.advance(4 * DAY); // day 31: past the absolute limit although it was in use
    const gone = await getSession(h.app, cookie);
    expect(gone.statusCode).toBe(401);
  });

  it('end after 14 idle days', async () => {
    h = makeApp();
    await addUser('idle-user');
    const { cookie } = await signIn(h.app, 'idle-user');
    h.clock.advance(14 * DAY - HOUR);
    expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    h.clock.advance(14 * DAY + 2 * HOUR);
    expect((await getSession(h.app, cookie)).statusCode).toBe(401);
  });

  it('reject an unknown, malformed or revoked token', async () => {
    h = makeApp();
    const id = await addUser('revoked-by-admin');
    const { cookie } = await signIn(h.app, 'revoked-by-admin');
    expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    for (const bad of ['anson_sid=' + 'A'.repeat(43), 'anson_sid=short', 'anson_sid=', 'x=y']) {
      expect((await getSession(h.app, bad)).statusCode).toBe(401);
    }
    await db.owner.query('update sessions set revoked_at = now() where user_id = $1', [id]);
    expect((await getSession(h.app, cookie)).statusCode).toBe(401);
  });

  it('stop on the next request when the user is deactivated', async () => {
    h = makeApp();
    const id = await addUser('soon-deactivated');
    const { cookie } = await signIn(h.app, 'soon-deactivated');
    expect((await getSession(h.app, cookie)).statusCode).toBe(200);
    await db.owner.query('update users set is_active = false where id = $1', [id]);
    expect((await getSession(h.app, cookie)).statusCode).toBe(401);
  });
});

describe('GET /api/auth/session', () => {
  it('returns the user, no boards yet, and the session CSRF token', async () => {
    h = makeApp();
    const id = await addUser('session-info');
    const { cookie, csrfToken } = await signIn(h.app, 'session-info');
    const res = await getSession(h.app, cookie);
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({
      user: {
        id,
        username: 'session-info',
        email: null,
        displayName: 'Display session-info',
        role: 'user',
      },
      boards: [],
      csrfToken,
    });
  });

  it('is 401 without a session', async () => {
    h = makeApp();
    const res = await send(h.app, { method: 'GET', url: '/api/auth/session' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ error: { code: 'unauthenticated' } });
  });
});

describe('logout and CSRF', () => {
  it('revokes the session row and clears the cookie; the same cookie is then refused', async () => {
    h = makeApp();
    const id = await addUser('logger-out');
    const { cookie, csrfToken } = await signIn(h.app, 'logger-out');
    const res = await send(h.app, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    expect(res.statusCode).toBe(200);
    expect(setCookies(res)).toHaveLength(2);
    for (const c of setCookies(res)) {
      expect(c).toContain('Max-Age=0');
      expect(c).toContain('HttpOnly');
    }
    const [row] = await sessionRows(id);
    expect(row?.revoked_at).not.toBeNull();
    expect((row?.revoked_at?.getTime() ?? 1) % HOUR).toBe(0);
    expect((await getSession(h.app, cookie)).statusCode).toBe(401);
    const again = await send(h.app, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    expect(again.statusCode).toBe(401);
  });

  it('refuses a logout without the token or with another session token, and keeps the session', async () => {
    h = makeApp();
    await addUser('csrf-one');
    await addUser('csrf-two');
    const one = await signIn(h.app, 'csrf-one');
    const two = await signIn(h.app, 'csrf-two');
    const sameUserSecond = await signIn(h.app, 'csrf-one');
    expect(new Set([one.csrfToken, two.csrfToken, sameUserSecond.csrfToken]).size).toBe(3);

    for (const headers of [
      { cookie: one.cookie },
      { cookie: one.cookie, 'x-csrf-token': 'wrong' },
      { cookie: one.cookie, 'x-csrf-token': two.csrfToken },
      { cookie: one.cookie, 'x-csrf-token': sameUserSecond.csrfToken },
    ]) {
      const res = await send(h.app, { method: 'POST', url: '/api/auth/logout', headers });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: 'csrf_failed' } });
    }
    expect((await getSession(h.app, one.cookie)).statusCode).toBe(200);
    const ok = await send(h.app, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: one.cookie, 'x-csrf-token': one.csrfToken },
    });
    expect(ok.statusCode).toBe(200);
    expect((await getSession(h.app, two.cookie)).statusCode).toBe(200);
  });
});

describe('secrets in logs and responses', () => {
  it('never show a password, token, CSRF token or hash', async () => {
    h = makeApp({ logLevel: 'debug' });
    await addUser('log-check');
    const bodies: string[] = [];
    const bad = await login(h.app, 'log-check', WRONG);
    bodies.push(bad.body);
    const good = await login(h.app, 'log-check', PASSWORD);
    bodies.push(good.body);
    const { name, token } = sessionCookie(good);
    const cookie = `${name}=${token}`;
    const csrfToken = good.json<{ csrfToken: string }>().csrfToken;
    bodies.push((await getSession(h.app, cookie)).body);
    const out = await send(h.app, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie, 'x-csrf-token': csrfToken },
    });
    bodies.push(out.body);
    await send(h.app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: '{"username": "log-check", "password": "' + WRONG + '"',
      headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
    }); // malformed JSON: the error path must not echo the body either

    const logs = h.logs();
    expect(logs.length).toBeGreaterThan(0);
    for (const secret of [PASSWORD, WRONG, token, csrfToken, passwordHash, '$argon2']) {
      expect(logs).not.toContain(secret);
    }
    for (const body of bodies) {
      for (const secret of [PASSWORD, WRONG, token, passwordHash, '$argon2', 'password_hash']) {
        expect(body).not.toContain(secret);
      }
    }
    expect(good.body).not.toContain(token);
  });
});

describe('the real route table', () => {
  it('has every unsafe route CSRF-checked or one of the four pre-session endpoints', async () => {
    h = makeApp();
    await addUser('route-walker');
    const { cookie } = await signIn(h.app, 'route-walker');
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
    const unsafe = rows.filter((r) => !['GET', 'HEAD', 'OPTIONS'].includes(r.method));
    expect(unsafe.map((r) => `${r.method} ${r.url}`)).toEqual(
      expect.arrayContaining([
        'POST /api/auth/login',
        'POST /api/auth/logout',
        'POST /api/setup/admin',
        'PUT /api/setup/wizard',
        'POST /api/invites/:token/accept',
        'POST /api/auth/reset/:token',
        'POST /api/admin/invites',
        'POST /api/admin/invites/:id/revoke',
        'POST /api/admin/users/:id/reset-link',
        'PATCH /api/admin/users/:id',
        'POST /api/auth/password',
        'PATCH /api/auth/account',
        'POST /api/auth/sessions/:id/revoke',
      ]),
    );

    const concrete = (url: string): string => url.replace(/:[A-Za-z]+/g, 'x');
    const preSession = unsafe.filter((r) => r.config.csrf === PRE_SESSION_CONFIG.csrf);
    for (const route of preSession) {
      expect(PRE_SESSION_ENDPOINTS).toContainEqual({ method: route.method, url: route.url });
    }
    expect(preSession.map((r) => r.url)).toEqual(
      expect.arrayContaining([
        '/api/auth/login',
        '/api/setup/admin',
        '/api/invites/:token/accept',
        '/api/auth/reset/:token',
      ]),
    );

    for (const route of unsafe) {
      const label = `${route.method} ${route.url}`;
      const url = concrete(route.url);
      if (route.config.csrf === PRE_SESSION_CONFIG.csrf) {
        // No token, but a same-origin Origin is demanded even from a signed-in browser.
        const res = await send(h.app, {
          method: route.method,
          url,
          headers: { cookie },
        });
        expect([label, res.statusCode]).toEqual([label, 403]);
        continue;
      }
      expect([label, route.config.auth]).toEqual([label, undefined]);
      for (const headers of [{ cookie }, { cookie, 'x-csrf-token': 'not-the-token' }]) {
        const res = await send(h.app, { method: route.method, url, headers });
        expect([label, res.statusCode]).toEqual([label, 403]);
        expect(res.json()).toMatchObject({ error: { code: 'csrf_failed' } });
      }
      const anonymous = await send(h.app, { method: route.method, url });
      expect([label, anonymous.statusCode]).toEqual([label, 401]);
    }

    // Every /api route that is not public refuses a request without a session.
    for (const route of rows.filter(
      (r) => r.method === 'GET' && r.url.startsWith('/api/') && r.config.auth !== 'public',
    )) {
      const res = await send(h.app, { method: 'GET', url: concrete(route.url) });
      expect([route.url, res.statusCode]).toEqual([route.url, 401]);
    }
    expect(rows.find((r) => r.url === '/api/health')?.config.auth).toBe('public');
  });
});
