import { Dispatcher } from 'undici';
import { clearRegisteredSecrets, redact, registerSecret } from '../security/redact.js';
import {
  contextOverflowReply,
  errorReply,
  rateLimitedReply,
  startFakeLlm,
  textReply,
} from '../../../test/support/fake-llm';
import type { FakeLlm, FakeLlmScript } from '../../../test/support/fake-llm';
import { createTestPki } from '../../../test/support/test-pki';
import { parseConfig } from '../config.js';
import {
  BACKOFF_CAP_MS,
  MIN_RETRY_DELAY_MS,
  RETRY_AFTER_CAP_MS,
  backoffDelayMs,
  createProviderHttpClient,
  parseRetryAfterMs,
} from './client.js';
import type {
  AttemptEvent,
  ProviderHttpDeps,
  ProviderRequest,
  ProviderStream,
  RetryPolicy,
} from './client.js';
import {
  MAX_BODY_PREFIX,
  MAX_ERROR_TEXT,
  findMentions,
  providerErrorText,
  classifyNetworkFailure,
  formatDuration,
  looksLikeContextOverflow,
} from './errors.js';
import type { ModelError } from './errors.js';
import {
  buildAgentOptions,
  createProviderTransport,
  loadCaCertificates,
  networkConfigFromConfig,
  networkConfigFromEnv,
} from './http.js';
import type { ProviderTransport } from './http.js';

const API_KEY = 'sk-live-0123456789abcdef-SECRET';

let fake: FakeLlm | undefined;
let transport: ProviderTransport | undefined;

afterEach(async () => {
  const f = fake;
  fake = undefined;
  await f?.stop();
  await transport?.close();
  transport = undefined;
  clearRegisteredSecrets();
  jest.restoreAllMocks();
});

async function start(scripts: FakeLlmScript[]): Promise<FakeLlm> {
  fake = await startFakeLlm({ scripts });
  return fake;
}

interface Harness {
  delays: number[];
  events: AttemptEvent[];
  client: ReturnType<typeof createProviderHttpClient>;
}

function harness(random = (): number => 0, extra: Partial<ProviderHttpDeps> = {}): Harness {
  const created = createProviderTransport({ caBundlePaths: [] });
  if (!created.ok) throw new Error(created.error.message);
  transport = created.value;
  const delays: number[] = [];
  const events: AttemptEvent[] = [];
  const client = createProviderHttpClient({
    transport: created.value,
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    random,
    observe: (event) => events.push(event),
    ...extra,
  });
  return { delays, events, client };
}

function request(extra: Partial<ProviderRequest> = {}, stream = false): ProviderRequest {
  if (!fake) throw new Error('fake not started');
  return {
    url: `${fake.baseUrl}/chat/completions`,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({
      model: 'fake-model',
      messages: [{ role: 'user', content: 'PRIVATE-PROMPT-TEXT hello' }],
      ...(stream ? { stream: true } : {}),
    }),
    ...extra,
  };
}

const policy = (maxRetries: number, timeoutMs = 5000): RetryPolicy => ({ maxRetries, timeoutMs });

function failure<T>(result: { ok: true; value: T } | { ok: false; error: ModelError }): ModelError {
  if (result.ok) throw new Error('expected a failure');
  return result.error;
}

async function drain(
  stream: ProviderStream,
): Promise<{ text: string; error: ModelError | undefined }> {
  const decoder = new TextDecoder();
  let text = '';
  for (;;) {
    const next = await stream.read();
    if (!next.ok) return { text, error: next.error };
    if (next.value === null) return { text, error: undefined };
    text += decoder.decode(next.value, { stream: true });
  }
}

describe('backoffDelayMs', () => {
  it('doubles from 500 ms and caps at 8000 ms', () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((n) => backoffDelayMs(n, () => 0))).toEqual([
      500, 1000, 2000, 4000, 8000, 8000, 8000,
    ]);
  });

  it('adds jitter below 250 ms before the cap', () => {
    expect(backoffDelayMs(0, () => 0.999)).toBe(500 + 249);
    expect(backoffDelayMs(3, () => 0.5)).toBe(4000 + 125);
    expect(backoffDelayMs(4, () => 0.999)).toBe(BACKOFF_CAP_MS);
  });
});

describe('parseRetryAfterMs', () => {
  const now = Date.parse('2026-12-23T10:00:00Z');

  it('reads seconds, including fractions', () => {
    expect(parseRetryAfterMs('2', now)).toBe(2000);
    expect(parseRetryAfterMs(' 1.5 ', now)).toBe(1500);
    expect(parseRetryAfterMs('0', now)).toBe(0);
  });

  it('reads an HTTP date relative to now, and a past date as 0', () => {
    expect(parseRetryAfterMs('Wed, 23 Dec 2026 10:00:07 GMT', now)).toBe(7000);
    expect(parseRetryAfterMs('Wed, 23 Dec 2026 09:00:00 GMT', now)).toBe(0);
  });

  it('caps at 30 seconds', () => {
    expect(parseRetryAfterMs('120', now)).toBe(RETRY_AFTER_CAP_MS);
    expect(parseRetryAfterMs('Thu, 24 Dec 2026 10:00:00 GMT', now)).toBe(RETRY_AFTER_CAP_MS);
  });

  it('ignores absent and invalid values', () => {
    expect(parseRetryAfterMs(null, now)).toBeUndefined();
    expect(parseRetryAfterMs('', now)).toBeUndefined();
    expect(parseRetryAfterMs('soon', now)).toBeUndefined();
  });
});

describe('send: success and retries', () => {
  it('returns the reply on the first attempt without waiting', async () => {
    await start([{ reply: textReply('hello there') }]);
    const h = harness();
    const result = await h.client.send(request(), policy(3));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.status).toBe(200);
    expect(result.value.attempts).toBe(1);
    expect(JSON.parse(result.value.text)).toMatchObject({
      choices: [{ message: { content: 'hello there' } }],
    });
    expect(h.delays).toEqual([]);
    expect(fake?.requests[0]?.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it('retries a 503 with exponential backoff, then succeeds', async () => {
    await start([{ reply: [errorReply(503), errorReply(500), textReply('ok')] }]);
    const h = harness();
    const result = await h.client.send(request(), policy(3));
    expect(result.ok && result.value.attempts).toBe(3);
    expect(h.delays).toEqual([500, 1000]);
    expect(h.events.map((e) => [e.outcome, e.status])).toEqual([
      ['retry', 503],
      ['retry', 500],
      ['success', undefined],
    ]);
    expect(fake?.requests).toHaveLength(3);
  });

  it('retries a 408', async () => {
    await start([{ reply: [errorReply(408), textReply('ok')] }]);
    const h = harness();
    expect((await h.client.send(request(), policy(2))).ok).toBe(true);
    expect(h.delays).toEqual([500]);
  });

  it('waits for Retry-After seconds on a 429 instead of the backoff', async () => {
    await start([{ reply: [rateLimitedReply(2), textReply('ok')] }]);
    const h = harness();
    expect((await h.client.send(request(), policy(2))).ok).toBe(true);
    expect(h.delays).toEqual([2000]);
  });

  it('caps Retry-After at 30 seconds', async () => {
    await start([{ reply: [rateLimitedReply(600), textReply('ok')] }]);
    const h = harness();
    expect((await h.client.send(request(), policy(2))).ok).toBe(true);
    expect(h.delays).toEqual([30_000]);
  });

  it('honours a Retry-After HTTP date', async () => {
    await start([{ reply: [rateLimitedReply('Wed, 23 Dec 2026 10:00:07 GMT'), textReply('ok')] }]);
    const created = createProviderTransport({ caBundlePaths: [] });
    if (!created.ok) throw new Error('transport');
    transport = created.value;
    const delays: number[] = [];
    const client = createProviderHttpClient({
      transport: created.value,
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
      now: () => Date.parse('2026-12-23T10:00:00Z'),
    });
    expect((await client.send(request(), policy(2))).ok).toBe(true);
    expect(delays).toEqual([7000]);
  });

  it('stops after max_retries and reports the last status with the attempt count', async () => {
    await start([{ reply: errorReply(503, { message: 'overloaded' }) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(2)));
    expect(error).toMatchObject({ code: 'provider_error', status: 503, attempts: 3 });
    expect(error.bodyPrefix).toContain('overloaded');
    expect(fake?.requests).toHaveLength(3);
    expect(h.delays).toEqual([500, 1000]);
  });

  it('does not retry when max_retries is 0', async () => {
    await start([{ reply: errorReply(500) }]);
    const h = harness();
    expect(failure(await h.client.send(request(), policy(0))).attempts).toBe(1);
    expect(h.delays).toEqual([]);
  });

  it('retries a connection that dies mid-reply', async () => {
    await start([{ reply: [{ text: 'cut', disconnectAfter: 0 }, textReply('whole')] }]);
    const h = harness();
    const result = await h.client.send(request(), policy(2));
    expect(result.ok && result.value.attempts).toBe(2);
    expect(h.delays).toEqual([500]);
  });

  it('retries a refused connection and then reports provider_error', async () => {
    const dead = await startFakeLlm();
    const url = `${dead.baseUrl}/chat/completions`;
    await dead.stop();
    const h = harness();
    const error = failure(await h.client.send({ url, headers: {}, body: '{}' }, policy(2)));
    expect(error.code).toBe('provider_error');
    expect(error.message).toMatch(/Could not reach the provider/);
    expect(error.attempts).toBe(3);
    expect(h.delays).toEqual([500, 1000]);
  });
});

describe('send: failures that are not retried', () => {
  it.each([400, 404, 409, 422])(
    'fails at once on %i with a bounded redacted prefix',
    async (status) => {
      await start([{ reply: errorReply(status, { message: 'nope '.repeat(200) }) }]);
      const h = harness();
      const error = failure(await h.client.send(request(), policy(3)));
      expect(error).toMatchObject({ code: 'provider_error', status, attempts: 1 });
      expect(error.bodyPrefix?.length).toBe(MAX_BODY_PREFIX);
      expect(fake?.requests).toHaveLength(1);
      expect(h.delays).toEqual([]);
    },
  );

  it.each([401, 403])('maps %i to provider_auth', async (status) => {
    await start([{ reply: errorReply(status) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(3)));
    expect(error).toMatchObject({ code: 'provider_auth', status });
    expect(fake?.requests).toHaveLength(1);
  });

  it('maps a context-length 400 to provider_context_overflow', async () => {
    await start([{ reply: contextOverflowReply(4096, 6000) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(3)));
    expect(error).toMatchObject({ code: 'provider_context_overflow', status: 400 });
    expect(fake?.requests).toHaveLength(1);
  });

  it('treats an ordinary 400 as provider_error', async () => {
    await start([{ reply: errorReply(400, { message: 'unknown field foo' }) }]);
    const h = harness();
    expect(failure(await h.client.send(request(), policy(3))).code).toBe('provider_error');
  });

  it('lists which requested words an error body mentions', async () => {
    await start([
      { reply: errorReply(400, { message: "Unsupported parameter: 'reasoning_effort'" }) },
    ]);
    const h = harness();
    const error = failure(
      await h.client.send(
        request({ bodyMentions: ['reasoning_effort', 'response_format'] }),
        policy(0),
      ),
    );
    expect(error.mentions).toEqual(['reasoning_effort']);
  });

  it('does not follow a redirect and does not retry it', async () => {
    await start([{ reply: errorReply(307, { body: '' }) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(3)));
    expect(error.code).toBe('provider_error');
    expect(error.message).toMatch(/redirect/);
    expect(fake?.requests).toHaveLength(1);
  });

  it('reports an invalid URL without retrying', async () => {
    await start([]);
    const h = harness();
    const error = failure(
      await h.client.send({ url: 'not a url', headers: {}, body: '{}' }, policy(3)),
    );
    expect(error.code).toBe('provider_error');
    expect(h.delays).toEqual([]);
  });
});

describe('send: timeouts and cancellation', () => {
  it('ends a slow reply with provider_timeout and does not retry it', async () => {
    await start([{ reply: { text: 'late', delayMs: 3000 } }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(3, 150)));
    expect(error).toMatchObject({ code: 'provider_timeout', attempts: 1 });
    expect(fake?.requests).toHaveLength(1);
    expect(h.delays).toEqual([]);
  });

  it('ends a server that never answers with provider_timeout', async () => {
    await start([{ reply: { hang: true } }]);
    const h = harness();
    expect(failure(await h.client.send(request(), policy(1, 150))).code).toBe('provider_timeout');
  });

  it('reports a caller abort as a cancelled provider_error, not a timeout', async () => {
    await start([{ reply: { hang: true } }]);
    const h = harness();
    const controller = new AbortController();
    const pending = h.client.send(request({ signal: controller.signal }), policy(3, 5000));
    setTimeout(() => controller.abort(), 50);
    const error = failure(await pending);
    expect(error).toMatchObject({ code: 'provider_error', cancelled: true });
    expect(fake?.requests).toHaveLength(1);
  });

  it('does not start a request when the signal is already aborted', async () => {
    await start([{ reply: textReply('x') }]);
    const h = harness();
    const controller = new AbortController();
    controller.abort();
    const error = failure(await h.client.send(request({ signal: controller.signal }), policy(3)));
    expect(error.cancelled).toBe(true);
    expect(fake?.requests).toHaveLength(0);
  });
});

describe('stream', () => {
  it('delivers the chunks of an SSE reply', async () => {
    await start([{ reply: textReply('streamed text') }]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(2));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.headers.get('content-type')).toContain('event-stream');
    const { text, error } = await drain(result.value);
    expect(error).toBeUndefined();
    expect(text).toContain('data: [DONE]');
    expect(text).toContain('"stre"');
  });

  it('retries a failure before the first byte', async () => {
    await start([
      { reply: [errorReply(503), { text: 'x', disconnectAfter: 0 }, textReply('finally')] },
    ]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(3));
    expect(result.ok && result.value.attempts).toBe(3);
    expect(h.delays).toEqual([500, 1000]);
    if (result.ok) expect((await drain(result.value)).text).toContain('[DONE]');
  });

  it('does not retry after bytes reached the caller', async () => {
    await start([
      { reply: [{ text: 'a long enough text', disconnectAfter: 2 }, textReply('again')] },
    ]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(3));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { text, error } = await drain(result.value);
    expect(text.length).toBeGreaterThan(0);
    expect(error?.code).toBe('provider_error');
    expect(fake?.requests).toHaveLength(1);
    expect(h.delays).toEqual([]);
  });

  it('applies the retry rules to error statuses before the stream starts', async () => {
    await start([{ reply: errorReply(401) }]);
    const h = harness();
    const error = failure(await h.client.stream(request({}, true), policy(3)));
    expect(error).toMatchObject({ code: 'provider_auth', status: 401 });
    expect(fake?.requests).toHaveLength(1);
  });

  it('resets the idle timeout on every chunk', async () => {
    // About 30 frames, 40 ms apart: the whole reply takes longer than the 1 s idle limit, yet no
    // gap comes near it, so only a reset per chunk lets it finish (and a stall of a few hundred
    // milliseconds on a loaded runner does not fail it).
    await start([{ reply: { text: 'x'.repeat(120), chunkSize: 4, chunkDelayMs: 40 } }]);
    const h = harness();
    const started = Date.now();
    const result = await h.client.stream(request({}, true), policy(0, 1000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { error } = await drain(result.value);
    expect(error).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThan(1000);
  });

  it('ends a stream that goes quiet with provider_timeout after the first chunk', async () => {
    await start([{ reply: { text: 'x'.repeat(40), chunkSize: 4, chunkDelayMs: 3000 } }]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(3, 150));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { text, error } = await drain(result.value);
    expect(text.length).toBeGreaterThan(0);
    expect(error?.code).toBe('provider_timeout');
    expect(fake?.requests).toHaveLength(1);
  });

  it('times out when nothing arrives at all, without retrying', async () => {
    await start([{ reply: { hang: true } }]);
    const h = harness();
    const error = failure(await h.client.stream(request({}, true), policy(3, 150)));
    expect(error.code).toBe('provider_timeout');
    expect(fake?.requests).toHaveLength(1);
  });

  it('does not run the idle timer while the caller is not reading', async () => {
    await start([{ reply: textReply('some text') }]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(0, 100));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect((await drain(result.value)).error).toBeUndefined();
  });

  it('cancel stops the request and later reads return the end', async () => {
    await start([{ reply: { text: 'x'.repeat(40), chunkSize: 4, chunkDelayMs: 3000 } }]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(0, 5000));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    await result.value.cancel();
    await result.value.cancel();
    // The first chunk was buffered before cancel(): it must not come out afterwards.
    expect(await result.value.read()).toEqual({ ok: true, value: null });
    expect(await result.value.read()).toEqual({ ok: true, value: null });
  });
});

describe('redaction', () => {
  const PROMPT = 'PRIVATE-PROMPT-TEXT';
  const BODY_SECRET = 'body-secret-ZXCVBNM-1234';
  const EXTRA_SECRET = 'extra-header-value-QWERTY-9876';

  function expectClean(values: unknown[], secrets: string[]): void {
    const text = JSON.stringify(values);
    for (const secret of secrets) expect(text).not.toContain(secret);
  }

  it('masks the API key, header values and secrets echoed in an error body', async () => {
    const echoed = [
      `invalid key ${API_KEY}`,
      `Authorization: Bearer ${API_KEY}`,
      `x-api-key: ${BODY_SECRET}`,
      `custom ${EXTRA_SECRET}`,
    ].join(' | ');
    await start([{ reply: errorReply(500, { message: echoed }) }]);
    const h = harness();
    const stdout = jest.spyOn(process.stdout, 'write');
    const stderr = jest.spyOn(process.stderr, 'write');
    const error = failure(
      await h.client.send(
        request({
          headers: {
            authorization: `Bearer ${API_KEY}`,
            'x-api-key': BODY_SECRET,
            'x-custom': EXTRA_SECRET,
          },
          secrets: [EXTRA_SECRET],
        }),
        policy(1),
      ),
    );
    expect(error.bodyPrefix).toContain('[redacted]');
    const written = [...stdout.mock.calls, ...stderr.mock.calls];
    expectClean([error, h.events, written], [API_KEY, BODY_SECRET, EXTRA_SECRET]);
    // The prompt is in the request only, never in an error or an event.
    expectClean([error, h.events, written], [PROMPT]);
  });

  it('masks a secret that straddles the 300-character cut of the prefix', async () => {
    const filler = 'a'.repeat(MAX_BODY_PREFIX - 10);
    await start([{ reply: errorReply(502, { message: `${filler}${API_KEY}` }) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(0)));
    expect(error.bodyPrefix?.length).toBeLessThanOrEqual(MAX_BODY_PREFIX);
    expect(error.bodyPrefix).not.toContain(API_KEY.slice(0, 8));
    expectClean([error], [API_KEY]);
  });

  it('masks secrets in a mid-stream failure and in a stream error status', async () => {
    await start([{ reply: errorReply(502, { message: `upstream said ${API_KEY}` }) }]);
    const h = harness();
    const error = failure(await h.client.stream(request({}, true), policy(0)));
    expectClean([error, h.events], [API_KEY]);
  });

  it('keeps a registered key out of messages only while the request runs', async () => {
    await start([{ reply: textReply('x') }]);
    const h = harness();
    await h.client.send(request(), policy(0));
    // After the call the secret is no longer registered, so unrelated text is untouched.
    expect(redact(`plain ${API_KEY}`)).toContain(API_KEY);
  });

  it('never puts the prompt, the reply or the key in a success observation', async () => {
    await start([{ reply: textReply('MODEL-RESPONSE-TEXT') }]);
    const h = harness();
    const result = await h.client.send(request(), policy(0));
    expect(result.ok).toBe(true);
    expectClean([h.events], [PROMPT, 'MODEL-RESPONSE-TEXT', API_KEY]);
  });
});

describe('network configuration', () => {
  it('reads proxy variables and CA paths from the environment', () => {
    const net = networkConfigFromEnv({
      HTTPS_PROXY: 'http://proxy:3128',
      http_proxy: 'http://lower:3128',
      NO_PROXY: 'localhost,.internal',
      ANSON_CA_BUNDLE: '/etc/anson/ca.pem',
      NODE_EXTRA_CA_CERTS: '/etc/other/ca.pem',
    });
    expect(net).toEqual({
      httpsProxy: 'http://proxy:3128',
      httpProxy: 'http://lower:3128',
      noProxy: 'localhost,.internal',
      caBundlePaths: ['/etc/anson/ca.pem', '/etc/other/ca.pem'],
    });
  });

  it('treats empty values as unset and drops duplicate CA paths', () => {
    const net = networkConfigFromEnv({
      HTTPS_PROXY: '',
      ANSON_CA_BUNDLE: '/a.pem',
      NODE_EXTRA_CA_CERTS: '/a.pem',
    });
    expect(net).toEqual({ caBundlePaths: ['/a.pem'] });
  });

  it('reads the parsed server config, revealing the proxy secrets', () => {
    const parsed = parseConfig({
      HTTPS_PROXY: 'http://user:pw@proxy:3128',
      NO_PROXY: 'db',
      ANSON_CA_BUNDLE: '/ca.pem',
    });
    if (!parsed.ok) throw parsed.error;
    expect(networkConfigFromConfig(parsed.value, { NODE_EXTRA_CA_CERTS: '/extra.pem' })).toEqual({
      httpsProxy: 'http://user:pw@proxy:3128',
      noProxy: 'db',
      caBundlePaths: ['/ca.pem', '/extra.pem'],
    });
  });

  it('adds the extra CAs to the default ones', () => {
    const pem = createTestPki().caCertPem.trim();
    const loaded = loadCaCertificates(['x.pem'], () => `junk\n${pem}\n${pem}\n`);
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.value.filter((c) => c === pem)).toHaveLength(2);
    expect(loaded.value.length).toBeGreaterThan(50);
  });

  it('reports an unreadable or certificate-less bundle as provider_error', () => {
    const missing = loadCaCertificates(['gone.pem'], () => {
      throw new Error('ENOENT');
    });
    expect(failure(missing)).toMatchObject({ code: 'provider_error' });
    const empty = loadCaCertificates(['empty.pem'], () => 'no certificates here');
    expect(failure(empty).message).toMatch(/no PEM certificate/);
    const created = createProviderTransport({ caBundlePaths: ['gone.pem'] }, () => {
      throw new Error('ENOENT');
    });
    expect(created.ok).toBe(false);
  });
});

describe('providerErrorText and findMentions', () => {
  it.each([
    [
      'an OpenAI-style error',
      '{"error":{"message":"M","param":"P","code":"C","type":"T"}}',
      ['M', 'P', 'C', 'T'],
    ],
    ['an error string (Ollama)', '{"error":"model not found"}', ['model not found']],
    ['top-level fields', '{"message":"msg","detail":"det","code":"cd"}', ['msg', 'det', 'cd']],
    [
      'a validation list',
      '{"detail":[{"loc":["body","reasoning_effort"],"msg":"extra inputs","type":"extra_forbidden"}]}',
      ['body.reasoning_effort', 'extra inputs', 'extra_forbidden'],
    ],
  ])('%s', (_name, body, expected) => {
    const text = providerErrorText(body);
    for (const part of expected) expect(text).toContain(part);
  });

  it('ignores everything outside the error fields, such as an echoed request', () => {
    const body = JSON.stringify({
      error: { message: 'bad' },
      request: { prompt: 'reasoning_effort' },
    });
    expect(providerErrorText(body)).toBe('bad');
    expect(findMentions(body, ['reasoning_effort'])).toEqual([]);
    expect(findMentions('{"unrelated":"reasoning_effort"}', ['reasoning_effort'])).toEqual([]);
  });

  describe('metadata.raw of a gateway', () => {
    const wrap = (raw: unknown, where: 'error' | 'top' = 'error'): string =>
      JSON.stringify(
        where === 'error'
          ? { error: { message: 'Provider returned error', metadata: { raw } } }
          : { message: 'Provider returned error', metadata: { raw } },
      );

    it('reads a JSON string one level deep, an object, and plain text', () => {
      expect(
        providerErrorText(wrap(JSON.stringify({ error: { message: 'inner one', code: 'c1' } }))),
      ).toContain('inner one');
      expect(providerErrorText(wrap({ error: 'inner two' }))).toContain('inner two');
      expect(providerErrorText(wrap('inner three, plain'))).toContain('inner three, plain');
      expect(providerErrorText(wrap('inner four', 'top'))).toContain('inner four');
    });

    it('stops one level down and ignores fields that are not error fields', () => {
      const deep = JSON.stringify({ message: 'level one', metadata: { raw: 'level two text' } });
      const text = providerErrorText(wrap(deep));
      expect(text).toContain('level one');
      expect(text).not.toContain('level two text');
      const echo = providerErrorText(
        wrap(JSON.stringify({ request: 'secret echo', messages: ['x'] })),
      );
      expect(echo).toBe('Provider returned error');
    });

    it('keeps the 4 KiB cap', () => {
      expect(providerErrorText(wrap('z'.repeat(100_000)))).toHaveLength(MAX_ERROR_TEXT);
    });
  });

  it('uses a body that is not JSON as it is, and bounds the text', () => {
    expect(findMentions('plain: Unknown parameter reasoning_effort', ['reasoning_effort'])).toEqual(
      ['reasoning_effort'],
    );
    expect(providerErrorText('x'.repeat(100_000))).toHaveLength(MAX_ERROR_TEXT);
    expect(
      providerErrorText(JSON.stringify({ error: { message: 'y'.repeat(100_000) } })),
    ).toHaveLength(MAX_ERROR_TEXT);
  });
});

describe('classifyNetworkFailure', () => {
  function fetchFailed(code: string, message: string): TypeError {
    const cause = Object.assign(new Error(message), { code });
    return new TypeError('fetch failed', { cause });
  }

  it.each([
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
  ])('treats %s as a trust problem that a retry cannot fix', (code) => {
    const failure = classifyNetworkFailure(fetchFailed(code, 'x'));
    expect(failure.retryable).toBe(false);
    expect(failure.error).toMatchObject({ code: 'provider_error' });
    expect(failure.error.message).toContain('ANSON_CA_BUNDLE');
  });

  it('treats UND_ERR_ABORTED in the cause chain as a non-retryable proxy refusal, whatever undici says', () => {
    const inner = Object.assign(new Error('some reworded refusal'), { code: 'UND_ERR_ABORTED' });
    const outer = new TypeError('fetch failed', { cause: new Error('wrapper', { cause: inner }) });
    const result = classifyNetworkFailure(outer);
    expect(result.retryable).toBe(false);
    expect(result.error.code).toBe('provider_error');
    expect(result.error.message).toMatch(/HTTPS_PROXY/);
    expect(result.error.message).not.toMatch(/cancel|abort/i);
  });

  it('keeps the specific proxy wording when undici still says it', () => {
    const cause = Object.assign(new Error('Proxy response (407) !== 200 when HTTP Tunneling'), {
      code: 'UND_ERR_ABORTED',
    });
    const result = classifyNetworkFailure(new TypeError('fetch failed', { cause }));
    expect(result.error.message).toMatch(/407/);
  });

  it.each(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_SOCKET', 'ETIMEDOUT'])(
    'retries %s',
    (code) => {
      const failure = classifyNetworkFailure(fetchFailed(code, 'boom'));
      expect(failure.retryable).toBe(true);
      expect(failure.error.message).toContain(code);
    },
  );

  it('redacts registered secrets that appear in the cause message', () => {
    const unregister = registerSecret('hunter2-proxy-password');
    const failure = classifyNetworkFailure(
      fetchFailed('ECONNREFUSED', 'connect to http://u:hunter2-proxy-password@proxy failed'),
    );
    unregister();
    expect(failure.error.message).not.toContain('hunter2-proxy-password');
  });
});

describe('redaction of custom auth headers (every header value is registered)', () => {
  const KEY = 'raw-custom-key-ABCDEF0123456789';

  it.each([
    ['X-Auth-Token', KEY],
    ['x-auth-token', KEY],
    ['X-Custom-AUTH', KEY],
    ['api-key', KEY],
    ['X-Auth-Token', `Token ${KEY}`],
    ['x-vendor-auth', `Custom-Scheme ${KEY}`],
  ])('masks the key sent as %s: %s', async (name, value) => {
    const key = value.split(' ').pop() ?? value;
    await start([{ reply: errorReply(500, { message: `echo key=${key} and header=${value}` }) }]);
    const h = harness();
    const stdout = jest.spyOn(process.stdout, 'write');
    const error = failure(
      await h.client.send(
        request({ headers: { 'content-type': 'application/json', [name]: value } }),
        policy(1),
      ),
    );
    expect(error.bodyPrefix).toContain('[redacted]');
    expect(JSON.stringify([error, h.events, stdout.mock.calls])).not.toContain(key);
    expect(error.message).not.toContain(key);
  });

  it('masks the key of a failed stream start and a mid-stream error', async () => {
    await start([{ reply: errorReply(502, { message: `bad ${KEY}` }) }]);
    const h = harness();
    const error = failure(
      await h.client.stream(request({ headers: { 'x-auth-token': KEY } }, true), policy(0)),
    );
    expect(JSON.stringify(error)).not.toContain(KEY);
  });

  it('leaves the non-secret headers alone', async () => {
    await start([{ reply: errorReply(500, { message: 'content-type application/json failed' }) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(0)));
    expect(error.bodyPrefix).toContain('application/json');
  });
});

describe('which header values are registered', () => {
  async function bodyPrefixFor(headers: Record<string, string>, echo: string): Promise<string> {
    await start([{ reply: errorReply(400, { message: `echo: ${echo}` }) }]);
    const h = harness();
    const error = failure(
      await h.client.send(
        request({ headers: { 'content-type': 'application/json', ...headers } }),
        policy(0),
      ),
    );
    return error.bodyPrefix ?? '';
  }

  it.each([
    [{ 'anthropic-version': '2023-06-01' }, '2023-06-01'],
    [{ 'openai-beta': 'assistants=v2' }, 'assistants=v2'],
    [{ 'x-feature': 'true' }, 'true'],
    [{ 'x-count': '1234567890' }, '1234567890'],
    [{ 'x-date': '2024-01-31' }, '2024-01-31'],
    [{ 'x-short': 'abc1234' }, 'abc1234'],
  ])('leaves a trivial or deny-listed value readable: %j', async (headers, echo) => {
    expect(await bodyPrefixFor(headers, echo)).toContain(echo);
  });

  it.each([
    [{ 'x-vendor-key': 'abc1234' }, 'abc1234'],
    [{ 'X-Auth-Token': 'true' }, 'true'],
    [{ 'x-session-id': 'short' }, 'short'],
    [{ 'x-vendor-ref': 'long-enough-value-0123' }, 'long-enough-value-0123'],
    [{ 'x-vendor-auth': 'Scheme raw-key-ABCDEF0123' }, 'raw-key-ABCDEF0123'],
    [{ 'x-vendor-ref': '123456789012' }, '123456789012'],
    [{ 'x-vendor-ref': '98765432109876543210' }, '98765432109876543210'],
  ])('still masks secrets: %j', async (headers, echo) => {
    const prefix = await bodyPrefixFor(headers, echo);
    expect(prefix).not.toContain(echo);
    expect(prefix).toContain('[redacted]');
  });
});

describe('timeouts of the transport', () => {
  it("switches undici's own 300 s header and body timers off", () => {
    const options = buildAgentOptions({ caBundlePaths: [] });
    expect(options.headersTimeout).toBe(0);
    expect(options.bodyTimeout).toBe(0);
    expect(options.httpsProxy).toBe('');
  });

  it('maps an undici header or body timeout to provider_timeout without a retry', () => {
    for (const code of ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']) {
      const cause = Object.assign(new Error('timeout'), { code });
      const failure = classifyNetworkFailure(new TypeError('fetch failed', { cause }));
      expect(failure.error.code).toBe('provider_timeout');
      expect(failure.retryable).toBe(false);
    }
  });

  it('keeps a connect timeout a retryable connection failure', () => {
    const cause = Object.assign(new Error('Connect Timeout Error'), {
      code: 'UND_ERR_CONNECT_TIMEOUT',
    });
    const failure = classifyNetworkFailure(new TypeError('fetch failed', { cause }));
    expect(failure.error.code).toBe('provider_error');
    expect(failure.retryable).toBe(true);
  });

  it('really waits longer than undici would with a short configured timeout (own timer decides)', async () => {
    await start([{ reply: { text: 'x', delayMs: 300 } }]);
    const h = harness();
    const result = await h.client.send(request(), policy(0, 2000));
    expect(result.ok).toBe(true);
  });
});

describe('failure classification details', () => {
  it('reports an unsendable header value as a non-retried provider_error without echoing it', async () => {
    await start([{ reply: textReply('x') }]);
    const h = harness();
    const bad = 'Bearer sk-bad\u201dkey-HEADER-VALUE';
    const error = failure(
      await h.client.send(request({ headers: { authorization: bad } }), policy(3)),
    );
    expect(error.code).toBe('provider_error');
    expect(error.message).toMatch(/could not be built/);
    expect(JSON.stringify(error)).not.toContain('HEADER-VALUE');
    expect(h.delays).toEqual([]);
    expect(fake?.requests).toHaveLength(0);
  });

  it('gives a wrong-scheme TLS error its own message, without the CA advice', async () => {
    await start([{ reply: textReply('x') }]);
    const h = harness();
    const error = failure(
      await h.client.send(
        { ...request(), url: `https://127.0.0.1:${fake?.port}/v1/chat/completions` },
        policy(2),
      ),
    );
    expect(error.code).toBe('provider_error');
    expect(error.message).toMatch(/TLS handshake .* failed/);
    expect(error.message).not.toContain('ANSON_CA_BUNDLE');
    expect(error.attempts).toBe(1);
  });

  it('ignores a throwing observe hook', async () => {
    await start([{ reply: [errorReply(503), textReply('ok')] }]);
    const h = harness(undefined, {
      observe: () => {
        throw new Error('observer boom');
      },
    });
    expect((await h.client.send(request(), policy(2))).ok).toBe(true);
    const s = await h.client.stream(request({}, true), policy(0));
    expect(s.ok || s.error.code).toBeTruthy();
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, -3])(
    'treats maxRetries %p as bounded',
    async (n) => {
      await start([{ reply: errorReply(503) }]);
      const h = harness();
      const error = failure(await h.client.send(request(), policy(n)));
      expect(error.attempts).toBeLessThanOrEqual(1);
    },
  );

  it('caps maxRetries at 10', async () => {
    await start([{ reply: errorReply(503) }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(50)));
    expect(error.attempts).toBe(11);
  });

  it('waits at least the minimum for Retry-After: 0', async () => {
    await start([{ reply: [rateLimitedReply(0), textReply('ok')] }]);
    const h = harness();
    expect((await h.client.send(request(), policy(1))).ok).toBe(true);
    expect(h.delays).toEqual([MIN_RETRY_DELAY_MS]);
  });

  it('does not retry a 5xx that says the prompt does not fit', async () => {
    await start([
      { reply: errorReply(500, { message: 'prompt too long; exceeded max context length: 4096' }) },
    ]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(3)));
    expect(error).toMatchObject({ code: 'provider_context_overflow', status: 500, attempts: 1 });
    expect(h.delays).toEqual([]);
  });

  it('drains a redirect and does not retry it', async () => {
    await start([{ reply: errorReply(302, { body: 'moved elsewhere' }) }]);
    const h = harness();
    expect(failure(await h.client.send(request(), policy(3))).message).toMatch(/redirect/);
  });
});

describe('throttling is not overflow', () => {
  it.each([
    [
      429,
      'Request too large for gpt-4 in organization org-x on tokens per min (TPM): Limit 10000, Requested 12000.',
    ],
    [429, 'Too many tokens in the current window'],
    [400, 'Rate limit reached: too many tokens per minute'],
    [502, 'upstream: too many tokens per minute'],
    [400, 'Request too large: quota exceeded for input tokens per day'],
    [408, 'prompt is too long to process in time'],
  ])('is not overflow: %i %s', (status, body) => {
    expect(looksLikeContextOverflow(status, body)).toBe(false);
  });

  it('retries a 429 TPM reply instead of reporting overflow', async () => {
    await start([
      {
        reply: [
          errorReply(429, {
            message:
              'Request too large for model on tokens per min (TPM): Limit 10000, Requested 12000',
          }),
          textReply('ok'),
        ],
      },
    ]);
    const h = harness();
    const result = await h.client.send(request(), policy(2));
    expect(result.ok && result.value.attempts).toBe(2);
    expect(h.delays).toHaveLength(1);
  });

  it('reports a 400 "too many tokens per minute" as provider_error', async () => {
    await start([
      { reply: errorReply(400, { message: 'Rate limit reached: too many tokens per minute' }) },
    ]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(2)));
    expect(error).toMatchObject({ code: 'provider_error', status: 400, attempts: 1 });
  });

  it('retries a 502 "too many tokens per minute" as a 5xx', async () => {
    await start([
      { reply: [errorReply(502, { message: 'too many tokens per minute' }), textReply('ok')] },
    ]);
    const h = harness();
    const result = await h.client.send(request(), policy(2));
    expect(result.ok && result.value.attempts).toBe(2);
  });
});

describe('context overflow wording', () => {
  it.each([
    [
      400,
      "This model's maximum context length is 4096 tokens. However, your messages resulted in 5000",
    ],
    [400, 'The input token count (150000) exceeds the maximum number of tokens allowed (131072).'],
    [400, 'Context size has been exceeded.'],
    [
      400,
      'Trying to keep the first 5000 tokens when context overflows. Try a bigger context length',
    ],
    [500, 'prompt too long; exceeded max context length'],
    [500, 'the request exceeds the available context size, try increasing it'],
    [400, 'prompt is too long: 220000 tokens > 200000 maximum'],
    [400, "Input length (9000) exceeds model's maximum context length (8192)"],
    [413, 'Request too large: reduce the length of the messages'],
    [422, 'context_length_exceeded'],
  ])('detects status %i: %s', (status, body) => {
    expect(looksLikeContextOverflow(status, body)).toBe(true);
  });

  it.each([
    [400, 'max_tokens is too large: 100000. This model supports at most 4096 completion tokens'],
    [400, 'unknown field foo'],
    [500, 'internal server error'],
    [200, 'context_length_exceeded'],
  ])('does not detect status %i: %s', (status, body) => {
    expect(looksLikeContextOverflow(status, body)).toBe(false);
  });
});

describe('reply size cap', () => {
  it('fails a non-streaming reply above the cap with provider_bad_output', async () => {
    await start([{ reply: textReply('y'.repeat(2000)) }]);
    const h = harness(undefined, { maxReplyBytes: 500 });
    const error = failure(await h.client.send(request(), policy(2)));
    expect(error.code).toBe('provider_bad_output');
    expect(fake?.requests).toHaveLength(1);
  });

  it('ends a stream that runs past the cap with provider_bad_output', async () => {
    await start([{ reply: { text: 'y'.repeat(4000), chunkSize: 100, chunkDelayMs: 20 } }]);
    const h = harness(undefined, { maxReplyBytes: 1000 });
    const result = await h.client.stream(request({}, true), policy(0));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { text, error } = await drain(result.value);
    expect(error?.code).toBe('provider_bad_output');
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  it('refuses a first chunk above the cap without retrying', async () => {
    await start([{ reply: textReply('y'.repeat(4000), { chunkSize: 4000 }) }]);
    const h = harness(undefined, { maxReplyBytes: 500 });
    const error = failure(await h.client.stream(request({}, true), policy(2)));
    expect(error.code).toBe('provider_bad_output');
    expect(fake?.requests).toHaveLength(1);
  });
});

describe('stream secrets', () => {
  it('releases them when the request signal aborts, even if nobody reads again', async () => {
    const KEY = 'abandoned-stream-key-0123456789';
    await start([{ reply: { text: 'x'.repeat(40), chunkSize: 4, chunkDelayMs: 3000 } }]);
    const h = harness();
    const controller = new AbortController();
    const result = await h.client.stream(
      request({ headers: { 'x-auth-token': KEY }, signal: controller.signal }, true),
      policy(0, 5000),
    );
    expect(result.ok).toBe(true);
    expect(redact(`k ${KEY}`)).not.toContain(KEY);
    controller.abort();
    expect(redact(`k ${KEY}`)).toContain(KEY);
  });

  it('releases them on cancel and at the end of the stream', async () => {
    const KEY = 'cancelled-stream-key-0123456789';
    await start([{ reply: textReply('some text') }]);
    const h = harness();
    const first = await h.client.stream(
      request({ headers: { 'x-auth-token': KEY } }, true),
      policy(0),
    );
    if (!first.ok) throw new Error('stream');
    expect(redact(KEY)).not.toContain(KEY);
    await first.value.cancel();
    expect(redact(KEY)).toContain(KEY);
    const second = await h.client.stream(
      request({ headers: { 'x-auth-token': KEY } }, true),
      policy(0),
    );
    if (!second.ok) throw new Error('stream');
    await drain(second.value);
    expect(redact(KEY)).toContain(KEY);
  });
});

describe('UND_ERR_ABORTED through the client', () => {
  /** A transport whose dispatcher fails every request the way undici does when a tunnel is refused. */
  function abortingTransport(calls: { count: number }): ProviderTransport {
    const dispatcher = new Dispatcher();
    dispatcher.dispatch = (_options, handler) => {
      calls.count++;
      const error = Object.assign(new Error('reworded undici text'), { code: 'UND_ERR_ABORTED' });
      const h = handler as {
        onError?: (e: Error) => void;
        onResponseError?: (...a: unknown[]) => void;
      };
      queueMicrotask(() => {
        if (h.onResponseError) h.onResponseError(undefined, error);
        else h.onError?.(error);
      });
      return true;
    };
    return { dispatcher, close: () => Promise.resolve() };
  }

  it('is a non-retryable proxy refusal when the caller did not abort', async () => {
    const calls = { count: 0 };
    const client = createProviderHttpClient({
      transport: abortingTransport(calls),
      sleep: () => Promise.resolve(),
    });
    const error = failure(
      await client.send(
        { url: 'http://127.0.0.1:8080/v1/x', headers: { 'content-type': 'application/json' } },
        policy(3),
      ),
    );
    expect(calls.count).toBe(1);
    expect(error).toMatchObject({ code: 'provider_error', attempts: 1 });
    expect(error.cancelled).toBeUndefined();
    expect(error.message).toMatch(/HTTPS_PROXY/);
  });

  it('is a cancel when the caller aborted', async () => {
    const calls = { count: 0 };
    const client = createProviderHttpClient({
      transport: abortingTransport(calls),
      sleep: () => Promise.resolve(),
    });
    const controller = new AbortController();
    controller.abort();
    const error = failure(
      await client.send(
        {
          url: 'http://127.0.0.1:8080/v1/x',
          headers: { 'content-type': 'application/json' },
          signal: controller.signal,
        },
        policy(3),
      ),
    );
    expect(error).toMatchObject({ code: 'provider_error', cancelled: true });
  });
});

describe('default sleep', () => {
  it('really waits the minimum before a retry', async () => {
    await start([{ reply: [rateLimitedReply(0), textReply('ok')] }]);
    const created = createProviderTransport({ caBundlePaths: [] });
    if (!created.ok) throw new Error('transport');
    transport = created.value;
    const client = createProviderHttpClient({ transport: created.value });
    const started = Date.now();
    expect((await client.send(request(), policy(1))).ok).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(MIN_RETRY_DELAY_MS - 10);
  });

  it('stops waiting when the caller aborts', async () => {
    await start([{ reply: rateLimitedReply(30) }]);
    const created = createProviderTransport({ caBundlePaths: [] });
    if (!created.ok) throw new Error('transport');
    transport = created.value;
    const client = createProviderHttpClient({ transport: created.value });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    const error = failure(await client.send(request({ signal: controller.signal }), policy(3)));
    expect(error.cancelled).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(fake?.requests).toHaveLength(1);
  });
});

describe('CA bundle validation', () => {
  it('rejects a certificate block that does not parse, at load time', () => {
    const bad = '-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----';
    const loaded = loadCaCertificates(['bad.pem'], () => bad);
    expect(failure(loaded).message).toMatch(/invalid certificate: bad\.pem/);
    expect(createProviderTransport({ caBundlePaths: ['bad.pem'] }, () => bad).ok).toBe(false);
  });
});

describe('proxy URL validation', () => {
  it.each(['proxy.corp:3128', 'socks5://x:1', 'http://', 'not a url'])(
    'returns provider_error for %p and leaves no secret behind',
    (bad) => {
      const secret = 'proxy-password-ZZ-0123456789';
      const withSecret = bad === 'socks5://x:1' ? `socks5://u:${secret}@x:1` : bad;
      const created = createProviderTransport({ httpsProxy: withSecret, caBundlePaths: [] });
      expect(created.ok).toBe(false);
      if (created.ok) return;
      expect(created.error.code).toBe('provider_error');
      expect(created.error.message).toContain('HTTPS_PROXY');
      expect(created.error.message).toContain('http://host:port');
      expect(created.error.message).not.toContain(secret);
      if (bad !== 'http://') expect(created.error.message).not.toContain(bad);
      expect(redact(`url ${withSecret}`)).toContain(withSecret);
    },
  );

  it('names HTTP_PROXY when that one is bad', () => {
    const created = createProviderTransport({ httpProxy: 'proxy.corp:3128', caBundlePaths: [] });
    expect(created.ok ? '' : created.error.message).toContain('HTTP_PROXY');
  });

  it('accepts http and https proxy URLs', async () => {
    for (const url of ['http://proxy.corp:3128', 'https://u:p@proxy.corp:3129']) {
      const created = createProviderTransport({ httpsProxy: url, caBundlePaths: [] });
      expect(created.ok).toBe(true);
      if (created.ok) await created.value.close();
    }
  });
});

describe('proxy variables: one precedence for both entry points', () => {
  it('lets the lower-case name win, as undici does, and ignores empty values', () => {
    expect(
      networkConfigFromEnv({
        HTTPS_PROXY: 'http://upper:1',
        https_proxy: 'http://lower:1',
        NO_PROXY: 'upper.example',
        no_proxy: '',
      }),
    ).toEqual({ httpsProxy: 'http://lower:1', noProxy: 'upper.example', caBundlePaths: [] });
  });

  it('reads lower-case names through the parsed config path too, and they win', () => {
    const parsed = parseConfig({ HTTPS_PROXY: 'http://upper:1', HTTP_PROXY: 'http://up-http:1' });
    if (!parsed.ok) throw parsed.error;
    const net = networkConfigFromConfig(parsed.value, {
      https_proxy: 'http://lower:1',
      no_proxy: 'internal',
    });
    expect(net).toEqual({
      httpsProxy: 'http://lower:1',
      httpProxy: 'http://up-http:1',
      noProxy: 'internal',
      caBundlePaths: [],
    });
  });

  it('uses lower-case variables when the config has none', () => {
    const parsed = parseConfig({});
    if (!parsed.ok) throw parsed.error;
    expect(networkConfigFromConfig(parsed.value, { http_proxy: 'http://p:1' }).httpProxy).toBe(
      'http://p:1',
    );
  });
});

describe('transport lifecycle and message quality', () => {
  it('close() is idempotent', async () => {
    const created = createProviderTransport({ caBundlePaths: [] });
    if (!created.ok) throw new Error('transport');
    await created.value.close();
    await expect(created.value.close()).resolves.toBeUndefined();
  });

  it('fails a request after close() at once, without retries', async () => {
    await start([{ reply: textReply('x') }]);
    const h = harness();
    await transport?.close();
    const error = failure(await h.client.send(request(), policy(3)));
    expect(error.code).toBe('provider_error');
    expect(error.message).toMatch(/closed/);
    expect(error.attempts).toBe(1);
    expect(h.delays).toEqual([]);
    expect(fake?.requests).toHaveLength(0);
  });

  it('refuses a port that fetch blocks, without retrying', async () => {
    await start([]);
    const h = harness();
    const error = failure(
      await h.client.send(
        { url: 'http://127.0.0.1:6000/v1/x', headers: {}, body: '{}' },
        policy(3),
      ),
    );
    expect(error.code).toBe('provider_error');
    expect(error.message).toMatch(/port is blocked/);
    expect(error.attempts).toBe(1);
    expect(h.delays).toEqual([]);
  });

  it('names the timeout setting in plain units', async () => {
    await start([{ reply: { hang: true } }]);
    const h = harness();
    const error = failure(await h.client.send(request(), policy(0, 1200)));
    expect(error.message).toBe(
      "The provider did not answer within 1.2 s (the provider's timeout setting).",
    );
  });

  it('formats durations', () => {
    expect([250, 1000, 1500, 120_000].map(formatDuration)).toEqual([
      '250 ms',
      '1 s',
      '1.5 s',
      '120 s',
    ]);
  });

  it('answers a pending read with the end when cancel() is called', async () => {
    await start([{ reply: { text: 'x'.repeat(40), chunkSize: 4, chunkDelayMs: 3000 } }]);
    const h = harness();
    const result = await h.client.stream(request({}, true), policy(0, 10_000));
    if (!result.ok) throw new Error('stream');
    expect((await result.value.read()).ok).toBe(true); // the buffered first chunk
    const pending = result.value.read();
    setTimeout(() => void result.value.cancel(), 100);
    expect(await pending).toEqual({ ok: true, value: null });
  });
});
