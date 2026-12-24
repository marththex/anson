import {
  errorReply,
  jsonReply,
  startFakeLlm,
  textReply,
  toolCallReply,
} from '../../../test/support/fake-llm';
import type { FakeLlm, FakeLlmReply, FakeLlmScript } from '../../../test/support/fake-llm';
import { modelRequest, providerFixture } from '../../../test/support/provider-fixtures';
import type { ProviderFixtureOptions } from '../../../test/support/provider-fixtures';
import { clearRegisteredSecrets } from '../security/redact.js';
import {
  chatCompletionsAdapter,
  mapFinishReason,
  parseChatCompletionsReply,
  parseToolArguments,
} from './chat-completions.js';
import { createModelRuntime } from './model-client.js';
import type { ModelRuntime } from './model-client.js';
import type { ModelResponse } from './types.js';

let fake: FakeLlm | undefined;
let runtime: ModelRuntime | undefined;

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await fake?.stop();
  fake = undefined;
  clearRegisteredSecrets();
});

async function setup(
  scripts: FakeLlmScript[],
  options: ProviderFixtureOptions = {},
): Promise<{
  fx: ReturnType<typeof providerFixture>;
  client: ModelRuntime['client'];
  fake: FakeLlm;
}> {
  fake = await startFakeLlm({ scripts });
  const fx = providerFixture(fake.baseUrl, options);
  const created = createModelRuntime({
    network: { caBundlePaths: [] },
    keys: { encryptionKey: fx.key },
    httpDeps: { sleep: () => Promise.resolve() },
  });
  if (!created.ok) throw new Error(created.error.message);
  runtime = created.value;
  return { fx, client: created.value.client, fake };
}

function parsed(text: string): ModelResponse {
  const result = parseChatCompletionsReply(text);
  if (!result.ok) throw new Error(`expected a parse: ${result.error.message}`);
  return result.value;
}

function reply(message: Record<string, unknown>, rest: Record<string, unknown> = {}): string {
  return JSON.stringify({
    choices: [{ message: { role: 'assistant', ...message }, finish_reason: 'stop' }],
    ...rest,
  });
}

describe('parseChatCompletionsReply', () => {
  it('reads text, usage and the finish reason', () => {
    const r = parsed(
      reply(
        { content: 'Hello' },
        {
          usage: {
            prompt_tokens: 120,
            completion_tokens: 7,
            prompt_tokens_details: { cached_tokens: 100 },
          },
        },
      ),
    );
    expect(r).toEqual({
      text: 'Hello',
      toolCalls: [],
      reasoning: [],
      usage: { input: 120, output: 7, cached: 100, estimated: false },
      finish: 'stop',
    });
  });

  it('joins content parts and treats null content as empty', () => {
    expect(
      parsed(
        reply({
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
        }),
      ).text,
    ).toBe('ab');
    expect(parsed(reply({ content: null })).text).toBe('');
  });

  describe('tool calls', () => {
    const call = (args: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      content: null,
      tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'move', arguments: args }, ...extra },
      ],
    });

    it('parses JSON arguments and finishes with tool_calls', () => {
      const r = parsed(
        JSON.stringify({
          choices: [{ message: call('{"key":"X-1","n":2}'), finish_reason: 'tool_calls' }],
        }),
      );
      expect(r.toolCalls).toEqual([{ id: 'c1', name: 'move', arguments: { key: 'X-1', n: 2 } }]);
      expect(r.finish).toBe('tool_calls');
    });

    it.each([
      ['invalid JSON stays the raw string', '{"key": "X-1"', '{"key": "X-1"'],
      ['plain text stays the raw string', 'not json at all', 'not json at all'],
      ['empty arguments mean no arguments', '', {}],
      ['whitespace arguments mean no arguments', '  ', {}],
      ['a JSON scalar is kept as parsed', '42', 42],
      ['an object (some servers) is kept', { a: 1 }, { a: 1 }],
      ['missing arguments mean no arguments', undefined, {}],
    ])('%s', (_name, args, expected) => {
      const r = parsed(reply(call(args)));
      expect(r.toolCalls[0]?.arguments).toEqual(expected);
    });

    it('numbers a call that has no id and keeps several in order', () => {
      const r = parsed(
        reply({
          content: 'thinking out loud',
          tool_calls: [
            { function: { name: 'a', arguments: '{}' } },
            { id: 'x', function: { name: 'b', arguments: '{}' } },
          ],
        }),
      );
      expect(r.toolCalls.map((c) => [c.id, c.name])).toEqual([
        [expect.stringMatching(/^call_[0-9a-f]{8}_0$/), 'a'],
        ['x', 'b'],
      ]);
      expect(r.text).toBe('thinking out loud');
    });
  });

  it.each([
    ['stop', false, 'stop'],
    ['stop', true, 'tool_calls'],
    ['tool_calls', true, 'tool_calls'],
    ['function_call', true, 'tool_calls'],
    ['tool_calls', false, 'stop'],
    ['function_call', false, 'stop'],
    ['length', false, 'length'],
    ['content_filter', false, 'filtered'],
    ['error', false, 'error'],
    [null, false, 'stop'],
    [undefined, true, 'tool_calls'],
    ['some_new_reason', false, 'stop'],
  ] as const)('maps finish_reason %s (tool calls: %s) to %s', (reason, hasCalls, expected) => {
    expect(mapFinishReason(reason, hasCalls)).toBe(expected);
  });

  it('makes ids for id-less calls that differ from reply to reply', () => {
    const body = reply({
      content: null,
      tool_calls: [{ function: { name: 'a', arguments: '{}' } }],
    });
    const ids = new Set([parsed(body), parsed(body), parsed(body)].map((r) => r.toolCalls[0]?.id));
    expect(ids.size).toBe(3);
  });

  it.each([0, undefined])('treats prompt_tokens %s as estimated usage', (promptTokens) => {
    const r = parsed(
      reply({ content: 'x' }, { usage: { prompt_tokens: promptTokens, completion_tokens: 6 } }),
    );
    expect(r.usage).toEqual({ input: 0, output: 6, cached: 0, estimated: true });
  });

  it('reports a refusal as filtered', () => {
    const r = parsed(reply({ content: null, refusal: 'I cannot help with that.' }));
    expect(r.finish).toBe('filtered');
  });

  it.each(['reasoning_content', 'reasoning'])('keeps reasoning text from %s', (field) => {
    const r = parsed(reply({ content: 'answer', [field]: 'I considered the options.' }));
    expect(r.reasoning).toEqual([{ type: 'reasoning_text', text: 'I considered the options.' }]);
    expect(r.text).toBe('answer');
  });

  it('marks a reply without usage as estimated, with zeros', () => {
    expect(parsed(reply({ content: 'x' })).usage).toEqual({
      input: 0,
      output: 0,
      cached: 0,
      estimated: true,
    });
  });

  it('never lets cached tokens exceed the prompt tokens', () => {
    const r = parsed(
      reply(
        { content: 'x' },
        { usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 50 } } },
      ),
    );
    expect(r.usage).toMatchObject({ input: 10, cached: 10 });
  });

  describe('odd fields do not discard a good reply', () => {
    it.each([
      ['a string usage', 'many'],
      ['a negative count', { prompt_tokens: -5, completion_tokens: 3 }],
      ['a string count', { prompt_tokens: '12', completion_tokens: 3 }],
      ['an array', [1, 2]],
    ])('%s gives estimated usage', (_name, usage) => {
      const r = parsed(reply({ content: 'still here' }, { usage }));
      expect(r.text).toBe('still here');
      expect(r.usage).toMatchObject({ input: 0, cached: 0, estimated: true });
    });

    it('keeps a usable completion count when the prompt count is bad', () => {
      const r = parsed(
        reply({ content: 'x' }, { usage: { prompt_tokens: 'n/a', completion_tokens: 9 } }),
      );
      expect(r.usage).toEqual({ input: 0, output: 9, cached: 0, estimated: true });
    });

    it('ignores a bad cached count', () => {
      const r = parsed(
        reply(
          { content: 'x' },
          { usage: { prompt_tokens: 10, prompt_tokens_details: { cached_tokens: 'lots' } } },
        ),
      );
      expect(r.usage).toEqual({ input: 10, output: 0, cached: 0, estimated: false });
    });

    it.each([
      ['a number', 42, '42'],
      ['an array', [1, 2], '[1,2]'],
      ['true', true, 'true'],
    ])('tool arguments that are %s become raw text', (_name, args, expected) => {
      const r = parsed(
        reply({
          content: null,
          tool_calls: [{ id: 'a', function: { name: 'f', arguments: args } }],
        }),
      );
      expect(r.toolCalls[0]?.arguments).toBe(expected);
    });

    it('survives odd content, tool_calls and call entries', () => {
      expect(parsed(reply({ content: 5 })).text).toBe('');
      expect(parsed(reply({ content: 'a', tool_calls: 'nope' })).toolCalls).toEqual([]);
      const r = parsed(reply({ content: null, tool_calls: [null, 7, { function: 'x' }] }));
      expect(r.toolCalls.map((c) => [c.id, c.name, c.arguments])).toEqual([
        [expect.stringMatching(/_0$/), '', {}],
        [expect.stringMatching(/_1$/), '', {}],
        [expect.stringMatching(/_2$/), '', {}],
      ]);
      expect(r.finish).toBe('tool_calls');
    });
  });

  describe('an error object in a 200 keeps its classification', () => {
    const errorBody = (message: string): string => JSON.stringify({ error: { message } });

    it.each([
      [
        'context overflow',
        'This model maximum context length is 4096 tokens',
        'provider_context_overflow',
      ],
      ['a bad key', 'Incorrect API key provided', 'provider_auth'],
      ['anything else', 'model overloaded', 'provider_error'],
    ])('%s', (_name, message, code) => {
      const result = parseChatCompletionsReply(errorBody(message));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe(code);
      expect(result.error.status).toBeUndefined();
      expect(result.error.message).not.toContain(message);
    });
  });

  describe('bad replies', () => {
    it.each([
      ['an empty body', ''],
      ['text that is not JSON', 'PRIVATE-BODY <html>oops</html>'],
      ['JSON of the wrong shape', '{"hello":"world"}'],
      ['no choices', '{"choices":[]}'],
      ['a choice without a message', '{"choices":[{"finish_reason":"stop"}]}'],
    ])('%s is provider_bad_output and the body is not echoed', (_name, text) => {
      const result = parseChatCompletionsReply(text);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('provider_bad_output');
      expect(JSON.stringify(result.error)).not.toContain('PRIVATE-BODY');
    });

    it('treats an error object in a 200 as a provider error with a redacted prefix', () => {
      const result = parseChatCompletionsReply(
        JSON.stringify({ error: { message: 'model overloaded', type: 'server_error' } }),
      );
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('provider_error');
      expect(result.error.bodyPrefix).toContain('model overloaded');
    });
  });
});

describe('parseToolArguments', () => {
  it('is JSON.parse with the raw text as the fallback', () => {
    expect(parseToolArguments('{"a":[1,2]}')).toEqual({ a: [1, 2] });
    expect(parseToolArguments('{a:1}')).toBe('{a:1}');
    expect(parseToolArguments(null)).toEqual({});
  });
});

describe('chatCompletionsAdapter', () => {
  it('is the chat_completions format with the standard path', () => {
    expect(chatCompletionsAdapter).toMatchObject({
      format: 'chat_completions',
      defaultPath: '/chat/completions',
      effort: { bodyKey: 'reasoning_effort', mentions: ['reasoning_effort'] },
    });
    expect(chatCompletionsAdapter.readStream).toBeUndefined();
  });
});

describe('Chat Completions against the fake server', () => {
  it('returns text, tool calls (parsed and raw) and usage', async () => {
    const { client, fx } = await setup([
      {
        match: { lastUser: 'call a tool' },
        reply: {
          text: 'calling',
          toolCalls: [
            { name: 'get_item', arguments: { key: 'X-1' } },
            { name: 'bad_args', arguments: '{"unterminated' },
          ],
          usage: { promptTokens: 300, completionTokens: 12 },
        },
      },
      { reply: textReply('plain answer') },
    ]);
    const first = await client.complete(
      fx.config,
      modelRequest({ messages: [{ role: 'user', content: 'call a tool' }] }),
    );
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.text).toBe('calling');
    expect(first.value.finish).toBe('tool_calls');
    expect(first.value.toolCalls).toEqual([
      { id: 'call_0_0', name: 'get_item', arguments: { key: 'X-1' } },
      { id: 'call_0_1', name: 'bad_args', arguments: '{"unterminated' },
    ]);
    expect(first.value.usage).toEqual({ input: 300, output: 12, cached: 0, estimated: false });
    const second = await client.complete(fx.config, modelRequest());
    expect(second).toMatchObject({ ok: true, value: { text: 'plain answer', finish: 'stop' } });
  });

  it('keeps usage.input equal to prompt_tokens when the fake reports most of it as cached (D4-L1)', async () => {
    const { client, fx } = await setup([
      {
        reply: textReply('ok', {
          usage: { promptTokens: 2000, completionTokens: 4, cachedTokens: 1800 },
        }),
      },
    ]);
    const result = await client.complete(fx.config, modelRequest());
    if (!result.ok) throw new Error(result.error.message);
    // Not 2000 + 1800, not 2000 - 1800: the number the provider reported, unchanged.
    expect(result.value.usage).toEqual({ input: 2000, output: 4, cached: 1800, estimated: false });
  });

  it('parses structured output replies and reasoning text', async () => {
    const { client, fx } = await setup([
      {
        reply: jsonReply(
          { title: 'T', count: 2 },
          { reasoning: [{ text: 'let me think' }], reasoningField: 'reasoning' },
        ),
      },
    ]);
    const result = await client.complete(
      fx.config,
      modelRequest({
        responseSchema: { name: 'out', schema: { type: 'object', properties: {} } },
      }),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(JSON.parse(result.value.text)).toEqual({ title: 'T', count: 2 });
    expect(result.value.reasoning).toEqual([{ type: 'reasoning_text', text: 'let me think' }]);
  });

  it('sends the built body on the wire: system first, tools, schema, limits, effort', async () => {
    const { client, fx, fake: server } = await setup([{ reply: toolCallReply('t', {}) }]);
    await client.complete(
      fx.config,
      modelRequest({
        tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
        responseSchema: { name: 'out', schema: { type: 'object' } },
        reasoningEffort: 'medium',
        maxOutputTokens: 777,
        cacheKey: 'must-not-be-sent',
        stream: false,
      }),
    );
    const sent = server.requests[0];
    expect(sent?.path).toBe('/v1/chat/completions');
    expect(sent?.body).toMatchObject({
      model: 'fake-model',
      max_tokens: 777,
      reasoning_effort: 'medium',
      messages: [
        { role: 'system', content: 'You are a test assistant.' },
        { role: 'user', content: 'hello there' },
      ],
      response_format: { type: 'json_schema', json_schema: { name: 'out', strict: true } },
    });
    expect(sent?.rawBody).not.toMatch(
      /previous_response_id|conversation|prompt_cache_key|must-not-be-sent|"store"|"user":/,
    );
    expect(sent?.headers.accept).toBe('application/json');
  });

  it('applies extra_body over the body and omit_fields last, on the wire', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([{ reply: textReply('ok') }], {
      settings: {
        extraBody: { top_k: 20, max_tokens: 5, user: 'configured-user', prompt_cache_key: 'cfg' },
        omitFields: ['reasoning_effort', 'prompt_cache_key', 'not_present'],
      },
    });
    await client.complete(fx.config, modelRequest());
    expect(server.requests[0]?.body).toMatchObject({
      top_k: 20,
      max_tokens: 5,
      user: 'configured-user',
    });
    const sentBody = server.requests[0]?.body as Record<string, unknown>;
    expect(sentBody).not.toHaveProperty('reasoning_effort');
    expect(sentBody).not.toHaveProperty('prompt_cache_key');
  });

  it('sends max_completion_tokens when the provider omits max_tokens', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([{ reply: textReply('ok') }], {
      settings: { omitFields: ['max_tokens'] },
    });
    await client.complete(fx.config, modelRequest({ maxOutputTokens: 321 }));
    const sentBody = server.requests[0]?.body as Record<string, unknown>;
    expect(sentBody.max_completion_tokens).toBe(321);
    expect(sentBody).not.toHaveProperty('max_tokens');
  });

  it('sends earlier reasoning text on assistant messages only when a passback field is set', async () => {
    const history = modelRequest({
      messages: [
        { role: 'user', content: 'q' },
        {
          role: 'assistant',
          text: '',
          reasoning: [{ type: 'reasoning_text', text: 'earlier thought' }],
          toolCalls: [{ id: 'c1', name: 't', arguments: {} }],
        },
        { role: 'tool', callId: 'c1', content: 'result' },
      ],
    });
    const off = await setup([{ reply: textReply('ok') }]);
    await off.client.complete(off.fx.config, history);
    expect(off.fake.requests[0]?.rawBody).not.toContain('earlier thought');
    await runtime?.close();
    runtime = undefined;
    await fake?.stop();

    const on = await setup([{ reply: textReply('ok') }], {
      settings: { reasoningPassbackField: 'reasoning_content' },
    });
    await on.client.complete(on.fx.config, history);
    const messages = (on.fake.requests[0]?.body as { messages: Record<string, unknown>[] })
      .messages;
    expect(messages[2]).toMatchObject({ role: 'assistant', reasoning_content: 'earlier thought' });
  });
});

describe('auth variants on the wire', () => {
  const KEY = 'sk-auth-table-0123456789';

  it.each([
    [
      'Bearer',
      { authHeader: 'Authorization', authScheme: 'Bearer' },
      'authorization',
      `Bearer ${KEY}`,
    ],
    [
      'a custom scheme',
      { authHeader: 'Authorization', authScheme: 'Token' },
      'authorization',
      `Token ${KEY}`,
    ],
    [
      'an empty scheme (raw key)',
      { authHeader: 'Authorization', authScheme: '' },
      'authorization',
      KEY,
    ],
    ['a custom header name (api-key)', { authHeader: 'api-key', authScheme: '' }, 'api-key', KEY],
  ])('%s', async (_name, auth, header, expected) => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([{ reply: textReply('ok') }], {
      secret: KEY,
      settings: auth,
    });
    const result = await client.complete(fx.config, modelRequest());
    expect(result.ok).toBe(true);
    const headers = server.requests[0]?.headers ?? {};
    expect(headers[header]).toBe(expected);
    if (header === 'api-key') expect(headers.authorization).toBeUndefined();
  });

  it('sends no auth header for a provider without a key', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([{ reply: textReply('ok') }], { secret: null });
    await client.complete(fx.config, modelRequest());
    expect(server.requests[0]?.headers.authorization).toBeUndefined();
  });

  it('decrypts extra headers at call time and lets them win over built-in headers', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([{ reply: textReply('ok') }], {
      secret: KEY,
      extraHeaders: { 'X-Organization': 'org-7f3a9c21', 'x-tenant': 'tenant-42' },
    });
    await client.complete(fx.config, modelRequest());
    const headers = server.requests[0]?.headers ?? {};
    expect(headers['x-organization']).toBe('org-7f3a9c21');
    expect(headers['x-tenant']).toBe('tenant-42');
    expect(headers.authorization).toBe(`Bearer ${KEY}`);
    // The row holds only ciphertext.
    expect(JSON.stringify(fx.config.provider)).not.toContain('org-7f3a9c21');
    expect(JSON.stringify(fx.config.provider)).not.toContain(KEY);
  });
});

/** A 200 reply whose body is the given JSON (the fake's error reply, with status 200). */
function okBody(body: unknown): FakeLlmReply {
  return errorReply(200, { body });
}

describe('a 200 reply with an error body never leaks credentials', () => {
  const KEY = 'sk-leak-probe-0123456789abcdef';
  const ORG = 'org-7f3a9c21';
  const SHORT = 'abc1234';

  function allText(error: unknown): string {
    return JSON.stringify(error);
  }

  it('masks the key and extra-header values in every field of the error', async () => {
    const { client, fx } = await setup(
      [
        {
          reply: okBody({
            error: {
              message: `Incorrect API key provided: ${KEY} for org ${ORG} and tenant ${SHORT}`,
              type: 'x',
            },
          }),
        },
      ],
      { secret: KEY, extraHeaders: { 'X-Org': ORG, 'X-Tenant': SHORT } },
    );
    const result = await client.complete(fx.config, modelRequest());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const text = allText(result.error);
    for (const secret of [KEY, ORG, SHORT]) expect(text).not.toContain(secret);
    expect(result.error.bodyPrefix).toContain('[redacted]');
    expect(result.error.code).toBe('provider_auth');
  });

  it('masks them in an error that carries no classification wording', async () => {
    const { client, fx } = await setup([{ reply: okBody({ error: { message: `seen ${KEY}` } }) }], {
      secret: KEY,
    });
    const result = await client.complete(fx.config, modelRequest());
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(allText(result.error)).not.toContain(KEY);
    expect(result.error).toMatchObject({ code: 'provider_error' });
  });
});
