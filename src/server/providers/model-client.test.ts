import { Headers } from 'undici';
import { ok } from '../../shared/index.js';
import { errorReply, startFakeLlm, textReply } from '../../../test/support/fake-llm';
import type { FakeLlm, FakeLlmScript, RecordedRequest } from '../../../test/support/fake-llm';
import { modelRequest, providerFixture } from '../../../test/support/provider-fixtures';
import type { ProviderFixtureOptions } from '../../../test/support/provider-fixtures';
import { clearRegisteredSecrets, redact } from '../security/redact.js';
import { chatCompletionsAdapter } from './chat-completions.js';
import type { ProviderHttpClient, ProviderRequest, ProviderStream } from './client.js';
import { failureKind, isCancelled, modelError } from './errors.js';
import type { ModelError } from './errors.js';
import { createModelClient, createModelRuntime } from './model-client.js';
import type { ModelRuntime, ModelRuntimeOptions } from './model-client.js';
import type { FormatAdapter, ModelStreamEvent, ModelTier } from './types.js';
import { providerFixtureWithKey } from '../../../test/support/provider-fixtures';
import { collectEvents, scriptedStream } from '../../../test/support/provider-streams';

const fakes: FakeLlm[] = [];
const runtimes: ModelRuntime[] = [];

afterEach(async () => {
  for (const r of runtimes.splice(0)) await r.close();
  for (const f of fakes.splice(0)) await f.stop();
  clearRegisteredSecrets();
});

interface Setup {
  fx: ReturnType<typeof providerFixture>;
  client: ModelRuntime['client'];
  server: FakeLlm;
  runtime: ModelRuntime;
  unsupported: ModelTier[];
}

async function setup(
  scripts: FakeLlmScript[],
  options: ProviderFixtureOptions = {},
  extra: Partial<ModelRuntimeOptions> = {},
): Promise<Setup> {
  const server = await startFakeLlm({ scripts });
  fakes.push(server);
  const fx = providerFixture(server.baseUrl, options);
  const unsupported: ModelTier[] = [];
  const created = createModelRuntime({
    network: { caBundlePaths: [] },
    keys: { encryptionKey: fx.key },
    onReasoningEffortUnsupported: (tier) => {
      unsupported.push(tier);
    },
    httpDeps: { sleep: () => Promise.resolve() },
    ...extra,
  });
  if (!created.ok) throw new Error(created.error.message);
  runtimes.push(created.value);
  return { fx, client: created.value.client, server, runtime: created.value, unsupported };
}

const rejectsEffort = (
  message = 'Unrecognized request argument supplied: reasoning_effort',
): FakeLlmScript => ({
  name: 'rejects-effort',
  match: {
    where: (r: RecordedRequest) =>
      (r.body as Record<string, unknown>).reasoning_effort !== undefined,
  },
  reply: errorReply(400, { message }),
});

/** Resolves once the fake has recorded `count` requests, so an abort never races the send. */
async function requestArrived(server: FakeLlm, count = 1): Promise<void> {
  const deadline = Date.now() + 3000;
  while (server.requests.length < count) {
    if (Date.now() > deadline) throw new Error('the request never reached the fake server');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

function bodies(server: FakeLlm): Record<string, unknown>[] {
  return server.requests.map((r) => r.body as Record<string, unknown>);
}

function failed<T>(result: { ok: true; value: T } | { ok: false; error: ModelError }): ModelError {
  if (result.ok) throw new Error('expected a failure');
  return result.error;
}

describe('reasoning_effort fallback (D4-L2, REQ-PROV-04#3)', () => {
  it('retries once without the field after a 4xx that names it, and records the tier', async () => {
    const { client, fx, server, unsupported } = await setup(
      [rejectsEffort(), { reply: textReply('fine') }],
      { config: { tier: 'writer' } },
    );
    const result = await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }));
    expect(result).toMatchObject({ ok: true, value: { text: 'fine' } });
    const sent = bodies(server);
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ reasoning_effort: 'high' });
    expect(sent[1]).not.toHaveProperty('reasoning_effort');
    expect(sent[1]).toMatchObject({ model: 'fake-model', max_tokens: 256 });
    expect(unsupported).toEqual(['writer']);
  });

  it('hands the handler the address and model the rejected call used', async () => {
    const calls: unknown[] = [];
    const { client, fx, server } = await setup(
      [rejectsEffort(), { reply: textReply('ok') }],
      { config: { tier: 'writer' } },
      {
        onReasoningEffortUnsupported: (tier, call) => {
          calls.push([tier, call]);
        },
      },
    );
    expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    expect(calls).toEqual([
      [
        'writer',
        {
          model: fx.config.model,
          baseUrl: fx.config.provider.baseUrl,
          path: fx.config.provider.path,
        },
      ],
    ]);
    expect(server.requests).toHaveLength(2);
  });

  it('matches the field name whatever the letter case', async () => {
    const { client, fx, server, unsupported } = await setup(
      [rejectsEffort('Unknown parameter: Reasoning_Effort'), { reply: textReply('ok') }],
      { config: { tier: 'triage' } },
    );
    expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual(['triage']);
  });

  it('tries only once: a second failure is returned and the tier is recorded once', async () => {
    const { client, fx, server, unsupported } = await setup(
      [
        {
          reply: errorReply(400, {
            message: 'Unknown parameter: reasoning_effort, and other problems',
          }),
        },
      ],
      { config: { tier: 'planner' } },
    );
    const error = failed(await client.complete(fx.config, modelRequest()));
    expect(error).toMatchObject({ code: 'provider_error', status: 400 });
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual(['planner']);
    server.unmatched.length = 0;
  });

  it('retries without a tier too, with nothing to record', async () => {
    const { client, fx, server, unsupported } = await setup([
      rejectsEffort(),
      { reply: textReply('ok') },
    ]);
    expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual([]);
  });

  it('survives a throwing or rejecting handler', async () => {
    for (const handler of [
      (): void => {
        throw new Error('db down');
      },
      (): Promise<void> => Promise.reject(new Error('db down')),
    ]) {
      const s = await setup(
        [rejectsEffort(), { reply: textReply('ok') }],
        { config: { tier: 'writer' } },
        { onReasoningEffortUnsupported: handler },
      );
      expect((await s.client.complete(s.fx.config, modelRequest())).ok).toBe(true);
    }
  });

  it.each([
    ['a 4xx that does not name it', errorReply(400, { message: 'max_tokens is too large' })],
    ['a 422 about something else', errorReply(422, { message: 'unprocessable' })],
    ['a 401 that names it', errorReply(401, { message: 'reasoning_effort invalid key' })],
    ['a 403 that names it', errorReply(403, { message: 'reasoning_effort forbidden' })],
  ])('does not retry %s', async (_name, reply) => {
    const { client, fx, server, unsupported } = await setup([{ reply }], {
      config: { tier: 'writer' },
    });
    const result = await client.complete(fx.config, modelRequest());
    expect(result.ok).toBe(false);
    expect(server.requests).toHaveLength(1);
    expect(unsupported).toEqual([]);
  });

  it('does not treat a 5xx that names it as a rejection', async () => {
    const { client, fx, server, unsupported } = await setup(
      [{ reply: errorReply(500, { message: 'internal: reasoning_effort handler crashed' }) }],
      { config: { tier: 'writer' } },
    );
    expect(failed(await client.complete(fx.config, modelRequest()))).toMatchObject({ status: 500 });
    expect(server.requests).toHaveLength(1);
    expect(unsupported).toEqual([]);
  });

  it('does not send the field once the tier is known not to support it', async () => {
    const { client, fx, server, unsupported } = await setup([{ reply: textReply('ok') }], {
      config: { tier: 'writer', reasoningEffortSupported: false },
    });
    await client.complete(fx.config, modelRequest());
    expect(bodies(server)[0]).not.toHaveProperty('reasoning_effort');
    expect(unsupported).toEqual([]);
  });

  it('does not retry when the field comes from extra_body (removing ours would change nothing)', async () => {
    const { client, fx, server } = await setup([rejectsEffort()], {
      config: { tier: 'writer' },
      settings: { extraBody: { reasoning_effort: 'minimal' } },
    });
    expect(failed(await client.complete(fx.config, modelRequest()))).toMatchObject({ status: 400 });
    expect(server.requests).toHaveLength(1);
  });

  it('asks for the words to look for only while the field is sent', async () => {
    const seen: (readonly string[] | undefined)[] = [];
    const http: ProviderHttpClient = {
      send: (request) => {
        seen.push(request.bodyMentions);
        return Promise.resolve(
          ok({
            status: 200,
            headers: new Headers(),
            attempts: 1,
            text: JSON.stringify({
              choices: [{ message: { content: 'x' }, finish_reason: 'stop' }],
            }),
          }),
        );
      },
      stream: () => Promise.reject(new Error('unused')),
    };
    const fx = providerFixture('http://127.0.0.1:8080/v1');
    const client = createModelClient({
      transport: { dispatcher: undefined as never, close: () => Promise.resolve() },
      keys: { encryptionKey: fx.key },
      http,
    });
    await client.complete(fx.config, modelRequest());
    await client.complete({ ...fx.config, reasoningEffortSupported: false }, modelRequest());
    expect(seen[0]).toContain('reasoning_effort');
    expect(seen[1]).toBeUndefined();
  });
});

describe('cancel is never a provider failure', () => {
  it('maps a caller abort during the request to cancelled', async () => {
    const { client, fx, server } = await setup([{ reply: { hang: true } }]);
    const controller = new AbortController();
    const pending = client.complete(fx.config, modelRequest({ signal: controller.signal }));
    await requestArrived(server);
    controller.abort();
    const error = failed(await pending);
    expect(error).toMatchObject({ code: 'provider_error', cancelled: true });
    expect(isCancelled(error)).toBe(true);
    // Code that maps errors checks `cancelled` before `code`.
    expect(failureKind(error)).toBe('cancelled');
  });

  it('does not even call the provider when the signal is already aborted', async () => {
    const { client, fx, server } = await setup([{ reply: textReply('x') }]);
    const error = failed(
      await client.complete(fx.config, modelRequest({ signal: AbortSignal.abort() })),
    );
    expect(failureKind(error)).toBe('cancelled');
    expect(server.requests).toHaveLength(0);
  });

  it('is not retried and does not trigger the reasoning_effort fallback', async () => {
    const { client, fx, server, unsupported } = await setup([{ reply: { hang: true } }], {
      settings: { maxRetries: 3 },
      config: { tier: 'writer' },
    });
    const controller = new AbortController();
    const pending = client.complete(fx.config, modelRequest({ signal: controller.signal }));
    await requestArrived(server);
    controller.abort();
    expect(failureKind(failed(await pending))).toBe('cancelled');
    expect(server.requests).toHaveLength(1);
    expect(unsupported).toEqual([]);
  });

  it('keeps real failures as their own kind', async () => {
    const kinds: string[] = [];
    for (const status of [500, 401, 400]) {
      const s = await setup([{ reply: errorReply(status, { message: 'nope' }) }]);
      kinds.push(failureKind(failed(await s.client.complete(s.fx.config, modelRequest()))));
    }
    expect(kinds).toEqual(['provider_error', 'provider_auth', 'provider_error']);
    expect(failureKind(modelError('provider_timeout', 'slow'))).toBe('provider_timeout');
    expect(failureKind(modelError('provider_error', 'x', { cancelled: true }))).toBe('cancelled');
  });
});

describe('transport lifecycle', () => {
  it('shutdown aborts calls in flight as cancels, then close() ends the transport', async () => {
    const { client, fx, server, runtime: rt } = await setup([{ reply: { hang: true } }]);
    const pending = client.complete(fx.config, modelRequest());
    await requestArrived(server);
    await rt.close();
    expect(failureKind(failed(await pending))).toBe('cancelled');
    // Idempotent, and later calls fail at once without being reported as cancels.
    await rt.close();
    const later = failed(await client.complete(fx.config, modelRequest()));
    expect(later).toMatchObject({ code: 'provider_error' });
    expect(later.cancelled).toBeUndefined();
    expect(later.message).toMatch(/closed/);
  });

  it('closes an idle runtime at once, twice over', async () => {
    const { runtime: rt } = await setup([]);
    await rt.close();
    await rt.close();
  });

  it('reports a bad CA bundle or proxy at startup, naming the setting', () => {
    const noFile = createModelRuntime({
      network: { caBundlePaths: ['missing.pem'] },
      keys: { encryptionKey: new Uint8Array(32) },
      readFile: () => {
        throw new Error('ENOENT');
      },
    });
    expect(failed(noFile).message).toMatch(/CA bundle/);
    const badProxy = createModelRuntime({
      network: { caBundlePaths: [], httpsProxy: 'socks5://x:1' },
      keys: { encryptionKey: new Uint8Array(32) },
    });
    expect(failed(badProxy).message).toMatch(/HTTPS_PROXY/);
  });
});

describe('credentials', () => {
  function capturingHttp(): { http: ProviderHttpClient; requests: ProviderRequest[] } {
    const requests: ProviderRequest[] = [];
    const http: ProviderHttpClient = {
      send: (request) => {
        requests.push(request);
        return Promise.resolve(
          ok({
            status: 200,
            headers: new Headers(),
            attempts: 1,
            text: JSON.stringify({
              choices: [{ message: { content: 'x' }, finish_reason: 'stop' }],
            }),
          }),
        );
      },
      stream: () => Promise.reject(new Error('unused')),
    };
    return { http, requests };
  }

  it('passes the key and every extra-header value as ProviderRequest.secrets', async () => {
    const { http, requests } = capturingHttp();
    const fx = providerFixture('http://127.0.0.1:8080/v1', {
      secret: 'sk-secrets-list-0123456789',
      extraHeaders: { 'X-Whatever': 'abc1234', 'X-Org': 'org-0123456789' },
    });
    const client = createModelClient({
      transport: { dispatcher: undefined as never, close: () => Promise.resolve() },
      keys: { encryptionKey: fx.key },
      http,
    });
    await client.complete(fx.config, modelRequest());
    expect(requests[0]?.secrets).toEqual([
      'sk-secrets-list-0123456789',
      'abc1234',
      'org-0123456789',
    ]);
  });

  it('masks the key and short extra-header values that a provider echoes in an error', async () => {
    const KEY = 'sk-echoed-0123456789abcdef';
    const { client, fx } = await setup(
      [{ reply: errorReply(500, { message: `bad key ${KEY} for tenant abc1234 and org 9876` }) }],
      { secret: KEY, extraHeaders: { 'X-Tenant': 'abc1234' } },
    );
    const error = failed(await client.complete(fx.config, modelRequest()));
    const text = JSON.stringify(error);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('abc1234');
    expect(error.bodyPrefix).toContain('[redacted]');
  });

  it('fails without leaking when the stored values cannot be decrypted', async () => {
    const { client, fx, server } = await setup([{ reply: textReply('x') }]);
    const other = providerFixture(fx.config.provider.baseUrl, {
      secret: 'sk-someone-elses-key-0123',
    });
    const error = failed(
      await client.complete({ ...fx.config, provider: other.config.provider }, modelRequest()),
    );
    expect(error.code).toBe('provider_error');
    expect(JSON.stringify(error)).not.toContain('sk-someone-elses-key-0123');
    expect(server.requests).toHaveLength(0);
  });

  it('says so when a request format has no adapter', async () => {
    const { client, fx } = await setup([], {}, { adapters: [chatCompletionsAdapter] });
    const error = failed(
      await client.complete(
        { ...fx.config, provider: { ...fx.config.provider, apiFormat: 'responses' } },
        modelRequest(),
      ),
    );
    expect(error.message).toMatch(/responses.*not available/);
  });

  it('refuses an empty system prompt before any request', async () => {
    const { client, fx, server } = await setup([]);
    const error = failed(await client.complete(fx.config, modelRequest({ system: ' ' })));
    expect(error.message).toMatch(/system/);
    expect(server.requests).toHaveLength(0);
  });
});

describe('stream()', () => {
  async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
    const out: ModelStreamEvent[] = [];
    for await (const event of events) out.push(event);
    return out;
  }

  /** A stand-in reader (the real ones are tested in stream.test.ts): forwards the raw bytes as text events. */
  function readerAdapter(opened: ProviderStream[]): FormatAdapter {
    return {
      ...chatCompletionsAdapter,
      async *readStream({ stream }) {
        opened.push(stream);
        const decoder = new TextDecoder();
        for (;;) {
          const next = await stream.read();
          if (!next.ok) {
            yield { type: 'error', error: next.error };
            return;
          }
          if (next.value === null) break;
          yield { type: 'text', delta: decoder.decode(next.value) };
        }
        yield {
          type: 'done',
          streamFormat: 'sse',
          response: {
            text: '',
            toolCalls: [],
            reasoning: [],
            usage: { input: 0, output: 0, cached: 0, estimated: true },
            finish: 'stop',
          },
        };
      },
    };
  }

  it('without a stream reader, answers with a whole reply sent as events', async () => {
    const { client, fx, server } = await setup(
      [
        {
          reply: {
            text: 'whole reply',
            toolCalls: [{ name: 'move', arguments: { key: 'X-1' } }],
            usage: { promptTokens: 40, completionTokens: 3 },
          },
        },
      ],
      {},
      { adapters: [{ ...chatCompletionsAdapter, readStream: undefined }] },
    );
    const events = await collect(client.stream(fx.config, modelRequest({ stream: true })));
    expect(events.map((e) => e.type)).toEqual(['text', 'tool_call', 'done']);
    expect(events[0]).toEqual({ type: 'text', delta: 'whole reply' });
    expect(events[2]).toMatchObject({
      type: 'done',
      streamFormat: 'none',
      response: { finish: 'tool_calls', usage: { input: 40, output: 3 } },
    });
    expect(bodies(server)[0]).not.toHaveProperty('stream');
  });

  it('with stream_format off never asks for a stream, even with a reader', async () => {
    const opened: ProviderStream[] = [];
    const { client, fx, server } = await setup(
      [{ reply: textReply('plain') }],
      { settings: { streamFormat: 'off' } },
      { adapters: [readerAdapter(opened)] },
    );
    const events = await collect(client.stream(fx.config, modelRequest({ stream: true })));
    expect(events.map((e) => e.type)).toEqual(['text', 'done']);
    expect(bodies(server)[0]).not.toHaveProperty('stream');
    expect(opened).toHaveLength(0);
  });

  it('with a reader, asks for stream:true with usage and hands the stream over', async () => {
    const opened: ProviderStream[] = [];
    const { client, fx, server } = await setup(
      [{ reply: textReply('streamed text', { chunkSize: 100 }) }],
      {},
      { adapters: [readerAdapter(opened)] },
    );
    const events = await collect(client.stream(fx.config, modelRequest({ stream: true })));
    expect(bodies(server)[0]).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(server.requests[0]?.headers.accept).toBe('text/event-stream');
    expect(events.at(-1)?.type).toBe('done');
    expect(
      events
        .filter((e) => e.type === 'text')
        .map((e) => (e as { delta: string }).delta)
        .join(''),
    ).toContain('streamed text');
  });

  it('cancels the HTTP stream when the consumer stops early', async () => {
    const opened: ProviderStream[] = [];
    const { client, fx } = await setup(
      [{ reply: textReply('x'.repeat(400), { chunkSize: 2, chunkDelayMs: 5 }) }],
      {},
      { adapters: [readerAdapter(opened)] },
    );
    for await (const event of client.stream(fx.config, modelRequest({ stream: true }))) {
      expect(event.type).toBe('text');
      break;
    }
    expect(opened).toHaveLength(1);
    // After cancel() a read returns the end, never more data.
    expect(await opened[0]?.read()).toEqual({ ok: true, value: null });
  });

  it('turns a failure before the first byte into one error event, with the D4-L2 retry', async () => {
    const opened: ProviderStream[] = [];
    const { client, fx, server, unsupported } = await setup(
      [rejectsEffort(), { reply: textReply('after retry') }],
      { config: { tier: 'writer' } },
      { adapters: [readerAdapter(opened)] },
    );
    const events = await collect(client.stream(fx.config, modelRequest({ stream: true })));
    expect(events.at(-1)?.type).toBe('done');
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual(['writer']);

    const failing = await setup(
      [{ reply: errorReply(401, { message: 'bad key' }) }],
      {},
      { adapters: [readerAdapter([])] },
    );
    const failure = await collect(failing.client.stream(failing.fx.config, modelRequest()));
    expect(failure).toHaveLength(1);
    expect(failure[0]).toMatchObject({ type: 'error', error: { code: 'provider_auth' } });
  });

  it('reports a cancel as an error event with cancelled set', async () => {
    const { client, fx, server } = await setup(
      [{ reply: { hang: true } }],
      {},
      {
        adapters: [readerAdapter([])],
      },
    );
    const controller = new AbortController();
    const events = collect(
      client.stream(fx.config, modelRequest({ stream: true, signal: controller.signal })),
    );
    await requestArrived(server);
    controller.abort();
    const received = await events;
    expect(received).toHaveLength(1);
    const first = received[0];
    expect(first?.type).toBe('error');
    if (first?.type === 'error') expect(failureKind(first.error)).toBe('cancelled');
  });

  it('close() during an active stream ends it as a cancel and resolves', async () => {
    const opened: ProviderStream[] = [];
    const {
      client,
      fx,
      server,
      runtime: rt,
    } = await setup(
      [{ reply: textReply('y'.repeat(2000), { chunkSize: 2, chunkDelayMs: 5 }) }],
      {},
      { adapters: [readerAdapter(opened)] },
    );
    const seen: ModelStreamEvent[] = [];
    const consuming = (async (): Promise<void> => {
      for await (const event of client.stream(fx.config, modelRequest({ stream: true }))) {
        seen.push(event);
      }
    })();
    await requestArrived(server);
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
    await rt.close();
    await consuming;
    const last = seen.at(-1);
    expect(last?.type).toBe('error');
    if (last?.type === 'error') expect(failureKind(last.error)).toBe('cancelled');
    expect(seen.some((e) => e.type === 'done')).toBe(false);
  });

  it('shutdown stops waiting for a stream whose consumer walked away', async () => {
    const opened: ProviderStream[] = [];
    const {
      client,
      fx,
      runtime: rt,
    } = await setup(
      [{ reply: textReply('z'.repeat(2000), { chunkSize: 2, chunkDelayMs: 5 }) }],
      {},
      { adapters: [readerAdapter(opened)], shutdownTimeoutMs: 100 },
    );
    const events = client.stream(fx.config, modelRequest({ stream: true }));
    const iterator = events[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    // The generator stays suspended at a yield and is never returned.
    const started = Date.now();
    await rt.close();
    expect(Date.now() - started).toBeLessThan(2500);
    await iterator.return?.();
  });
});

describe('what counts as a rejection of the effort field', () => {
  const effortBody = (r: RecordedRequest): boolean =>
    (r.body as Record<string, unknown>).reasoning_effort !== undefined;
  const rejecting = (body: unknown): FakeLlmScript => ({
    match: { where: effortBody },
    reply: errorReply(400, { body }),
  });

  it('ignores an error that merely echoes the request (not in the error fields)', async () => {
    const { client, fx, server, unsupported } = await setup(
      [
        rejecting({
          error: { message: 'Bad request' },
          request: { messages: 'my card mentions reasoning_effort' },
        }),
      ],
      { config: { tier: 'writer' } },
    );
    expect(failed(await client.complete(fx.config, modelRequest()))).toMatchObject({ status: 400 });
    expect(server.requests).toHaveLength(1);
    expect(unsupported).toEqual([]);
  });

  it('records the tier when error.param names the field and the code says it is unknown', async () => {
    const { client, fx, server, unsupported } = await setup(
      [
        rejecting({
          error: { message: 'Bad request', param: 'reasoning_effort', code: 'unknown_parameter' },
        }),
        { reply: textReply('ok') },
      ],
      { config: { tier: 'writer' } },
    );
    expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual(['writer']);
  });

  it('retries a rejected value once without recording the tier, then skips only that value', async () => {
    const { client, fx, server, unsupported } = await setup(
      [
        {
          match: { where: (r) => (r.body as Record<string, unknown>).reasoning_effort === 'none' },
          reply: errorReply(400, {
            message: "Unsupported value: 'none' is not supported with reasoning_effort",
          }),
        },
        { reply: textReply('ok') },
      ],
      { config: { tier: 'writer' } },
    );
    const none = modelRequest({ reasoningEffort: 'none' });
    expect((await client.complete(fx.config, none)).ok).toBe(true);
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual([]);
    // Same value again: no wasted request. Another value: the field is sent as before.
    expect((await client.complete(fx.config, none)).ok).toBe(true);
    expect(server.requests).toHaveLength(3);
    expect(bodies(server)[2]).not.toHaveProperty('reasoning_effort');
    expect((await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }))).ok).toBe(
      true,
    );
    expect(bodies(server)[3]).toMatchObject({ reasoning_effort: 'high' });
  });

  it('remembers an unsupported field in the process: later calls skip it, the handler runs once', async () => {
    const { client, fx, server, unsupported } = await setup(
      [rejectsEffort(), { reply: textReply('ok') }],
      { config: { tier: 'planner' } },
    );
    expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    expect((await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }))).ok).toBe(
      true,
    );
    expect(server.requests).toHaveLength(4);
    expect(
      bodies(server)
        .slice(1)
        .every((b) => !('reasoning_effort' in b)),
    ).toBe(true);
    expect(unsupported).toEqual(['planner']);
  });

  it('keeps the memory per model and tier', async () => {
    const { client, fx, server } = await setup([rejectsEffort(), { reply: textReply('ok') }], {
      config: { tier: 'writer' },
    });
    await client.complete(fx.config, modelRequest());
    await client.complete({ ...fx.config, model: 'other-model' }, modelRequest());
    await client.complete({ ...fx.config, tier: 'triage' }, modelRequest());
    // Each combination sent the field once and was rejected once: 3 x (rejected + retried).
    expect(server.requests).toHaveLength(6);
  });

  it('calls the handler once when parallel calls are all rejected', async () => {
    const { client, fx, server, unsupported } = await setup(
      [rejectsEffort(), { reply: textReply('ok') }],
      { config: { tier: 'writer' } },
    );
    const results = await Promise.all(
      Array.from({ length: 5 }, () => client.complete(fx.config, modelRequest())),
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(unsupported).toEqual(['writer']);
    expect(server.requests).toHaveLength(10);
  });
});

describe('parameter or value: the ordered rule', () => {
  const pydantic =
    "1 validation error for Request\nreasoning_effort\n  Extra inputs are not permitted [type=extra_forbidden, input_value='low', input_type=str]";
  it.each([
    [
      'vLLM pydantic with input_value (a strong cue beats the value)',
      { error: { message: pydantic } },
      'low',
      true,
    ],
    [
      'a validation list with extra_forbidden',
      {
        detail: [
          {
            loc: ['body', 'reasoning_effort'],
            type: 'extra_forbidden',
            msg: 'Extra inputs are not permitted',
          },
        ],
      },
      'none',
      true,
    ],
    [
      'the sent value in backticks',
      { error: { message: '`reasoning_effort` `none` is not supported' } },
      'none',
      false,
    ],
    [
      'the sent value quoted',
      { error: { message: "reasoning_effort 'none' is not supported" } },
      'none',
      false,
    ],
    [
      'the sent value as a bare token',
      { error: { message: 'reasoning_effort: none is not supported here' } },
      'none',
      false,
    ],
    [
      'the field itself is not supported',
      { error: { message: 'reasoning_effort is not supported for this model' } },
      'low',
      true,
    ],
    [
      'OpenAI "Unsupported value"',
      {
        error: {
          message: "Unsupported value: 'none' is not supported with reasoning_effort",
          code: 'unsupported_value',
        },
      },
      'none',
      false,
    ],
    [
      'the word value without a cue',
      { error: { message: 'Invalid value for reasoning_effort' } },
      'high',
      false,
    ],
    ['no wording at all', { error: { message: 'reasoning_effort rejected' } }, 'high', false],
  ])('%s', async (_name, body, effort, recorded) => {
    const { client, fx, server, unsupported } = await setup(
      [
        {
          match: {
            where: (r) => (r.body as Record<string, unknown>).reasoning_effort !== undefined,
          },
          reply: errorReply(400, { body }),
        },
        { reply: textReply('ok') },
      ],
      { config: { tier: 'writer' } },
    );
    const result = await client.complete(
      fx.config,
      modelRequest({ reasoningEffort: effort as 'none' | 'low' | 'high' }),
    );
    expect(result.ok).toBe(true);
    // Retried without the field either way.
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual(recorded ? ['writer'] : []);
  });
});

describe('a gateway that nests the upstream error in metadata.raw', () => {
  const effortSent = (r: RecordedRequest): boolean =>
    (r.body as Record<string, unknown>).reasoning_effort !== undefined;
  const gateway = (raw: unknown): unknown => ({
    error: {
      message: 'Provider returned error',
      code: 400,
      metadata: { raw, provider_name: 'Upstream' },
    },
  });

  it.each([
    [
      'a JSON string',
      JSON.stringify({ error: { message: "Unknown parameter: 'reasoning_effort'" } }),
    ],
    [
      'a JSON string with a plain error',
      JSON.stringify({ error: 'Unrecognized request argument: reasoning_effort' }),
    ],
    ['an object', { error: { message: 'Extra inputs are not permitted: reasoning_effort' } }],
    ['plain text', 'Unknown parameter: reasoning_effort'],
  ])(
    'retries and records the tier when the raw text (%s) says the field is unknown',
    async (_n, raw) => {
      const { client, fx, server, unsupported } = await setup(
        [
          { match: { where: effortSent }, reply: errorReply(400, { body: gateway(raw) }) },
          { reply: textReply('ok') },
        ],
        { config: { tier: 'planner' } },
      );
      expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
      expect(server.requests).toHaveLength(2);
      expect(unsupported).toEqual(['planner']);
    },
  );

  it('retries without recording when the raw text only rejects the value', async () => {
    const raw = JSON.stringify({
      error: { message: "Unsupported value: 'none' for reasoning_effort" },
    });
    const { client, fx, server, unsupported } = await setup(
      [
        { match: { where: effortSent }, reply: errorReply(400, { body: gateway(raw) }) },
        { reply: textReply('ok') },
      ],
      { config: { tier: 'planner' } },
    );
    expect((await client.complete(fx.config, modelRequest({ reasoningEffort: 'none' }))).ok).toBe(
      true,
    );
    expect(server.requests).toHaveLength(2);
    expect(unsupported).toEqual([]);
  });

  it.each([
    [
      'a raw string that echoes the request',
      JSON.stringify({ request: { reasoning_effort: 'low' }, echo: 'reasoning_effort' }),
    ],
    [
      'a raw object that echoes the request',
      { input: { reasoning_effort: 'low' }, messages: ['reasoning_effort'] },
    ],
  ])('does nothing when %s (only error fields count)', async (_n, raw) => {
    const { client, fx, server, unsupported } = await setup(
      [{ match: { where: effortSent }, reply: errorReply(400, { body: gateway(raw) }) }],
      { config: { tier: 'planner' } },
    );
    expect(failed(await client.complete(fx.config, modelRequest()))).toMatchObject({ status: 400 });
    expect(server.requests).toHaveLength(1);
    expect(unsupported).toEqual([]);
  });
});

describe('clearEffortMemory', () => {
  async function learned(): Promise<Setup> {
    const s = await setup([rejectsEffort(), { reply: textReply('ok') }], {
      config: { tier: 'writer' },
    });
    await s.client.complete(s.fx.config, modelRequest());
    // Remembered: the next call sends no field.
    await s.client.complete(s.fx.config, modelRequest());
    expect(s.server.requests).toHaveLength(3);
    return s;
  }

  it('without arguments forgets everything: the field is sent (and rejected) again', async () => {
    const s = await learned();
    s.client.clearEffortMemory();
    await s.client.complete(s.fx.config, modelRequest());
    expect(s.server.requests).toHaveLength(5);
    expect(s.unsupported).toEqual(['writer', 'writer']);
  });

  it('forgets the entries of one provider, model and tier, and only those', async () => {
    const s = await learned();
    const baseUrl = s.fx.config.provider.baseUrl;
    for (const other of [
      { baseUrl: 'http://elsewhere.invalid/v1' },
      { baseUrl, model: 'another-model' },
      { baseUrl, tier: 'triage' as const },
      { baseUrl, path: '/other' },
    ]) {
      s.client.clearEffortMemory(other);
    }
    await s.client.complete(s.fx.config, modelRequest());
    expect(s.server.requests).toHaveLength(4);
    expect(bodies(s.server)[3]).not.toHaveProperty('reasoning_effort');
    s.client.clearEffortMemory({
      baseUrl,
      path: s.fx.config.provider.path,
      model: s.fx.config.model,
      tier: 'writer',
    });
    await s.client.complete(s.fx.config, modelRequest());
    expect(bodies(s.server)[4]).toHaveProperty('reasoning_effort');
  });

  describe('matches the URL actually called, not the spelling', () => {
    const variants: [string, string][] = [
      ['a trailing slash in the scope', 'scope-slash'],
      ['a trailing slash in the row', 'row-slash'],
      ['an upper-case scheme and host in the scope', 'scope-case'],
      ['an upper-case scheme and host in the row', 'row-case'],
      ['an empty row path against the default path', 'row-empty'],
      ['an empty scope path against the row path', 'scope-empty'],
    ];
    it.each(variants)('%s', async (_name, kind) => {
      const server = await startFakeLlm({ scripts: [rejectsEffort(), { reply: textReply('ok') }] });
      fakes.push(server);
      const base = server.baseUrl;
      const rowBaseUrl =
        kind === 'row-slash'
          ? `${base}/`
          : kind === 'row-case'
            ? base.toUpperCase().replace('/V1', '/v1')
            : base;
      const fx = providerFixture(rowBaseUrl, {
        settings: { path: kind === 'row-empty' ? '' : '/chat/completions' },
        config: { tier: 'writer' },
      });
      const created = createModelRuntime({
        network: { caBundlePaths: [] },
        keys: { encryptionKey: fx.key },
        httpDeps: { sleep: () => Promise.resolve() },
      });
      if (!created.ok) throw new Error(created.error.message);
      runtimes.push(created.value);
      const { client } = created.value;
      await client.complete(fx.config, modelRequest());
      await client.complete(fx.config, modelRequest());
      expect(server.requests).toHaveLength(3);
      const scope =
        kind === 'scope-slash'
          ? { baseUrl: `${base}/`, path: '/chat/completions' }
          : kind === 'scope-case'
            ? { baseUrl: base.replace('http://', 'HTTP://') }
            : kind === 'scope-empty'
              ? { baseUrl: base, path: '' }
              : { baseUrl: base, path: '/chat/completions' };
      client.clearEffortMemory(scope);
      await client.complete(fx.config, modelRequest());
      // Forgotten: the field is sent (and rejected) again.
      expect(server.requests).toHaveLength(5);
    });
  });

  it('by provider URL alone, also forgets a rejected value', async () => {
    const { client, fx, server } = await setup(
      [
        {
          match: { where: (r) => (r.body as Record<string, unknown>).reasoning_effort === 'none' },
          reply: errorReply(400, { message: 'Invalid value for reasoning_effort' }),
        },
        { reply: textReply('ok') },
      ],
      { config: { tier: 'writer' } },
    );
    const none = modelRequest({ reasoningEffort: 'none' });
    await client.complete(fx.config, none);
    await client.complete(fx.config, none);
    expect(server.requests).toHaveLength(3);
    client.clearEffortMemory({ baseUrl: fx.config.provider.baseUrl });
    await client.complete(fx.config, none);
    expect(server.requests).toHaveLength(5);
  });
});

describe('the effort fallback works for any format (nested field)', () => {
  /** A stand-in for the Responses adapter: the effort lives at `reasoning.effort`. */
  const nested: FormatAdapter = {
    ...chatCompletionsAdapter,
    effort: { bodyKey: 'reasoning', mentions: ['reasoning.effort'] },
    buildBody(request, options) {
      const built = chatCompletionsAdapter.buildBody(request, {
        ...options,
        sendReasoningEffort: false,
      });
      if (!built.ok) return built;
      return ok(
        options.sendReasoningEffort
          ? { ...built.value, reasoning: { effort: request.reasoningEffort } }
          : built.value,
      );
    },
  };
  const hasReasoning = (r: RecordedRequest): boolean => 'reasoning' in (r.body as object);

  it('retries without the nested field, strips it and calls the handler', async () => {
    const { client, fx, server, unsupported } = await setup(
      [
        {
          match: { where: hasReasoning },
          reply: errorReply(400, { message: "Unknown parameter: 'reasoning.effort'" }),
        },
        { reply: textReply('done') },
      ],
      { config: { tier: 'writer' } },
      { adapters: [nested] },
    );
    const result = await client.complete(fx.config, modelRequest({ reasoningEffort: 'medium' }));
    expect(result).toMatchObject({ ok: true, value: { text: 'done' } });
    expect(bodies(server)[0]).toMatchObject({ reasoning: { effort: 'medium' } });
    expect(bodies(server)[1]).not.toHaveProperty('reasoning');
    expect(unsupported).toEqual(['writer']);
  });

  it('does not retry when omit_fields or extra_body decided the key', async () => {
    for (const settings of [
      { omitFields: ['reasoning'] },
      { extraBody: { reasoning: { effort: 'low' } } },
    ]) {
      const s = await setup(
        [
          {
            match: { where: hasReasoning },
            reply: errorReply(400, { message: 'Unknown parameter: reasoning.effort' }),
          },
          { reply: textReply('ok') },
        ],
        { settings, config: { tier: 'writer' } },
        { adapters: [nested] },
      );
      await s.client.complete(s.fx.config, modelRequest());
      expect(s.unsupported).toEqual([]);
      s.server.unmatched.length = 0;
    }
  });
});

describe('close() while the effort retry is pending', () => {
  it('ends the call as cancelled after one request and one handler call', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const handlerCalled = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const calls: ModelTier[] = [];
    const {
      client,
      fx,
      server,
      runtime: rt,
    } = await setup(
      [rejectsEffort(), { reply: textReply('never reached') }],
      { config: { tier: 'writer' } },
      {
        onReasoningEffortUnsupported: async (tier) => {
          calls.push(tier);
          entered();
          await gate;
        },
      },
    );
    const pending = client.complete(fx.config, modelRequest());
    await handlerCalled;
    const closing = rt.close();
    release();
    expect(failureKind(failed(await pending))).toBe('cancelled');
    await closing;
    expect(calls).toEqual(['writer']);
    expect(server.requests).toHaveLength(1);
  });
});

describe('credentials are read at each call', () => {
  it('uses the key and extra headers stored at the time of the call', async () => {
    const { client, fx, server } = await setup([{ reply: textReply('ok') }], {
      secret: 'sk-first-key-0123456789',
      extraHeaders: { 'X-Org': 'org-first-0001' },
    });
    await client.complete(fx.config, modelRequest());
    // Rotate the stored ciphertext under the same encryption key, as an admin edit would.
    const provider = fx.config.provider as { secretEnc: unknown; extraHeadersEnc: unknown };
    const rotated = providerFixtureWithKey(fx.key, 'sk-second-key-9876543210', {
      'X-Org': 'org-second-0002',
    });
    provider.secretEnc = rotated.secretEnc;
    provider.extraHeadersEnc = rotated.extraHeadersEnc;
    await client.complete(fx.config, modelRequest());
    const [first, second] = server.requests.map((r) => r.headers);
    expect(first?.authorization).toBe('Bearer sk-first-key-0123456789');
    expect(first?.['x-org']).toBe('org-first-0001');
    expect(second?.authorization).toBe('Bearer sk-second-key-9876543210');
    expect(second?.['x-org']).toBe('org-second-0002');
  });
});

describe('timeout settings are validated', () => {
  it.each([Number.NaN, 0, -5, 3_600_001, 2 ** 40, Infinity])(
    'refuses timeoutMs %s with a result, not a throw, before any request',
    async (timeoutMs) => {
      const { client, fx, server } = await setup([{ reply: textReply('x') }], {
        settings: { timeoutMs },
      });
      const error = failed(await client.complete(fx.config, modelRequest()));
      expect(error).toMatchObject({ code: 'provider_error' });
      expect(error.message).toMatch(/timeout setting is not valid/);
      expect(server.requests).toHaveLength(0);
    },
  );

  it('accepts the limits of the provider row', async () => {
    for (const timeoutMs of [1000, 3_600_000]) {
      const { client, fx } = await setup([{ reply: textReply('x') }], { settings: { timeoutMs } });
      expect((await client.complete(fx.config, modelRequest())).ok).toBe(true);
    }
  });
});

describe('mapping errors for counting', () => {
  it('counts a provider failure but never a cancel', async () => {
    const countsAsProviderFailure = (error: ModelError): boolean =>
      failureKind(error) !== 'cancelled';
    const hung = await setup([{ reply: { hang: true } }]);
    const controller = new AbortController();
    const pending = hung.client.complete(
      hung.fx.config,
      modelRequest({ signal: controller.signal }),
    );
    await requestArrived(hung.server);
    controller.abort();
    const broken = await setup([{ reply: errorReply(500, { message: 'down' }) }]);
    const cancelled = failed(await pending);
    const failure = failed(await broken.client.complete(broken.fx.config, modelRequest()));
    expect([countsAsProviderFailure(cancelled), countsAsProviderFailure(failure)]).toEqual([
      false,
      true,
    ]);
    // The HTTP layer reports the cancel under the code of a provider error: only the flag tells.
    expect(cancelled.code).toBe('provider_error');
  });
});

describe('stream readers get the request and a redaction window', () => {
  it('passes the request and keeps its secrets registered until the reader is done', async () => {
    const KEY = 'sk-window-0123456789abcdef';
    let received: ProviderRequest | undefined;
    const reader: FormatAdapter = {
      ...chatCompletionsAdapter,
      async *readStream({ stream, request }) {
        received = request;
        for (;;) {
          const next = await stream.read();
          if (!next.ok || next.value === null) break;
        }
        // The stream has ended and released its own secrets; the reader still builds its text now.
        yield { type: 'text', delta: redact(`provider said ${KEY}`) };
      },
    };
    const { client, fx } = await setup(
      [{ reply: textReply('abc') }],
      { secret: KEY },
      {
        adapters: [reader],
      },
    );
    const events: ModelStreamEvent[] = [];
    for await (const event of client.stream(fx.config, modelRequest({ stream: true }))) {
      events.push(event);
    }
    expect(received?.url).toContain('/chat/completions');
    expect(received?.secrets).toEqual([KEY]);
    expect(events).toEqual([{ type: 'text', delta: 'provider said [redacted]' }]);
    // Released afterwards.
    expect(redact(KEY)).toBe(KEY);
  });
});

describe('a cancel or a shutdown between the two length attempts', () => {
  const CUT = JSON.stringify({
    choices: [{ message: { content: '' }, finish_reason: 'length' }],
    usage: { prompt_tokens: 100, completion_tokens: 300 },
  });

  /** A client whose first reply is cut; `onFirstDone` runs when that first attempt is over. */
  function stubbed(onFirstDone: (client: ReturnType<typeof createModelClient>) => void): {
    client: ReturnType<typeof createModelClient>;
    fx: ReturnType<typeof providerFixture>;
    sends: () => number;
  } {
    const fx = providerFixture('http://127.0.0.1:8080/v1');
    let sends = 0;
    // eslint-disable-next-line prefer-const -- the stub below needs the client it is passed to
    let client: ReturnType<typeof createModelClient>;
    const http: ProviderHttpClient = {
      send: () => {
        sends++;
        if (sends === 1) onFirstDone(client);
        return Promise.resolve(ok({ status: 200, headers: new Headers(), attempts: 1, text: CUT }));
      },
      stream: () => {
        sends++;
        const inner = scriptedStream([CUT], 'application/json');
        // The reader is done with the body when the client cancels it: the first attempt is over.
        return Promise.resolve(
          ok({
            ...inner,
            read: () => inner.read(),
            cancel: () => {
              if (sends === 1) onFirstDone(client);
              return inner.cancel();
            },
          }),
        );
      },
    };
    client = createModelClient({
      transport: { dispatcher: undefined as never, close: () => Promise.resolve() },
      keys: { encryptionKey: fx.key },
      http,
    });
    return { client, fx, sends: () => sends };
  }

  const request = (extra: Partial<ReturnType<typeof modelRequest>> = {}) =>
    modelRequest({ maxOutputTokens: 300, ...extra });

  it('ends complete() as cancelled when the caller aborts, with the usage already spent', async () => {
    const controller = new AbortController();
    const { client, fx, sends } = stubbed(() => controller.abort());
    const error = failed(await client.complete(fx.config, request({ signal: controller.signal })));
    expect(error).toMatchObject({ cancelled: true, discardedUsage: [{ input: 100, output: 300 }] });
    expect(failureKind(error)).toBe('cancelled');
    expect(sends()).toBe(1);
  });

  it('ends complete() as cancelled when shutdown() runs, and shutdown still returns', async () => {
    let closing: Promise<void> | undefined;
    const { client, fx, sends } = stubbed((c) => {
      closing = c.shutdown();
    });
    const error = failed(await client.complete(fx.config, request()));
    expect(error).toMatchObject({ cancelled: true, discardedUsage: [{ output: 300 }] });
    expect(failureKind(error)).toBe('cancelled');
    expect(sends()).toBe(1);
    await closing;
  });

  it('ends stream() as one cancelled error when the caller aborts', async () => {
    const controller = new AbortController();
    const { client, fx, sends } = stubbed(() => controller.abort());
    const events = await collectEvents(
      client.stream(fx.config, request({ signal: controller.signal })),
    );
    expect(events.map((e) => e.type)).toEqual(['error']);
    expect(events[0]).toMatchObject({
      error: { cancelled: true, discardedUsage: [{ output: 300 }] },
    });
    expect(sends()).toBe(1);
  });

  it('ends stream() as one cancelled error when shutdown() runs', async () => {
    let closing: Promise<void> | undefined;
    const { client, fx, sends } = stubbed((c) => {
      closing = c.shutdown();
    });
    const events = await collectEvents(client.stream(fx.config, request()));
    expect(events.map((e) => e.type)).toEqual(['error']);
    expect(events[0]).toMatchObject({ error: { cancelled: true } });
    expect(sends()).toBe(1);
    await closing;
  });
});

describe('ModelResponse.effort (what became of the reasoning-effort field)', () => {
  const reply = { reply: textReply('ok') };

  it('is sent when the provider takes the field', async () => {
    const { client, fx } = await setup([reply]);
    const result = await client.complete(fx.config, modelRequest());
    expect(result).toMatchObject({ ok: true, value: { effort: 'sent' } });
  });

  it('is unsupported after the fallback, and for later calls of the same tier', async () => {
    const { client, fx } = await setup([rejectsEffort(), reply], { config: { tier: 'writer' } });
    const first = await client.complete(fx.config, modelRequest());
    const second = await client.complete(fx.config, modelRequest());
    expect(first).toMatchObject({ ok: true, value: { effort: 'unsupported' } });
    expect(second).toMatchObject({ ok: true, value: { effort: 'unsupported' } });
  });

  it('is unsupported when the tier is stored as not supporting it', async () => {
    const { client, fx } = await setup([reply], { config: { reasoningEffortSupported: false } });
    const result = await client.complete(fx.config, modelRequest());
    expect(result).toMatchObject({ ok: true, value: { effort: 'unsupported' } });
  });

  it('is value_rejected when the provider only disliked the value', async () => {
    const { client, fx, unsupported } = await setup(
      [
        rejectsEffort("Invalid value: 'low'. Supported values for reasoning_effort are: 'none'."),
        reply,
      ],
      { config: { tier: 'writer' } },
    );
    const result = await client.complete(fx.config, modelRequest());
    expect(result).toMatchObject({ ok: true, value: { effort: 'value_rejected' } });
    expect(unsupported).toEqual([]);
  });

  it('is by_setting when omit_fields removes the field', async () => {
    const { client, fx } = await setup([reply], {
      settings: { omitFields: ['reasoning_effort'] },
    });
    const result = await client.complete(fx.config, modelRequest());
    expect(result).toMatchObject({ ok: true, value: { effort: 'by_setting' } });
  });

  it('is on the done event of a stream too', async () => {
    const { client, fx } = await setup([reply]);
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    const done = events.find((e) => e.type === 'done');
    expect(done).toMatchObject({ response: { effort: 'sent' } });
  });
});

describe('ModelCallConfig.lengthRetry: false', () => {
  const cut = { reply: { text: '', finish: 'length' as const, usage: { promptTokens: 77 } } };

  it('returns an empty length reply as it is, in one request', async () => {
    const { client, fx, server } = await setup([cut], { config: { lengthRetry: false } });
    const result = await client.complete(fx.config, modelRequest());
    expect(result).toMatchObject({
      ok: true,
      value: { text: '', finish: 'length', usage: { input: 77 } },
    });
    expect(server.requests).toHaveLength(1);
  });

  it('still doubles the limit and asks again by default', async () => {
    const { client, fx, server } = await setup([cut]);
    const result = await client.complete(fx.config, modelRequest());
    expect(result.ok).toBe(false);
    expect(server.requests).toHaveLength(2);
  });

  it('does the same for a stream', async () => {
    const { client, fx, server } = await setup([cut], { config: { lengthRetry: false } });
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(events.at(-1)).toMatchObject({ type: 'done', response: { finish: 'length' } });
    expect(server.requests).toHaveLength(1);
  });
});
