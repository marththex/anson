import type { FastifyInstance, InjectOptions } from 'fastify';
import { ok } from '../../shared/index.js';
import { buildApp } from '../app.js';
import type { AppDeps } from '../app.js';
import { LIMITS, routeLimit } from './rate-limit.js';

const HOST = 'localhost:3000';

function makeApp(extra: Partial<AppDeps> = {}): FastifyInstance {
  return buildApp({
    version: '1.0.0',
    health: { check: () => Promise.resolve(ok({ applied: 1, expected: 1 })) },
    logLevel: 'silent',
    ...extra,
  });
}

function get(app: FastifyInstance, url: string, headers: Record<string, string> = {}) {
  return app.inject({ url, headers: { host: HOST, ...headers } });
}

const small = { max: 3, windowMs: 60_000 };

describe('limits table (design 5.3)', () => {
  it('has the documented numbers', () => {
    expect(LIMITS).toEqual({
      global: { max: 300, windowMs: 60_000 },
      login: { max: 10, windowMs: 900_000 },
      setupAdmin: { max: 5, windowMs: 900_000 },
      ansonMessage: { max: 20, windowMs: 60_000 },
      transcribe: { max: 10, windowMs: 60_000 },
      tokenUse: { max: 10, windowMs: 900_000 },
      tokenPreview: { max: 60, windowMs: 900_000 },
      passwordChange: { max: 10, windowMs: 900_000 },
    });
  });

  it('names the limit on the route config', () => {
    expect(routeLimit('login')).toEqual({ ansonLimit: 'login' });
  });
});

describe('global limit', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  it('answers 429 rate_limited with Retry-After and the design body once over the limit', async () => {
    app = makeApp({ rateLimit: { global: small } });
    app.get('/api/things', () => ({ ok: true }));
    for (let i = 0; i < 3; i += 1) expect((await get(app, '/api/things')).statusCode).toBe(200);
    const res = await get(app, '/api/things', { 'x-request-id': 'rl-1' });
    expect(res.statusCode).toBe(429);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    const body = res.json<{ error: { code: string; requestId: string; retryAfterMs: number } }>();
    expect(body.error.code).toBe('rate_limited');
    expect(body.error.requestId).toBe('rl-1');
    expect(body.error.retryAfterMs).toBeGreaterThan(0);
  });

  it('counts unmatched routes too', async () => {
    app = makeApp({ rateLimit: { global: small } });
    for (let i = 0; i < 3; i += 1) expect((await get(app, '/api/nothing')).statusCode).toBe(404);
    expect((await get(app, '/api/nothing')).statusCode).toBe(429);
  });

  it('never limits GET /api/health', async () => {
    app = makeApp({ rateLimit: { global: small } });
    for (let i = 0; i < 8; i += 1) expect((await get(app, '/api/health')).statusCode).toBe(200);
  });

  it('keys by IP, so another client address has its own counter', async () => {
    app = makeApp({ rateLimit: { global: small } });
    app.get('/api/things', () => ({ ok: true }));
    for (let i = 0; i < 4; i += 1) {
      await app.inject({ url: '/api/things', headers: { host: HOST }, remoteAddress: '10.1.1.1' });
    }
    const blocked = await app.inject({
      url: '/api/things',
      headers: { host: HOST },
      remoteAddress: '10.1.1.1',
    });
    const other = await app.inject({
      url: '/api/things',
      headers: { host: HOST },
      remoteAddress: '10.1.1.2',
    });
    expect(blocked.statusCode).toBe(429);
    expect(other.statusCode).toBe(200);
  });

  it('keys by IP only, whatever the identity, so a session cannot reset the counter', async () => {
    app = makeApp({
      rateLimit: {
        global: small,
        identify: (request) => {
          const id = request.headers['x-test-session'];
          return typeof id === 'string' ? { sessionId: id } : {};
        },
      },
    });
    app.get('/api/things', () => ({ ok: true }));
    for (let i = 0; i < 3; i += 1) await get(app, '/api/things', { 'x-test-session': 'a' });
    expect((await get(app, '/api/things', { 'x-test-session': 'b' })).statusCode).toBe(429);
  });

  it('counts requests the CSRF check refuses (403), and stops them before the token lookup', async () => {
    const csrfTokenFor = jest.fn(() => 'the-token');
    app = makeApp({ rateLimit: { global: small }, csrfTokenFor });
    app.post('/api/things', () => ({ ok: true }));
    const post = () => app.inject({ method: 'POST', url: '/api/things', headers: { host: HOST } });
    for (let i = 0; i < 3; i += 1) expect((await post()).statusCode).toBe(403);
    expect((await post()).statusCode).toBe(429);
    expect(csrfTokenFor).toHaveBeenCalledTimes(3);
  });
});

describe('proxy headers and the limiter key', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  async function hitWithSpoofedIps(): Promise<number[]> {
    app.get('/api/things', () => ({ ok: true }));
    const statuses: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await get(app, '/api/things', { 'x-forwarded-for': `198.51.100.${i + 1}` });
      statuses.push(res.statusCode);
    }
    return statuses;
  }

  it('a spoofed X-Forwarded-For does not change the key when no proxy is trusted', async () => {
    app = makeApp({ rateLimit: { global: small } });
    expect(await hitWithSpoofedIps()).toEqual([200, 200, 200, 429, 429]);
  });

  it('a spoofed X-Forwarded-For from an address that is not a listed proxy is ignored', async () => {
    app = makeApp({ rateLimit: { global: small }, trustProxy: ['10.9.9.9'] });
    expect(await hitWithSpoofedIps()).toEqual([200, 200, 200, 429, 429]);
  });

  it('X-Forwarded-For is honoured from a listed proxy (the contrast case)', async () => {
    app = makeApp({ rateLimit: { global: small }, trustProxy: ['127.0.0.1'] });
    expect(await hitWithSpoofedIps()).toEqual([200, 200, 200, 200, 200]);
  });
});

describe('named per-route limits', () => {
  let app: FastifyInstance;
  afterEach(async () => {
    await app.close();
  });

  function login(username: string, remoteAddress = '10.0.0.1') {
    return app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { host: HOST, origin: `http://${HOST}` },
      payload: { username, password: 'x' },
      remoteAddress,
    });
  }

  it('limits login to 10 per IP and username, case-insensitively', async () => {
    app = makeApp();
    app.post('/api/auth/login', { config: routeLimit('login') }, () => ({ ok: true }));
    for (let i = 0; i < 10; i += 1) {
      expect((await login(i % 2 === 0 ? 'Alice' : 'alice')).statusCode).toBe(200);
    }
    const blocked = await login('ALICE');
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    // Another username, and another IP with the same username, have their own counters.
    expect((await login('bob')).statusCode).toBe(200);
    expect((await login('alice', '10.0.0.2')).statusCode).toBe(200);
  });

  it('counts a login body without a username against the IP alone', async () => {
    app = makeApp();
    app.post('/api/auth/login', { config: routeLimit('login') }, () => ({ ok: true }));
    const send = (payload: unknown) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { host: HOST, origin: `http://${HOST}` },
        payload: payload as InjectOptions['payload'],
      });
    for (let i = 0; i < 10; i += 1) await send({ username: 42 });
    expect((await send({})).statusCode).toBe(429);
  });

  it('limits setup admin to 5 per IP', async () => {
    app = makeApp();
    app.post('/api/setup/admin', { config: routeLimit('setupAdmin') }, () => ({ ok: true }));
    const send = (remoteAddress: string) =>
      app.inject({
        method: 'POST',
        url: '/api/setup/admin',
        headers: { host: HOST, origin: `http://${HOST}` },
        remoteAddress,
      });
    for (let i = 0; i < 5; i += 1) expect((await send('10.0.0.1')).statusCode).toBe(200);
    expect((await send('10.0.0.1')).statusCode).toBe(429);
    expect((await send('10.0.0.2')).statusCode).toBe(200);
  });

  it.each([
    ['transcribe', 10, 'user'],
    ['ansonMessage', 20, 'user'],
    ['tokenUse', 10, 'ip'],
    ['tokenPreview', 60, 'ip'],
    ['passwordChange', 10, 'user'],
    ['setupAdmin', 5, 'ip'],
    ['login', 10, 'ip'],
  ] as const)('applies %s at %i per window, keyed by %s', async (name, max, keyedBy) => {
    const identify = (request: { headers: Record<string, unknown> }) => {
      const id = request.headers['x-test-user'];
      return typeof id === 'string' ? { userId: id } : {};
    };
    app = makeApp({ rateLimit: { identify } });
    app.post(`/api/limited/${name}`, { config: routeLimit(name) }, () => ({ ok: true }));
    const hit = (user: string, remoteAddress: string) =>
      app.inject({
        method: 'POST',
        url: `/api/limited/${name}`,
        headers: { host: HOST, 'x-test-user': user },
        payload: { username: 'same' },
        remoteAddress,
      });
    for (let i = 0; i < max; i += 1) expect((await hit('u1', '10.0.0.1')).statusCode).toBe(200);
    const over = await hit('u1', '10.0.0.1');
    expect(over.statusCode).toBe(429);
    expect(Number(over.headers['retry-after'])).toBeGreaterThan(0);
    // A user limit follows the user across addresses; an IP limit follows the address.
    const otherIp = await hit('u1', '10.0.0.2');
    const otherUser = await hit('u2', '10.0.0.1');
    expect(otherIp.statusCode).toBe(keyedBy === 'user' ? 429 : 200);
    expect(otherUser.statusCode).toBe(keyedBy === 'user' ? 200 : 429);
  });

  it('keys the login limit on the real client address, not a spoofed forwarded one', async () => {
    app = makeApp({ trustProxy: ['127.0.0.1'] });
    app.post('/api/auth/login', { config: routeLimit('login') }, () => ({ ok: true }));
    const attempt = (forwardedFor: string, remoteAddress: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/login',
        headers: { host: HOST, origin: `http://${HOST}`, 'x-forwarded-for': forwardedFor },
        payload: { username: 'alice' },
        remoteAddress,
      });
    // From the trusted proxy the forwarded address is the client: a new one is a new key.
    for (let i = 0; i < 10; i += 1) await attempt('198.51.100.1', '127.0.0.1');
    expect((await attempt('198.51.100.1', '127.0.0.1')).statusCode).toBe(429);
    expect((await attempt('198.51.100.2', '127.0.0.1')).statusCode).toBe(200);
    // From any other address the header is ignored, so rotating it does not help.
    for (let i = 0; i < 10; i += 1) await attempt(`203.0.113.${i}`, '10.0.0.5');
    expect((await attempt('203.0.113.99', '10.0.0.5')).statusCode).toBe(429);
  });

  it('limits Anson messages to 20 per minute per user, not per IP', async () => {
    const identify = (request: { headers: Record<string, unknown> }) => {
      const id = request.headers['x-test-user'];
      return typeof id === 'string' ? { userId: id } : {};
    };
    app = makeApp({ rateLimit: { identify } });
    app.get('/api/say', { config: routeLimit('ansonMessage') }, () => ({ ok: true }));
    const say = (user: string) => get(app, '/api/say', { 'x-test-user': user });
    for (let i = 0; i < 20; i += 1) expect((await say('u1')).statusCode).toBe(200);
    expect((await say('u1')).statusCode).toBe(429);
    expect((await say('u2')).statusCode).toBe(200);
  });
});
