import { Writable } from 'node:stream';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  REDACTED_HEADERS,
  createLoggerOptions,
  fastifyLoggingOptions,
  printSetupCode,
  registerRequestLogging,
} from './logging.js';

interface Capture {
  stream: Writable;
  text: () => string;
  lines: () => Record<string, unknown>[];
}

function capture(): Capture {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  const text = () => chunks.join('');
  return {
    stream,
    text,
    lines: () =>
      text()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const SECRET = 'sk-live-TOPSECRET-123';
const PROMPT = 'summarise the confidential roadmap';

async function buildApp(): Promise<{ app: FastifyInstance; cap: Capture }> {
  const cap = capture();
  const app = Fastify(fastifyLoggingOptions('info', cap.stream));
  registerRequestLogging(app);
  app.post('/api/boards/:key/chat', (req, reply) => {
    // A careless handler logs headers and a secret-keyed object; redaction must still hold.
    req.log.info({ headers: req.headers, auth: { token: SECRET, password: SECRET } }, 'handling');
    void reply.header('set-cookie', `sid=${SECRET}`);
    req.log.info({ response: { headers: reply.getHeaders() } }, 'responding');
    return Promise.resolve({ reply: 'model response text' });
  });
  app.post('/api/boom', () => {
    throw new Error(`failed with ${SECRET} and ${PROMPT}`);
  });
  app.get('/api/teapot', () => {
    throw Object.assign(new Error(`rejected ${SECRET}`), { statusCode: 418 });
  });
  await app.ready();
  return { app, cap };
}

describe('request logging at info', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
  });

  it('logs only method, route pattern, status, duration and request id', async () => {
    const built = await buildApp();
    app = built.app;
    const res = await app.inject({
      method: 'POST',
      url: '/api/boards/ABC/chat?token=querysecret&q=1',
      headers: { authorization: `Bearer ${SECRET}` },
      payload: { prompt: PROMPT },
      remoteAddress: '203.0.113.9',
    });
    expect(res.statusCode).toBe(200);
    const line = built.cap.lines().find((l) => l.msg === 'request');
    expect(line).toMatchObject({ method: 'POST', route: '/api/boards/:key/chat', status: 200 });
    expect(typeof line?.durationMs).toBe('number');
    expect(typeof line?.requestId).toBe('string');
    expect(Object.keys(line ?? {}).sort()).toEqual(
      [
        'durationMs',
        'hostname',
        'level',
        'method',
        'msg',
        'pid',
        'requestId',
        'route',
        'status',
        'time',
      ].sort(),
    );
    const text = built.cap.text();
    for (const leak of [SECRET, PROMPT, 'querysecret', 'model response text', '203.0.113.9']) {
      expect(text).not.toContain(leak);
    }
  });

  it('redacts auth headers, set-cookie and secret-keyed fields in handler logs', async () => {
    const built = await buildApp();
    app = built.app;
    await app.inject({
      method: 'POST',
      url: '/api/boards/ABC/chat',
      headers: {
        authorization: `Bearer ${SECRET}`,
        cookie: `sid=${SECRET}`,
        'x-api-key': SECRET,
        'proxy-authorization': `Basic ${SECRET}`,
      },
      payload: {},
    });
    const lines = built.cap.lines();
    const reqHeaders = lines.find((l) => l.msg === 'handling')?.headers as Record<string, string>;
    for (const h of ['authorization', 'cookie', 'x-api-key', 'proxy-authorization']) {
      expect(reqHeaders[h]).toBe('[Redacted]');
    }
    const resLog = lines.find((l) => l.msg === 'responding');
    const resHeaders = (resLog?.response as { headers: Record<string, string> }).headers;
    expect(resHeaders['set-cookie']).toBe('[Redacted]');
    const auth = lines.find((l) => l.msg === 'handling')?.auth as Record<string, string>;
    expect(auth).toEqual({ token: '[Redacted]', password: '[Redacted]' });
    expect(built.cap.text()).not.toContain(SECRET);
  });

  it('logs unmatched routes without the raw URL', async () => {
    const built = await buildApp();
    app = built.app;
    const res = await app.inject({ method: 'GET', url: '/nope/secret-path?x=1' });
    expect(res.statusCode).toBe(404);
    const line = built.cap.lines().find((l) => l.msg === 'request');
    expect(line).toMatchObject({ route: 'unmatched', status: 404 });
    expect(built.cap.text()).not.toContain('secret-path');
  });

  it('keeps a 400 for a malformed body free of the body and query', async () => {
    const built = await buildApp();
    app = built.app;
    const res = await app.inject({
      method: 'POST',
      url: '/api/boards/ABC/chat?token=querysecret',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
      payload: `{"prompt": "${PROMPT}", oops`,
    });
    expect(res.statusCode).toBe(400);
    const line = built.cap.lines().find((l) => l.msg === 'request');
    expect(line).toMatchObject({ status: 400 });
    const text = built.cap.text();
    for (const leak of [SECRET, PROMPT, 'querysecret', 'oops']) {
      expect(text).not.toContain(leak);
    }
  });

  it('logs a thrown handler error as an error line without message, body or secrets', async () => {
    const built = await buildApp();
    app = built.app;
    const res = await app.inject({
      method: 'POST',
      url: '/api/boom?token=querysecret',
      headers: { authorization: `Bearer ${SECRET}`, cookie: `sid=${SECRET}` },
      payload: { prompt: PROMPT },
    });
    expect(res.statusCode).toBe(500);
    const lines = built.cap.lines();
    const errLine = lines.find((l) => l.level === 50);
    expect(errLine).toMatchObject({
      msg: 'request error',
      method: 'POST',
      route: '/api/boom',
      errorName: 'Error',
    });
    expect(lines.find((l) => l.msg === 'request')).toMatchObject({ status: 500 });
    const text = built.cap.text();
    for (const leak of [SECRET, PROMPT, 'querysecret', 'failed with']) {
      expect(text).not.toContain(leak);
    }
  });

  it('logs a client error (4xx) at warn with the error status, not at error', async () => {
    const built = await buildApp();
    app = built.app;
    const res = await app.inject({ url: '/api/teapot' });
    expect(res.statusCode).toBe(418);
    const lines = built.cap.lines();
    expect(lines.find((l) => l.msg === 'request error')).toMatchObject({
      level: 40,
      status: 418,
      route: '/api/teapot',
    });
    expect(lines.some((l) => l.level === 50)).toBe(false);
    expect(built.cap.text()).not.toContain(SECRET);
  });
});

describe('createLoggerOptions', () => {
  it('redacts every sensitive header name and secret-bearing keys', () => {
    const { paths } = createLoggerOptions('info').redact as { paths: string[] };
    for (const h of REDACTED_HEADERS) {
      expect(paths.some((p) => p.includes(`"${h}"`))).toBe(true);
    }
    expect(paths).toEqual(expect.arrayContaining(['*.secret', '*.password', '*.token']));
  });

  it('sets the level and optional stream', () => {
    const cap = capture();
    expect(createLoggerOptions('warn').level).toBe('warn');
    expect(createLoggerOptions('warn').stream).toBeUndefined();
    expect(createLoggerOptions('warn', cap.stream).stream).toBe(cap.stream);
  });
});

describe('printSetupCode', () => {
  it('writes the code line to the given output', () => {
    const cap = capture();
    printSetupCode('ABCD-2345', cap.stream);
    expect(cap.text()).toBe('Anson setup code: ABCD-2345 (open /setup)\n');
  });

  it('is independent of a silent logger', async () => {
    const logCap = capture();
    const app = Fastify(fastifyLoggingOptions('silent', logCap.stream));
    registerRequestLogging(app);
    app.get('/x', () => 'ok');
    await app.inject({ method: 'GET', url: '/x' });
    await app.close();
    const out = capture();
    printSetupCode('ABCD-2345', out.stream);
    expect(logCap.text()).toBe('');
    expect(out.text()).toContain('ABCD-2345');
  });
});
