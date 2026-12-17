import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { ERROR_CODES, commandError, err, ok } from '../shared/index.js';
import type { ErrorCode } from '../shared/index.js';
import { httpStatusFor } from '../shared/errors.js';
import { buildApp } from './app.js';
import type { AppDeps } from './app.js';
import { sendCommandError } from './api/errors.js';
import type { HealthProbe } from './api/health.js';

// @fastify/static formats Content-Disposition with the ESM-only content-disposition package, which
// Jest's CommonJS transform does not load. Only the download path uses it, and these tests serve
// no downloads, so the package is stubbed; the static plugin itself is real.
jest.mock('content-disposition', () => ({ create: () => 'attachment' }));

const healthy: HealthProbe = { check: () => Promise.resolve(ok({ applied: 1, expected: 1 })) };

function makeApp(extra: Partial<AppDeps> = {}) {
  return buildApp({ version: '9.9.9', health: healthy, logLevel: 'silent', ...extra });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('request ids', () => {
  it('generates an id and echoes it in the response header', async () => {
    const app = makeApp();
    const res = await app.inject({ url: '/api/health' });
    expect(res.headers['x-request-id']).toMatch(UUID);
    await app.close();
  });

  it('accepts a sane X-Request-Id and puts it in error bodies', async () => {
    const app = makeApp();
    const res = await app.inject({ url: '/api/nope', headers: { 'x-request-id': 'abc-123.x' } });
    expect(res.headers['x-request-id']).toBe('abc-123.x');
    expect(res.json<{ error: { requestId: string } }>().error.requestId).toBe('abc-123.x');
    await app.close();
  });

  it('replaces an unsafe X-Request-Id with a generated one', async () => {
    const app = makeApp();
    const res = await app.inject({ url: '/api/health', headers: { 'x-request-id': 'bad id\t!' } });
    expect(res.headers['x-request-id']).toMatch(UUID);
    await app.close();
  });
});

describe('error handler', () => {
  it.each(ERROR_CODES.filter((c) => c !== 'internal'))(
    'maps %s to its HTTP status with the design body',
    async (code: ErrorCode) => {
      const app = makeApp();
      app.get('/boom', (request, reply) =>
        sendCommandError(
          request,
          reply,
          commandError(code, `msg ${code}`, {
            fields: [{ path: 'a.b', message: 'bad' }],
            current: { version: 3 },
          }),
        ),
      );
      const res = await app.inject({ url: '/boom', headers: { 'x-request-id': 'rid-1' } });
      expect(res.statusCode).toBe(httpStatusFor(code));
      expect(res.json()).toEqual({
        error: {
          code,
          message: `msg ${code}`,
          fields: [{ path: 'a.b', message: 'bad' }],
          current: { version: 3 },
          requestId: 'rid-1',
        },
      });
      await app.close();
    },
  );

  it('sends Retry-After for rate_limited', async () => {
    const app = makeApp();
    app.get('/rl', (request, reply) =>
      sendCommandError(
        request,
        reply,
        commandError('rate_limited', 'slow', { retryAfterMs: 1500 }),
      ),
    );
    const res = await app.inject({ url: '/rl' });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('2');
    await app.close();
  });

  it('returns only code and request id for internal errors', async () => {
    const app = makeApp();
    app.get('/bug', () => {
      throw new Error('secret password=hunter2 leaked');
    });
    app.get('/internal', (request, reply) =>
      sendCommandError(request, reply, commandError('internal', 'db exploded')),
    );
    for (const url of ['/bug', '/internal']) {
      const res = await app.inject({ url, headers: { 'x-request-id': 'r9' } });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: { code: 'internal', requestId: 'r9' } });
      expect(res.body).not.toContain('hunter2');
    }
    await app.close();
  });

  it('returns JSON 400 for a malformed body', async () => {
    const app = makeApp();
    app.post('/echo', (request) => request.body);
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: '{"a":',
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json<{ error: { code: string } }>().error.code).toBe('validation_failed');
    await app.close();
  });

  it('returns 413 payload_too_large for an oversized body', async () => {
    const app = makeApp({ bodyLimit: 64 });
    app.post('/echo', (request) => request.body);
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ text: 'x'.repeat(200) }),
    });
    expect(res.statusCode).toBe(413);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('payload_too_large');
    await app.close();
  });

  it('returns the design body with a request id for a bad URL', async () => {
    const app = makeApp();
    const res = await app.inject({ url: '/api/%E0%A4%A', headers: { 'x-request-id': 'bad-url' } });
    expect(res.statusCode).toBe(400);
    expect(res.headers['x-request-id']).toBe('bad-url');
    expect(res.json()).toEqual({
      error: {
        code: 'validation_failed',
        message: 'The request is not valid.',
        requestId: 'bad-url',
      },
    });
    await app.close();
  });

  it('returns 415-class framework errors as validation_failed with their status', async () => {
    const app = makeApp();
    app.post('/echo', (request) => request.body);
    const res = await app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/x-unknown' },
      payload: 'x',
    });
    expect(res.statusCode).toBe(415);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('validation_failed');
    await app.close();
  });

  it('does not log request text for a failing request', async () => {
    const lines: string[] = [];
    const logStream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    const app = makeApp({ logLevel: 'info', logStream });
    app.get('/bug', () => {
      throw new Error('hunter2 in message');
    });
    await app.inject({ url: '/bug?token=hunter2' });
    await app.close();
    expect(lines.join('')).not.toContain('hunter2');
    expect(lines.join('')).toContain('"requestId"');
  });
});

describe('health route', () => {
  it('returns ok and the version when the probe passes, under any Host', async () => {
    const app = makeApp();
    const res = await app.inject({ url: '/api/health', headers: { host: 'pod-7.internal:9' } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, version: '9.9.9' });
    await app.close();
  });

  it('returns 503 when the probe reports a problem, without the reason', async () => {
    const probe: HealthProbe = {
      check: () => Promise.resolve(err(commandError('internal', 'database is behind'))),
    };
    const app = makeApp({ health: probe });
    const res = await app.inject({ url: '/api/health' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ ok: false, version: '9.9.9' });
    await app.close();
  });

  it('returns 503 when the probe throws', async () => {
    const probe: HealthProbe = { check: () => Promise.reject(new Error('boom')) };
    const app = makeApp({ health: probe });
    const res = await app.inject({ url: '/api/health' });
    expect(res.statusCode).toBe(503);
    await app.close();
  });
});

describe('static SPA serving', () => {
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(path.join(tmpdir(), 'anson-web-'));
    writeFileSync(path.join(root, 'index.html'), '<html>spa shell</html>');
    mkdirSync(path.join(root, 'assets'));
    writeFileSync(path.join(root, 'assets', 'app.js'), 'console.log(1)');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('serves files and falls back to index.html for non-api GETs', async () => {
    const app = makeApp({ webRoot: root });
    const asset = await app.inject({ url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe('console.log(1)');
    for (const url of ['/', '/b/ANS/board', '/boards/DEMO/items/ANS-1', '/setup?x=1']) {
      const res = await app.inject({ url });
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain('spa shell');
    }
    await app.close();
  });

  it('keeps unknown /api paths and non-GET methods as JSON errors', async () => {
    const app = makeApp({ webRoot: root });
    const missing = await app.inject({ url: '/api/unknown' });
    expect(missing.statusCode).toBe(404);
    expect(missing.json<{ error: { code: string } }>().error.code).toBe('not_found');
    const post = await app.inject({ method: 'POST', url: '/boards/x' });
    expect(post.statusCode).toBe(404);
    expect(post.headers['content-type']).toContain('application/json');
    await app.close();
  });

  it('returns JSON 404 for any unknown path when no web root is set', async () => {
    const app = makeApp();
    const res = await app.inject({ url: '/anything' });
    expect(res.statusCode).toBe(404);
    expect(res.json<{ error: { code: string } }>().error.code).toBe('not_found');
    await app.close();
  });
});

describe('trustProxy', () => {
  it('ignores X-Forwarded-For by default and honors it for a trusted proxy', async () => {
    const plain = makeApp();
    plain.get('/ip', (request) => ({ ip: request.ip }));
    const a = await plain.inject({
      url: '/ip',
      remoteAddress: '10.0.0.9',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(a.json<{ ip: string }>().ip).toBe('10.0.0.9');
    await plain.close();

    const trusted = makeApp({ trustProxy: ['10.0.0.9'] });
    trusted.get('/ip', (request) => ({ ip: request.ip }));
    const b = await trusted.inject({
      url: '/ip',
      remoteAddress: '10.0.0.9',
      headers: { 'x-forwarded-for': '1.2.3.4' },
    });
    expect(b.json<{ ip: string }>().ip).toBe('1.2.3.4');
    await trusted.close();
  });
});
