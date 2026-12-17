import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance, FastifyRequest, InjectOptions } from 'fastify';
import { createHealthProbe } from '../../src/server/api/health';
import { buildApp } from '../../src/server/app';
import type { AppDeps } from '../../src/server/app';
import { cookieSecure, readSessionCookie } from '../../src/server/security/cookies';
import { PRE_SESSION_CONFIG, PRE_SESSION_ENDPOINTS } from '../../src/server/security/csrf';
import { routeLimit } from '../../src/server/security/rate-limit';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

const MIGRATIONS = path.join(process.cwd(), 'migrations');
const PUBLIC_URL = 'https://anson.example.com';
const DESIGN_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
  "img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; " +
  "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

let db: TestDb;
let userId: string;

interface TestSession {
  cookie: string;
  csrfToken: string;
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

async function createSession(): Promise<TestSession> {
  const token = randomBytes(32).toString('base64url');
  const csrfToken = randomBytes(24).toString('base64url');
  await db.owner.query(
    `insert into sessions (token_hash, csrf_token, user_id, created_at, expires_at, idle_expires_at)
     values ($1, $2, $3, now(), now() + interval '30 days', now() + interval '14 days')`,
    [sha256(token), csrfToken, userId],
  );
  return { cookie: token, csrfToken };
}

beforeAll(async () => {
  db = await createTestDb();
  const { rows } = await db.owner.query<{ id: string }>(
    `insert into users (kind, username, display_name, role)
     values ('human', 'alice', 'Alice', 'user') returning id`,
  );
  userId = rows[0]?.id ?? '';
});

afterAll(async () => {
  await db.drop();
});

/** The session CSRF token as the auth layer will supply it: looked up in the sessions table. */
async function csrfTokenFor(request: FastifyRequest): Promise<string | undefined> {
  const cookie = readSessionCookie(request.headers.cookie);
  if (cookie === undefined) return undefined;
  const { rows } = await db.app.query<{ csrf_token: string }>(
    `select csrf_token from sessions
     where token_hash = $1 and revoked_at is null and idle_expires_at > now()`,
    [sha256(cookie)],
  );
  return rows[0]?.csrf_token;
}

function makeApp(extra: Partial<AppDeps> = {}): FastifyInstance {
  const app = buildApp({
    version: '1.2.3',
    health: createHealthProbe(db.app, MIGRATIONS),
    logLevel: 'silent',
    publicUrl: PUBLIC_URL,
    allowedHosts: ['anson.lan'],
    csrfTokenFor,
    ...extra,
  });
  const ok = (): { ok: true } => ({ ok: true });
  for (const endpoint of PRE_SESSION_ENDPOINTS) {
    app.route({ method: 'POST', url: endpoint.url, handler: ok, config: PRE_SESSION_CONFIG });
  }
  app.post('/api/boards/:key/commands/:name', ok);
  app.post('/api/auth/logout', ok);
  app.get('/api/boards/:key/stream', (_request, reply) => {
    void reply.header('content-type', 'text/event-stream');
    return 'data: hi\n\n';
  });
  app.get('/api/probe', (request) => ({ secure: cookieSecure(request) }));
  app.post('/api/limited-login', { config: routeLimit('login') }, ok);
  return app;
}

async function inject(
  app: FastifyInstance,
  options: InjectOptions,
): Promise<ReturnType<FastifyInstance['inject']>> {
  return app.inject({ ...options, headers: { host: 'localhost:3000', ...options.headers } });
}

describe('response headers (REQ-SEC-02)', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('sets the design CSP, nosniff, same-origin referrer policy and frame denial', async () => {
    app = makeApp();
    for (const url of ['/api/health', '/api/missing', '/']) {
      const res = await inject(app, { url });
      expect(
        String(res.headers['content-security-policy'])
          .split(';')
          .map((d) => d.trim())
          .join('; '),
      ).toBe(DESIGN_CSP);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('same-origin');
      expect(res.headers['x-frame-options']).toBe('DENY');
    }
  });

  it('sets the headers on every kind of response, rejections and errors included', async () => {
    app = makeApp({
      trustProxy: ['127.0.0.1'],
      rateLimit: { global: { max: 4, windowMs: 60_000 } },
    });
    const session = await createSession();
    const cases: [string, InjectOptions, number][] = [
      ['Host rule 403', { url: '/api/boards/ABC/stream', headers: { host: 'evil.com' } }, 403],
      [
        'CSRF 403',
        {
          method: 'POST',
          url: '/api/boards/ABC/commands/x',
          headers: { cookie: `anson_sid=${session.cookie}` },
        },
        403,
      ],
      ['pre-session Origin 403', { method: 'POST', url: '/api/auth/login' }, 403],
      ['bad URL 400', { url: '/api/%E0%A4%A' }, 400],
      ['404', { url: '/api/nothing' }, 404],
      ['200', { url: '/api/health' }, 200],
    ];
    for (const [name, options, status] of cases) {
      const res = await inject(app, {
        ...options,
        headers: { 'x-forwarded-proto': 'https', ...options.headers },
      });
      expect([name, res.statusCode]).toEqual([name, status]);
      expect([
        name,
        String(res.headers['content-security-policy'])
          .split(';')
          .map((d) => d.trim())
          .join('; '),
      ]).toEqual([name, DESIGN_CSP]);
      expect([name, res.headers['x-content-type-options']]).toEqual([name, 'nosniff']);
      expect([name, res.headers['x-frame-options']]).toEqual([name, 'DENY']);
      expect([name, res.headers['referrer-policy']]).toEqual([name, 'same-origin']);
      // A bad URL is answered before the proxy settings apply, so it cannot know the scheme.
      if (name !== 'bad URL 400') {
        expect([name, res.headers['strict-transport-security']]).toEqual([
          name,
          expect.stringContaining('max-age='),
        ]);
      }
    }
    // The limiter allows 4 per minute and the cases above counted 3 (the Host rejection and health are not counted), so the next request after this one is the 429.
    await inject(app, { url: '/api/boards/ABC/stream' });
    const limited = await inject(app, { url: '/api/boards/ABC/stream' });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['x-frame-options']).toBe('DENY');
    expect(limited.headers['content-security-policy']).toBeDefined();
  });

  it('allows no inline scripts and no remote hosts in the CSP', async () => {
    app = makeApp();
    const csp = String(
      (await inject(app, { url: '/api/health' })).headers['content-security-policy'],
    );
    const script = /script-src ([^;]*)/.exec(csp)?.[1];
    expect(script).toBe("'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("img-src 'self' data: blob:");
    expect(csp).not.toMatch(/https?:|\*/);
  });

  it('sends HSTS only for https (through a trusted proxy), never over plain http', async () => {
    app = makeApp({ trustProxy: ['127.0.0.1'] });
    const plain = await inject(app, { url: '/api/health' });
    const secure = await inject(app, {
      url: '/api/health',
      headers: { 'x-forwarded-proto': 'https' },
    });
    expect(plain.headers['strict-transport-security']).toBeUndefined();
    expect(String(secure.headers['strict-transport-security'])).toContain('max-age=');
  });

  it('does not enable CORS', async () => {
    app = makeApp();
    const res = await inject(app, {
      method: 'OPTIONS',
      url: '/api/health',
      headers: { origin: 'http://evil.com', 'access-control-request-method': 'GET' },
    });
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
  });
});

describe('Host rule (REQ-ACC-04#3)', () => {
  let app: FastifyInstance;
  beforeEach(() => {
    app = makeApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it.each([
    ['localhost:3000', 200],
    ['127.0.0.1:8080', 200],
    ['[::1]:3000', 200],
    ['anson.example.com', 200],
    ['anson.lan:3000', 200],
    ['evil.com', 403],
    ['192.168.1.9:3000', 403],
    ['anson.example.com.evil.com', 403],
  ])('GET /api/boards/ABC/stream with Host %s is %i', async (host, status) => {
    const res = await inject(app, { url: '/api/boards/ABC/stream', headers: { host } });
    expect(res.statusCode).toBe(status);
    if (status === 403) {
      expect(res.json<{ error: { code: string } }>().error.code).toBe('forbidden');
    }
  });

  it('answers GET /api/health by any host, including an unknown one', async () => {
    const res = await inject(app, { url: '/api/health', headers: { host: '10.42.0.7:3000' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: '1.2.3' });
  });

  it('rejects an unknown Host on pages, not only on the API', async () => {
    const res = await inject(app, { url: '/', headers: { host: 'evil.com' } });
    expect(res.statusCode).toBe(403);
  });
});

describe('Origin rule on the pre-session endpoints', () => {
  let app: FastifyInstance;
  beforeEach(() => {
    app = makeApp();
  });
  afterEach(async () => {
    await app.close();
  });

  // [Host header, Origin header, allowed]
  it.each<[string, string, boolean]>([
    ['localhost:3000', 'http://localhost:3000', true],
    ['localhost:3000', 'http://127.0.0.1:3000', true],
    ['localhost:3000', 'http://[::1]:3000', true],
    ['localhost:3000', 'http://127.0.0.1:3001', false],
    ['localhost:3000', 'http://localhost', false],
    ['localhost:3000', 'https://localhost:3000', false],
    ['127.0.0.1:8080', 'http://localhost:8080', true],
    ['127.0.0.1:8080', 'http://localhost:3000', false],
    ['anson.lan:3000', 'http://anson.lan:3000', true],
    ['anson.lan:3000', 'http://anson.lan:3001', false],
    ['anson.lan:3000', 'http://localhost:3000', false],
    ['anson.lan:3000', PUBLIC_URL, true],
    ['anson.lan:3000', 'https://anson.example.com:8443', false],
    ['anson.example.com', PUBLIC_URL, true],
    ['localhost:3000', 'http://evil.com', false],
    ['localhost:3000', 'null', false],
  ])('Host %s with Origin %s allowed: %s', async (host, origin, allowed) => {
    const res = await inject(app, {
      method: 'POST',
      url: '/api/auth/login',
      headers: { host, origin },
    });
    expect(res.statusCode).toBe(allowed ? 200 : 403);
    if (!allowed) {
      expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
    }
  });
});

describe('CSRF (REQ-ACC-04#1, #2, #6)', () => {
  let app: FastifyInstance;
  let session: TestSession;
  beforeEach(async () => {
    app = makeApp();
    session = await createSession();
  });
  afterEach(async () => {
    await app.close();
  });

  const command = '/api/boards/ABC/commands/item.create';

  it('lists exactly four pre-session endpoints', () => {
    expect(PRE_SESSION_ENDPOINTS.map((e) => `${e.method} ${e.url}`).sort()).toEqual([
      'POST /api/auth/login',
      'POST /api/auth/reset/:token',
      'POST /api/invites/:token/accept',
      'POST /api/setup/admin',
    ]);
  });

  it('rejects an unsafe request with a session and no token as 403 csrf_failed', async () => {
    const res = await inject(app, {
      method: 'POST',
      url: command,
      headers: { cookie: `anson_sid=${session.cookie}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
  });

  it('rejects a wrong token and accepts the session token', async () => {
    const cookie = `anson_sid=${session.cookie}`;
    const wrong = await inject(app, {
      method: 'POST',
      url: command,
      headers: { cookie, 'x-csrf-token': 'nope' },
    });
    const other = await createSession();
    const foreign = await inject(app, {
      method: 'POST',
      url: command,
      headers: { cookie, 'x-csrf-token': other.csrfToken },
    });
    const right = await inject(app, {
      method: 'POST',
      url: command,
      headers: { cookie, 'x-csrf-token': session.csrfToken },
    });
    expect(wrong.statusCode).toBe(403);
    expect(foreign.statusCode).toBe(403);
    expect(right.statusCode).toBe(200);
  });

  it('reads the __Host- cookie in preference to a stale plain one', async () => {
    const stale = await createSession();
    const res = await inject(app, {
      method: 'POST',
      url: command,
      headers: {
        cookie: `anson_sid=${stale.cookie}; __Host-anson_sid=${session.cookie}`,
        'x-csrf-token': session.csrfToken,
      },
    });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    '/%61pi/boards/ABC/commands/x',
    '/API/boards/ABC/commands/x',
    '//api/boards/ABC/commands/x',
    '/api/../api/boards/ABC/commands/x',
    '/nowhere',
  ])('an unsafe request to %s without a token is still 403 csrf_failed', async (url) => {
    const res = await inject(app, {
      method: 'POST',
      url,
      headers: { cookie: `anson_sid=${session.cookie}` },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
  });

  it.each(['/%61pi/auth/login', '/api/auth/%6cogin', '/%61pi/setup/admin'])(
    'the pre-session endpoint %s still needs a same-origin Origin or Referer',
    async (url) => {
      const none = await inject(app, { method: 'POST', url });
      const foreign = await inject(app, {
        method: 'POST',
        url,
        headers: { origin: 'http://evil.com' },
      });
      const same = await inject(app, {
        method: 'POST',
        url,
        headers: { origin: 'http://localhost:3000' },
      });
      expect([none.statusCode, foreign.statusCode, same.statusCode]).toEqual([403, 403, 200]);
    },
  );

  it('applies to logout too', async () => {
    const res = await inject(app, {
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: `anson_sid=${session.cookie}` },
    });
    expect(res.statusCode).toBe(403);
  });

  it('does not need a token for GET, HEAD or the SSE stream', async () => {
    const headers = { cookie: `anson_sid=${session.cookie}` };
    const stream = await inject(app, { url: '/api/boards/ABC/stream', headers });
    const head = await inject(app, { method: 'HEAD', url: '/api/boards/ABC/stream', headers });
    expect(stream.statusCode).toBe(200);
    expect(stream.headers['content-type']).toContain('text/event-stream');
    expect(head.statusCode).toBe(200);
  });

  it('exempts each pre-session endpoint from the token but demands a same-origin Origin or Referer', async () => {
    const urls = [
      '/api/setup/admin',
      '/api/auth/login',
      '/api/invites/tok/accept',
      '/api/auth/reset/tok',
    ];
    for (const url of urls) {
      const none = await inject(app, { method: 'POST', url });
      const foreign = await inject(app, {
        method: 'POST',
        url,
        headers: { origin: 'http://evil.com' },
      });
      const origin = await inject(app, {
        method: 'POST',
        url,
        headers: { origin: 'http://localhost:3000' },
      });
      const referer = await inject(app, {
        method: 'POST',
        url,
        headers: { referer: 'http://localhost:3000/login' },
      });
      expect([none.statusCode, foreign.statusCode, origin.statusCode, referer.statusCode]).toEqual([
        403, 403, 200, 200,
      ]);
    }
  });
});

describe('session cookie flags (REQ-ACC-03#3)', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  async function secureFor(host: string, headers: Record<string, string> = {}): Promise<boolean> {
    const res = await inject(app, { url: '/api/probe', headers: { host, ...headers } });
    return res.json<{ secure: boolean }>().secure;
  }

  it('is Secure except over http to a loopback name', async () => {
    app = makeApp();
    expect(await secureFor('localhost:3000')).toBe(false);
    expect(await secureFor('127.0.0.1:3000')).toBe(false);
    expect(await secureFor('[::1]:3000')).toBe(false);
    expect(await secureFor('anson.lan:3000')).toBe(true);
  });

  it('honours X-Forwarded-Proto only from a trusted proxy', async () => {
    app = makeApp({ trustProxy: ['127.0.0.1'] });
    expect(await secureFor('anson.lan', { 'x-forwarded-proto': 'https' })).toBe(true);
    expect(await secureFor('localhost:3000', { 'x-forwarded-proto': 'https' })).toBe(true);
    await app.close();

    app = makeApp();
    expect(await secureFor('localhost:3000', { 'x-forwarded-proto': 'https' })).toBe(false);
  });
});

describe('rate limits (REQ-ACC-04#4, #5)', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('a spoofed X-Forwarded-For does not change the limiter key', async () => {
    app = makeApp({ rateLimit: { global: { max: 3, windowMs: 60_000 } } });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await inject(app, {
        url: '/api/boards/ABC/stream',
        headers: { 'x-forwarded-for': `203.0.113.${i + 1}` },
      });
      statuses.push(res.statusCode);
    }
    expect(statuses).toEqual([200, 200, 200, 429, 429]);
  });

  it('the global limit is 300 per minute and 429 carries Retry-After and the design body', async () => {
    app = makeApp();
    for (let i = 0; i < 300; i += 1) {
      const res = await inject(app, { url: '/api/boards/ABC/stream' });
      if (res.statusCode !== 200) throw new Error(`request ${i + 1} was ${res.statusCode}`);
    }
    const over = await inject(app, { url: '/api/boards/ABC/stream' });
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    expect(over.json<{ error: { code: string } }>().error.code).toBe('rate_limited');
    // Probes stay answerable while the instance is limited.
    expect((await inject(app, { url: '/api/health' })).statusCode).toBe(200);
  });

  it('limits login to 10 per IP and username within 15 minutes', async () => {
    app = makeApp();
    const attempt = (username: string) =>
      inject(app, {
        method: 'POST',
        url: '/api/limited-login',
        headers: { origin: 'http://localhost:3000' },
        payload: { username, password: 'x' },
      });
    for (let i = 0; i < 10; i += 1) expect((await attempt('alice')).statusCode).toBe(200);
    const blocked = await attempt('alice');
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await attempt('bob')).statusCode).toBe(200);
  });
});
