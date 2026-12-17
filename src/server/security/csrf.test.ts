import Fastify from 'fastify';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  PRE_SESSION_CONFIG,
  PRE_SESSION_ENDPOINTS,
  perRequest,
  registerCsrf,
  tokensMatch,
} from './csrf.js';
import { createOriginPolicy } from './origin.js';

const HOST = 'localhost:3000';
const ORIGIN = 'http://localhost:3000';
const TOKEN = 'csrf-token-of-session-1';

const policy = createOriginPolicy({ publicUrl: 'http://localhost:3000' });

/** Sessions are faked by a header: `x-test-session: <id>` maps to a CSRF token. */
function buildTestApp(): FastifyInstance {
  const app = Fastify();
  registerCsrf(app, {
    policy,
    csrfTokenFor: (request) =>
      request.headers['x-test-session'] === 'session-1' ? TOKEN : undefined,
  });
  const ok = (): { ok: true } => ({ ok: true });
  app.get('/api/things', ok);
  app.post('/api/things', ok);
  app.put('/api/things', ok);
  app.patch('/api/things', ok);
  app.delete('/api/things', ok);
  app.post('/api/auth/logout', ok);
  app.post('/api/auth/login/extra', ok);
  app.post('/outside', ok);
  for (const e of PRE_SESSION_ENDPOINTS) {
    app.route({ method: 'POST', url: e.url, handler: ok, config: PRE_SESSION_CONFIG });
  }
  // Opted in but not one of the four: must stay protected.
  app.post('/api/other/login', { config: PRE_SESSION_CONFIG }, ok);
  // One of the four, but without the opt-in: must stay protected.
  app.post('/api/other/:token/accept', ok);
  return app;
}

function send(app: FastifyInstance, options: InjectOptions) {
  return app.inject({ ...options, headers: { host: HOST, ...options.headers } });
}

describe('the pre-session endpoints', () => {
  it('are exactly the four of design 5.3', () => {
    expect([...PRE_SESSION_ENDPOINTS].map((e) => `${e.method} ${e.url}`).sort()).toEqual(
      [
        'POST /api/auth/login',
        'POST /api/auth/reset/:token',
        'POST /api/invites/:token/accept',
        'POST /api/setup/admin',
      ].sort(),
    );
  });
});

describe('CSRF token for requests with a session', () => {
  let app: FastifyInstance;
  beforeEach(() => {
    app = buildTestApp();
  });
  afterEach(async () => {
    await app.close();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    '%s without a token is 403 csrf_failed',
    async (method) => {
      const res = await send(app, {
        method,
        url: '/api/things',
        headers: { 'x-test-session': 'session-1' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
    },
  );

  it.each([
    ['a wrong token', 'wrong'],
    ['an empty token', ''],
    ['a prefix of the token', TOKEN.slice(0, -1)],
    ['the token with extra characters', `${TOKEN}x`],
    ['the token in another case', TOKEN.toUpperCase()],
  ])('rejects %s', async (_name, token) => {
    const res = await send(app, {
      method: 'POST',
      url: '/api/things',
      headers: { 'x-test-session': 'session-1', 'x-csrf-token': token },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    '%s with the token passes',
    async (method) => {
      const res = await send(app, {
        method,
        url: '/api/things',
        headers: { 'x-test-session': 'session-1', 'x-csrf-token': TOKEN },
      });
      expect(res.statusCode).toBe(200);
    },
  );

  it('does not check GET or HEAD (so SSE streams are exempt)', async () => {
    const get = await send(app, { url: '/api/things', headers: { 'x-test-session': 'session-1' } });
    const head = await send(app, {
      method: 'HEAD',
      url: '/api/things',
      headers: { 'x-test-session': 'session-1' },
    });
    expect(get.statusCode).toBe(200);
    expect(head.statusCode).toBe(200);
  });

  it('applies to logout and to near-misses of the pre-session paths', async () => {
    for (const url of ['/api/auth/logout', '/api/auth/login/extra']) {
      const res = await send(app, {
        method: 'POST',
        url,
        headers: { 'x-test-session': 'session-1' },
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it('leaves requests without a session to the auth layer', async () => {
    const res = await send(app, { method: 'POST', url: '/api/things' });
    expect(res.statusCode).toBe(200);
  });

  it('checks paths outside /api too, since the URL never decides', async () => {
    const res = await send(app, {
      method: 'POST',
      url: '/outside',
      headers: { 'x-test-session': 'session-1' },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('same-origin proof for the pre-session endpoints', () => {
  let app: FastifyInstance;
  beforeEach(() => {
    app = buildTestApp();
  });
  afterEach(async () => {
    await app.close();
  });

  const urls = [
    '/api/setup/admin',
    '/api/auth/login',
    '/api/invites/abc/accept',
    '/api/auth/reset/abc',
  ];

  it.each(urls)('%s: no Origin and no Referer is 403', async (url) => {
    const res = await send(app, { method: 'POST', url });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
  });

  it.each(urls)('%s: a same-origin Origin passes without a token', async (url) => {
    const res = await send(app, { method: 'POST', url, headers: { origin: ORIGIN } });
    expect(res.statusCode).toBe(200);
  });

  it.each(urls)('%s: a same-origin Referer passes when there is no Origin', async (url) => {
    const res = await send(app, {
      method: 'POST',
      url,
      headers: { referer: `${ORIGIN}/login?next=%2F` },
    });
    expect(res.statusCode).toBe(200);
  });

  it.each([
    ['a foreign Origin', { origin: 'http://evil.com' }],
    ['a foreign Referer', { referer: 'http://evil.com/login' }],
    ['the Origin null', { origin: 'null' }],
    ['a Referer that is not a URL', { referer: 'garbage' }],
    [
      'a foreign Origin with a same-origin Referer',
      { origin: 'http://evil.com', referer: `${ORIGIN}/` },
    ],
    ['another port', { origin: 'http://localhost:4000' }],
  ])('rejects %s', async (_name, headers) => {
    const res = await send(app, { method: 'POST', url: '/api/auth/login', headers });
    expect(res.statusCode).toBe(403);
  });

  it('does not require the session token even when a session exists', async () => {
    const res = await send(app, {
      method: 'POST',
      url: '/api/auth/login',
      headers: { origin: ORIGIN, 'x-test-session': 'session-1' },
    });
    expect(res.statusCode).toBe(200);
  });
});

describe('tokensMatch', () => {
  it('compares by value, whatever the lengths', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('abc', 'abcd')).toBe(false);
    expect(tokensMatch('abc', '')).toBe(false);
  });
});

describe('encoded and odd paths cannot dodge the checks', () => {
  let app: FastifyInstance;
  beforeEach(() => {
    app = buildTestApp();
  });
  afterEach(async () => {
    await app.close();
  });

  const session = { 'x-test-session': 'session-1' };

  it.each([
    '/%61pi/things',
    '/%61%70%69/things',
    '/API/things',
    '//api/things',
    '/api/../api/things',
    '/api/things/',
    '/api/%74hings',
    '/nowhere',
  ])('POST %s with a session and no token is 403 csrf_failed', async (url) => {
    const res = await send(app, { method: 'POST', url, headers: session });
    expect(res.statusCode).toBe(403);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('csrf_failed');
  });

  it.each(['PUT', 'PATCH', 'DELETE'] as const)(
    '%s on an encoded path is checked',
    async (method) => {
      const res = await send(app, { method, url: '/%61pi/things', headers: session });
      expect(res.statusCode).toBe(403);
    },
  );

  it('lets the encoded path through with the right token (it is the same route)', async () => {
    const res = await send(app, {
      method: 'POST',
      url: '/%61pi/things',
      headers: { ...session, 'x-csrf-token': TOKEN },
    });
    expect(res.statusCode).toBe(200);
  });

  it('does not block an unmatched route for a caller without a session', async () => {
    const res = await send(app, { method: 'POST', url: '/api/nothing-here' });
    expect(res.statusCode).toBe(404);
  });

  it.each([
    '/%61pi/auth/login',
    '/api/auth/%6cogin',
    '/%61pi/setup/admin',
    '/%61pi/invites/abc/accept',
    '/%61pi/auth/reset/abc',
  ])('pre-session endpoint %s still needs a same-origin Origin or Referer', async (url) => {
    const none = await send(app, { method: 'POST', url });
    const foreign = await send(app, {
      method: 'POST',
      url,
      headers: { origin: 'http://evil.com' },
    });
    const same = await send(app, { method: 'POST', url, headers: { origin: ORIGIN } });
    expect([none.statusCode, foreign.statusCode, same.statusCode]).toEqual([403, 403, 200]);
  });

  it('keeps a route that opts in but is not one of the four on the token rule', async () => {
    const res = await send(app, {
      method: 'POST',
      url: '/api/other/login',
      headers: { ...session, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(403);
  });

  it('keeps one of the four without the opt-in on the token rule', async () => {
    const res = await send(app, {
      method: 'POST',
      url: '/api/other/x/accept',
      headers: { ...session, origin: ORIGIN },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('perRequest', () => {
  it('runs the lookup once per request and shares it between hooks', async () => {
    const app = Fastify();
    let lookups = 0;
    const loadSession = perRequest((request) => {
      lookups += 1;
      return Promise.resolve(request.headers['x-test-session'] === 's' ? TOKEN : undefined);
    });
    registerCsrf(app, { policy, csrfTokenFor: loadSession });
    // The auth task's session hook is added later and reuses the same lookup.
    let seen: string | undefined;
    app.addHook('onRequest', async (request) => {
      seen = await loadSession(request);
    });
    app.post('/api/x', () => ({ ok: true }));
    const res = await app.inject({
      method: 'POST',
      url: '/api/x',
      headers: { host: HOST, 'x-test-session': 's', 'x-csrf-token': TOKEN },
    });
    expect(res.statusCode).toBe(200);
    expect(seen).toBe(TOKEN);
    expect(lookups).toBe(1);
    await app.inject({ method: 'POST', url: '/api/x', headers: { host: HOST } });
    expect(lookups).toBe(2);
    await app.close();
  });
});
