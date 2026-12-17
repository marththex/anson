import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { verify } from '@node-rs/argon2';
import type { FastifyInstance, InjectOptions, RouteOptions } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import { createAuth } from '../../src/server/auth/hook';
import { hashPassword } from '../../src/server/auth/password';
import { createSetupCode } from '../../src/server/auth/setup-code';
import type { SetupCode } from '../../src/server/auth/setup-code';
import { PRE_SESSION_CONFIG } from '../../src/server/security/csrf';
import { fakeClock } from '../../src/shared/clock';
import { appUser, createTestDb, urlForDatabase } from '../support/db';
import type { TestDb } from '../support/db';

const MIGRATIONS = path.join(process.cwd(), 'migrations');
const CODE = 'K7QM-3X9D';
const PASSWORD = 'a-long-enough-password';
const T0 = '2026-12-16T10:30:45.123Z';

let db: TestDb;
let ipCounter = 0;

function freshIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

interface Harness {
  app: FastifyInstance;
  code: SetupCode;
  routes: RouteOptions[];
  logs: () => string;
}

function makeApp(options: { code?: SetupCode; logLevel?: 'debug' | 'silent' } = {}): Harness {
  const code = options.code ?? createSetupCode(CODE);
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
    logLevel: options.logLevel ?? 'silent',
    logStream,
    auth: createAuth({ pool: db.app, clock: fakeClock(T0) }),
    setupCode: code,
    onRoute: (route) => routes.push(route),
  });
  return { app, code, routes, logs: () => chunks.join('') };
}

type Res = Awaited<ReturnType<FastifyInstance['inject']>>;

function send(app: FastifyInstance, options: InjectOptions): Promise<Res> {
  return app.inject({
    remoteAddress: freshIp(),
    ...options,
    headers: { host: 'localhost:3000', ...options.headers },
  });
}

interface SetupBody {
  code?: unknown;
  displayName?: unknown;
  username?: unknown;
  email?: unknown;
  password?: unknown;
}

function validBody(overrides: SetupBody = {}): SetupBody {
  return {
    code: CODE,
    displayName: 'Ada Admin',
    username: 'ada',
    password: PASSWORD,
    ...overrides,
  };
}

function setup(
  app: FastifyInstance,
  body: unknown,
  extra: { ip?: string; headers?: Record<string, string> } = {},
): Promise<Res> {
  return send(app, {
    method: 'POST',
    url: '/api/setup/admin',
    payload: JSON.stringify(body),
    remoteAddress: extra.ip ?? freshIp(),
    headers: {
      origin: 'http://localhost:3000',
      'content-type': 'application/json',
      ...extra.headers,
    },
  });
}

async function count(sql: string): Promise<number> {
  const { rows } = await db.owner.query<{ n: string }>(sql);
  return Number(rows[0]?.n ?? 0);
}
const humans = (): Promise<number> => count(`select count(*) n from users where kind = 'human'`);

function cookieOf(res: Res): string {
  const raw = res.headers['set-cookie'];
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)];
  const header = list.find((c) => !c.includes('Max-Age=0'));
  if (header === undefined) throw new Error('no session cookie');
  return header.split(';')[0] ?? '';
}

function withoutRequestId(res: Res): unknown {
  const rest = { ...res.json<{ error: Record<string, unknown> }>().error };
  delete rest['requestId'];
  return { status: res.statusCode, error: rest };
}

let h: Harness;

beforeAll(async () => {
  db = await createTestDb();
});

afterAll(async () => {
  await db.drop();
});

beforeEach(async () => {
  // Back to a fresh instance: only the Anson user. audit_log is append-only (no DELETE), so it is
  // truncated; the runtime role could not do any of this.
  await db.owner.query(
    `truncate sessions, instance_settings, audit_log; delete from users where kind = 'human'`,
  );
  h = makeApp();
});

afterEach(async () => {
  await h.app.close();
});

describe('GET /api/setup/status', () => {
  it('says setup is needed while only the Anson user exists, without a session, and never shows the code', async () => {
    const res = await send(h.app, { method: 'GET', url: '/api/setup/status' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ needsSetup: true });
    expect(res.body).not.toContain(CODE);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('says setup is not needed once a human user exists', async () => {
    expect((await setup(h.app, validBody())).statusCode).toBe(201);
    const res = await send(h.app, { method: 'GET', url: '/api/setup/status' });
    expect(res.json()).toEqual({ needsSetup: false });
  });
});

describe('POST /api/setup/admin: the code', () => {
  it('answers a wrong, near, malformed or missing code with the same 403 and creates nothing', async () => {
    const bodies: unknown[] = [
      validBody({ code: 'K7QM-3X9E' }),
      validBody({ code: 'K7QM-3X9' }),
      validBody({ code: 'XXXX-XXXX' }),
      validBody({ code: '' }),
      validBody({ code: 12345678 }),
      validBody({ code: ['K7QM-3X9D'] }),
      validBody({ code: null }),
      { ...validBody(), code: undefined },
      'not an object',
      null,
    ];
    const seen: unknown[] = [];
    for (const body of bodies) {
      const res = await setup(h.app, body);
      expect([body, res.statusCode]).toEqual([body, 403]);
      expect(res.json()).toMatchObject({ error: { code: 'forbidden' } });
      expect(res.headers['set-cookie']).toBeUndefined();
      seen.push(withoutRequestId(res));
    }
    // Nothing in the answer tells a near miss from a wild guess.
    expect(new Set(seen.map((s) => JSON.stringify(s))).size).toBe(1);
    expect(await humans()).toBe(0);
    expect(await count('select count(*) n from sessions')).toBe(0);
    expect(await count('select count(*) n from audit_log')).toBe(0);
  });

  it('refuses every code when the process has none (an instance that already has people)', async () => {
    await h.app.close();
    h = makeApp({ code: createSetupCode(null) });
    const res = await setup(h.app, validBody());
    expect(res.statusCode).toBe(403);
    expect(await humans()).toBe(0);
  });

  it('accepts the code typed in lower case or without the hyphen', async () => {
    const res = await setup(h.app, validBody({ code: 'k7qm3x9d' }));
    expect(res.statusCode).toBe(201);
  });

  it('is single use: after success the same request is 404, and so is any other code', async () => {
    expect((await setup(h.app, validBody())).statusCode).toBe(201);
    expect(h.code.active).toBe(false);
    for (const code of [CODE, 'WRONG-CODE', undefined]) {
      const res = await setup(h.app, validBody({ code, username: 'second' }));
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: 'not_found' } });
    }
    expect(await humans()).toBe(1);
  });

  it('is 404 for any code when a human user already exists at start (no code made)', async () => {
    await db.owner.query(
      `insert into users (kind, username, display_name, role) values ('human', 'old', 'Old', 'admin')`,
    );
    await h.app.close();
    h = makeApp({ code: createSetupCode(null) });
    for (const code of [CODE, '', undefined]) {
      expect((await setup(h.app, validBody({ code }))).statusCode).toBe(404);
    }
    expect(await humans()).toBe(1);
  });

  it('stops an old code after a restart: a new process holds a new code', async () => {
    const first = createSetupCode('AAAA-1111');
    const second = createSetupCode('BBBB-2222');
    await h.app.close();
    h = makeApp({ code: second });
    expect(first.matches('AAAA-1111')).toBe(true);
    const old = await setup(h.app, validBody({ code: 'AAAA-1111' }));
    expect(old.statusCode).toBe(403);
    expect(await humans()).toBe(0);
    expect((await setup(h.app, validBody({ code: 'BBBB-2222' }))).statusCode).toBe(201);
  });

  it('needs a same-origin Origin or Referer, and no session or CSRF token', async () => {
    const none = await send(h.app, {
      method: 'POST',
      url: '/api/setup/admin',
      payload: validBody(),
    });
    expect(none.statusCode).toBe(403);
    expect(none.json()).toMatchObject({ error: { code: 'csrf_failed' } });
    const foreign = await setup(h.app, validBody(), {
      headers: { origin: 'https://evil.example' },
    });
    expect(foreign.statusCode).toBe(403);
    expect(await humans()).toBe(0);
    expect((await setup(h.app, validBody())).statusCode).toBe(201);
  });
});

describe('POST /api/setup/admin: creating the admin', () => {
  it('creates the admin, hashes the password, starts a session, writes the audit row and the wizard state', async () => {
    const res = await setup(h.app, validBody({ username: 'Ada.L-1', email: ' Ada@Example.com ' }));
    expect(res.statusCode).toBe(201);
    const json = res.json<{
      user: Record<string, unknown>;
      csrfToken: string;
      wizard: unknown;
    }>();
    expect(json.user).toEqual({
      id: expect.any(String) as string,
      username: 'ada.l-1',
      email: 'Ada@Example.com',
      displayName: 'Ada Admin',
      role: 'admin',
    });
    expect(json.wizard).toEqual({ step: 'model', done: ['admin'], skipped: [] });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).not.toContain(PASSWORD);
    expect(res.body).not.toContain('argon2');

    const setCookie = String(res.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    const id = json.user['id'] as string;
    const { rows } = await db.owner.query<{
      kind: string;
      role: string;
      password_hash: string;
      is_active: boolean;
    }>('select kind, role, password_hash, is_active from users where id = $1', [id]);
    expect(rows[0]).toMatchObject({ kind: 'human', role: 'admin', is_active: true });
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verify(rows[0]?.password_hash ?? '', PASSWORD)).toBe(true);
    expect(rows[0]?.password_hash).not.toContain(PASSWORD);

    const audit = await db.owner.query<{ actor_id: string; target_id: string; details: unknown }>(
      `select actor_id::text, target_id, details from audit_log where action = 'setup.admin_created'`,
    );
    expect(audit.rows).toEqual([{ actor_id: id, target_id: id, details: { userId: id } }]);

    const wizard = await db.owner.query<{ value: unknown; updated_by: string }>(
      `select value, updated_by::text from instance_settings where key = 'setup_wizard'`,
    );
    expect(wizard.rows[0]?.value).toEqual({ step: 'model', done: ['admin'], skipped: [] });
    expect(wizard.rows[0]?.updated_by).toBe(id);

    // The cookie works: it is a live admin session.
    const session = await send(h.app, {
      method: 'GET',
      url: '/api/auth/session',
      headers: { cookie: cookieOf(res) },
    });
    expect(session.statusCode).toBe(200);
    expect(session.json<{ user: { role: string }; csrfToken: string }>()).toMatchObject({
      user: { role: 'admin' },
      csrfToken: json.csrfToken,
    });
  });

  it('allows a missing or empty email and stores NULL', async () => {
    expect((await setup(h.app, validBody({ email: '' }))).statusCode).toBe(201);
    const { rows } = await db.owner.query<{ email: string | null }>(
      `select email from users where kind = 'human'`,
    );
    expect(rows).toEqual([{ email: null }]);
  });

  it('rejects invalid fields with 422, never echoes them, and leaves the code usable', async () => {
    const cases: [string, SetupBody][] = [
      ['username', { username: 'ab' }],
      ['username', { username: 'a'.repeat(33) }],
      ['username', { username: 'has space' }],
      ['username', { username: 'ünïcode' }],
      ['username', { username: 'slash/name' }],
      ['username', { username: 'anson' }],
      ['username', { username: undefined }],
      ['displayName', { displayName: '' }],
      ['displayName', { displayName: '   ' }],
      ['displayName', { displayName: 'x'.repeat(201) }],
      ['displayName', { displayName: 'bad\u0000name' }],
      ['email', { email: 'not-an-email' }],
      ['email', { email: 'x@'.repeat(200) }],
      ['password', { password: 'short-9ch' }],
      ['password', { password: 'p'.repeat(129) }],
      ['password', { password: undefined }],
      ['password', { password: 12345678901234 }],
    ];
    for (const [field, overrides] of cases) {
      const res = await setup(h.app, validBody(overrides));
      const label = JSON.stringify([field, overrides]).slice(0, 80);
      expect([label, res.statusCode]).toEqual([label, 422]);
      const fields = res.json<{ error: { code: string; fields: { path: string }[] } }>().error;
      expect(fields.code).toBe('validation_failed');
      expect(fields.fields.map((f) => f.path)).toContain(field);
      expect(res.body).not.toContain(PASSWORD);
      expect(res.headers['set-cookie']).toBeUndefined();
    }
    expect(await humans()).toBe(0);
    // Failed validation did not spend the code.
    expect(h.code.active).toBe(true);
    expect((await setup(h.app, validBody())).statusCode).toBe(201);
  });

  it('accepts the length limits: username 3 and 32, password 10 and 128 characters', async () => {
    const res = await setup(
      h.app,
      validBody({ username: 'a'.repeat(32), password: 'p'.repeat(128) }),
    );
    expect(res.statusCode).toBe(201);
    await h.app.close();
    await db.owner.query(`truncate sessions, instance_settings, audit_log`);
    await db.owner.query(`delete from users where kind = 'human'`);
    h = makeApp();
    expect(
      (await setup(h.app, validBody({ username: 'abc', password: 'p'.repeat(10) }))).statusCode,
    ).toBe(201);
  });

  it('checks the code before the other fields, so a bad body with a wrong code is still 403', async () => {
    const res = await setup(h.app, validBody({ code: 'WRONG-000', username: '!' }));
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /api/setup/admin: two simultaneous requests', () => {
  it('creates exactly one admin; the loser gets 404 and nothing of its own is stored', async () => {
    const results = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        setup(h.app, validBody({ username: `racer${n}`, displayName: `Racer ${n}` })),
      ),
    );
    const statuses = results.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([201, 404, 404, 404]);
    expect(await humans()).toBe(1);
    expect(
      await count(`select count(*) n from users where kind = 'human' and role = 'admin'`),
    ).toBe(1);
    expect(
      await count(`select count(*) n from audit_log where action = 'setup.admin_created'`),
    ).toBe(1);
    expect(await count('select count(*) n from sessions')).toBe(1);
    const winner = results.find((r) => r.statusCode === 201);
    const loser = results.find((r) => r.statusCode === 404);
    expect(loser?.headers['set-cookie']).toBeUndefined();
    const { rows } = await db.owner.query<{ username: string }>(
      `select username from users where kind = 'human'`,
    );
    expect(rows[0]?.username).toBe(
      winner?.json<{ user: { username: string } }>().user.username ?? 'missing',
    );
  });

  it('also holds when the usernames are the same', async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => setup(h.app, validBody({ username: 'samename' }))),
    );
    expect(results.map((r) => r.statusCode).sort()).toEqual([201, 404, 404]);
    expect(await humans()).toBe(1);
  });
});

describe('POST /api/setup/admin: rate limit', () => {
  it('answers the 6th attempt from one IP with 429 and Retry-After, even with the right code', async () => {
    const ip = freshIp();
    for (let i = 0; i < 5; i++) {
      const res = await setup(h.app, validBody({ code: `WRONG-00${i}` }), { ip });
      expect(res.statusCode).toBe(403);
    }
    const blocked = await setup(h.app, validBody(), { ip });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.json()).toMatchObject({ error: { code: 'rate_limited' } });
    expect(await humans()).toBe(0);
    // Another address is not affected, and the code is still good.
    expect((await setup(h.app, validBody())).statusCode).toBe(201);
  });

  it('keeps counting after an admin exists (the 404 is limited too)', async () => {
    expect((await setup(h.app, validBody())).statusCode).toBe(201);
    const ip = freshIp();
    for (let i = 0; i < 5; i++) {
      expect((await setup(h.app, validBody(), { ip })).statusCode).toBe(404);
    }
    expect((await setup(h.app, validBody(), { ip })).statusCode).toBe(429);
  });
});

describe('secrets in logs', () => {
  it('never logs the code, the password, the hash or the session token', async () => {
    await h.app.close();
    h = makeApp({ logLevel: 'debug' });
    const wrong = await setup(
      h.app,
      validBody({ code: 'WRNG-0000', password: 'Wrong-pass-123456' }),
    );
    expect(wrong.statusCode).toBe(403);
    const bad = await setup(h.app, validBody({ password: 'tiny' }));
    expect(bad.statusCode).toBe(422);
    const good = await setup(h.app, validBody());
    expect(good.statusCode).toBe(201);
    const token = cookieOf(good).split('=')[1] ?? '';
    const logs = h.logs();
    expect(logs).not.toBe('');
    for (const secret of [
      CODE,
      'WRNG-0000',
      PASSWORD,
      'Wrong-pass-123456',
      'tiny',
      token,
      'argon2',
    ]) {
      expect(logs).not.toContain(secret);
    }
  });
});

describe('wizard progress', () => {
  async function adminSession(): Promise<{ cookie: string; csrf: string }> {
    const res = await setup(h.app, validBody());
    expect(res.statusCode).toBe(201);
    return { cookie: cookieOf(res), csrf: res.json<{ csrfToken: string }>().csrfToken };
  }

  function put(session: { cookie: string; csrf: string | undefined }, payload: unknown) {
    return send(h.app, {
      method: 'PUT',
      url: '/api/setup/wizard',
      payload: JSON.stringify(payload),
      headers: {
        'content-type': 'application/json',
        cookie: session.cookie,
        ...(session.csrf === undefined ? {} : { 'x-csrf-token': session.csrf }),
      },
    });
  }

  it('needs a session', async () => {
    for (const method of ['GET', 'PUT'] as const) {
      const res = await send(h.app, {
        method,
        url: '/api/setup/wizard',
        ...(method === 'PUT' ? { payload: { done: ['admin'], skipped: [] } } : {}),
      });
      expect([method, res.statusCode]).toEqual([method, 401]);
    }
  });

  it('is for admins only: a plain user gets 403 on both', async () => {
    await adminSession();
    const hashed = await hashPassword(PASSWORD);
    if (!hashed.ok) throw new Error('hash failed');
    await db.owner.query(
      `insert into users (kind, username, display_name, password_hash, role)
       values ('human', 'plain', 'Plain', $1, 'user')`,
      [hashed.value],
    );
    const login = await send(h.app, {
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'plain', password: PASSWORD },
      headers: { origin: 'http://localhost:3000' },
    });
    expect(login.statusCode).toBe(200);
    const session = {
      cookie: cookieOf(login),
      csrf: login.json<{ csrfToken: string }>().csrfToken,
    };
    const get = await send(h.app, {
      method: 'GET',
      url: '/api/setup/wizard',
      headers: { cookie: session.cookie },
    });
    expect(get.statusCode).toBe(403);
    const changed = await put(session, { done: ['admin', 'model'], skipped: [] });
    expect(changed.statusCode).toBe(403);
    const { rows } = await db.owner.query<{ value: unknown }>(
      `select value from instance_settings where key = 'setup_wizard'`,
    );
    expect(rows[0]?.value).toEqual({ step: 'model', done: ['admin'], skipped: [] });
  });

  it('PUT needs the CSRF token', async () => {
    const admin = await adminSession();
    expect(
      (await put({ cookie: admin.cookie, csrf: undefined }, { done: ['admin'], skipped: [] }))
        .statusCode,
    ).toBe(403);
    expect(
      (await put({ cookie: admin.cookie, csrf: 'wrong' }, { done: ['admin'], skipped: [] }))
        .statusCode,
    ).toBe(403);
  });

  it('stores progress and resumes at the first unfinished step', async () => {
    const admin = await adminSession();
    const get = () =>
      send(h.app, { method: 'GET', url: '/api/setup/wizard', headers: { cookie: admin.cookie } });
    expect((await get()).json()).toEqual({ step: 'model', done: ['admin'], skipped: [] });

    const skip = await put(admin, { done: ['admin'], skipped: ['model'] });
    expect(skip.statusCode).toBe(200);
    expect(skip.json()).toEqual({ step: 'board', done: ['admin'], skipped: ['model'] });
    expect((await get()).json()).toEqual({ step: 'board', done: ['admin'], skipped: ['model'] });

    // A client-sent `step` is checked but never trusted; the order of the lists does not matter.
    const mixed = await put(admin, {
      step: 'project',
      done: ['board', 'admin'],
      skipped: ['model'],
    });
    expect(mixed.json()).toEqual({ step: 'invite', done: ['admin', 'board'], skipped: ['model'] });

    const all = await put(admin, {
      done: ['admin', 'model', 'board', 'invite', 'project'],
      skipped: [],
    });
    expect(all.json()).toEqual({
      step: 'complete',
      done: ['admin', 'model', 'board', 'invite', 'project'],
      skipped: [],
    });

    const { rows } = await db.owner.query<{ value: unknown }>(
      `select value from instance_settings where key = 'setup_wizard'`,
    );
    expect(rows[0]?.value).toEqual(all.json());
    expect(await count(`select count(*) n from instance_settings where key = 'setup_wizard'`)).toBe(
      1,
    );
  });

  it('survives a restart of the process: a new app reads the same progress', async () => {
    const admin = await adminSession();
    await put(admin, { done: ['admin'], skipped: ['model'] });
    await h.app.close();
    h = makeApp({ code: createSetupCode(null) });
    const res = await send(h.app, {
      method: 'GET',
      url: '/api/setup/wizard',
      headers: { cookie: admin.cookie },
    });
    expect(res.json()).toEqual({ step: 'board', done: ['admin'], skipped: ['model'] });
  });

  it('rejects bad bodies with 422 and keeps the stored progress', async () => {
    const admin = await adminSession();
    const bodies: unknown[] = [
      { done: [], skipped: [] },
      { done: ['model'], skipped: [] },
      { done: ['admin'], skipped: ['admin'] },
      { done: ['admin', 'model'], skipped: ['model'] },
      { done: ['admin', 'admin'], skipped: [] },
      { done: ['admin', 'nope'], skipped: [] },
      { done: ['admin'], skipped: [], step: 'nope' },
      { done: ['admin'], skipped: [], extra: true },
      { done: ['admin'] },
      [],
      'text',
    ];
    for (const body of bodies) {
      const res = await put(admin, body);
      expect([body, res.statusCode]).toEqual([body, 422]);
    }
    const { rows } = await db.owner.query<{ value: unknown }>(
      `select value from instance_settings where key = 'setup_wizard'`,
    );
    expect(rows[0]?.value).toEqual({ step: 'model', done: ['admin'], skipped: [] });
  });
});

describe('the route table', () => {
  it('marks the setup routes: status is public, the admin POST is pre-session, the wizard needs a session', async () => {
    await h.app.ready();
    const find = (method: string, url: string) =>
      h.routes.find(
        (r) => r.url === url && (Array.isArray(r.method) ? r.method : [r.method]).includes(method),
      );
    const config = (method: string, url: string) =>
      (find(method, url)?.config ?? {}) as { csrf?: unknown; auth?: unknown; ansonLimit?: unknown };
    expect(config('GET', '/api/setup/status').auth).toBe('public');
    expect(config('POST', '/api/setup/admin')).toMatchObject({
      csrf: PRE_SESSION_CONFIG.csrf,
      ansonLimit: 'setupAdmin',
    });
    for (const method of ['GET', 'PUT']) {
      expect(find(method, '/api/setup/wizard')).toBeDefined();
      expect(config(method, '/api/setup/wizard').auth).toBeUndefined();
      expect(config(method, '/api/setup/wizard').csrf).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The real process: the startup line, a new code on restart, and no code once an admin exists.
// ---------------------------------------------------------------------------------------------
describe('main.ts serve', () => {
  jest.setTimeout(240_000);

  async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createServer();
      server.listen(0, '127.0.0.1', () => {
        const address = server.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        server.close(() => resolve(port));
      });
      server.on('error', reject);
    });
  }

  interface Running {
    port: number;
    stdout: () => string;
    stderr: () => string;
    stop: () => Promise<void>;
  }

  async function startServer(dataDir: string, databaseUrl: string): Promise<Running> {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts', 'serve'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LOG_LEVEL: 'warn',
        ANSON_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
        ANSON_DB_PASSWORD: appUser().password,
        ANSON_DATA_DIR: dataDir,
        ANSON_DATABASE_URL: databaseUrl,
        PORT: String(port),
        HOST: '127.0.0.1',
      },
      windowsHide: true,
    });
    let out = '';
    let errText = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (errText += d.toString()));
    const stop = async (): Promise<void> => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise((r) => child.once('close', r));
      child.kill();
      await closed;
    };
    const deadline = Date.now() + 120_000;
    for (;;) {
      if (Date.now() > deadline) {
        await stop();
        throw new Error(`server did not start: ${errText}`);
      }
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.status === 200) break;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    // The line follows listen(); give the stream a moment.
    const lineDeadline = Date.now() + 5_000;
    while (!out.includes('\n') && Date.now() < lineDeadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return { port, stdout: () => out, stderr: () => errText, stop };
  }

  function post(port: number, body: unknown): Promise<Response> {
    return fetch(`http://127.0.0.1:${port}/api/setup/admin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${port}` },
      body: JSON.stringify(body),
    });
  }

  it('prints the code at LOG_LEVEL=warn, makes a new one on restart, and prints none once an admin exists', async () => {
    const fresh = await createTestDb({ max: 1 });
    const dataDir = await fs.mkdtemp(path.join(tmpdir(), 'anson-setup-'));
    const url = new URL(urlForDatabase(db.ownerUrl, fresh.name));
    url.username = 'anson_app';
    url.password = '';
    const running: Running[] = [];
    try {
      const line =
        /^Anson setup code: ([0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}) \(open \/setup\)$/m;

      const first = await startServer(dataDir, url.toString());
      running.push(first);
      const codeA = line.exec(first.stdout())?.[1];
      expect(codeA).toBeDefined();
      expect(first.stderr()).not.toContain(codeA ?? 'x');
      await first.stop();

      const second = await startServer(dataDir, url.toString());
      running.push(second);
      const codeB = line.exec(second.stdout())?.[1];
      expect(codeB).toBeDefined();
      expect(codeB).not.toBe(codeA);

      const old = await post(second.port, validBody({ code: codeA }));
      expect(old.status).toBe(403);
      const status = await fetch(`http://127.0.0.1:${second.port}/api/setup/status`);
      expect(await status.json()).toEqual({ needsSetup: true });
      const created = await post(second.port, validBody({ code: codeB }));
      expect(created.status).toBe(201);
      expect(second.stdout()).not.toContain(PASSWORD);
      await second.stop();

      const third = await startServer(dataDir, url.toString());
      running.push(third);
      expect(third.stdout()).not.toContain('setup code');
      const after = await post(third.port, validBody({ code: codeB }));
      expect(after.status).toBe(404);
      await third.stop();
    } finally {
      for (const r of running) await r.stop();
      await fs.rm(dataDir, { recursive: true, force: true });
      await fresh.drop();
    }
  });
});
