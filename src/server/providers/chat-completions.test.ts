import { jsonReply, startFakeLlm, textReply, toolCallReply } from '../../../test/support/fake-llm';
import type { FakeLlm, FakeLlmScript } from '../../../test/support/fake-llm';
import {
  chatCompletionsContract,
  defineFormatContract,
} from '../../../test/support/format-contract';
import { modelRequest, providerFixture } from '../../../test/support/provider-fixtures';
import type { ProviderFixtureOptions } from '../../../test/support/provider-fixtures';
import { clearRegisteredSecrets } from '../security/redact.js';
import {
  chatCompletionsAdapter,
  mapFinishReason,
  parseChatCompletionsReply,
} from './chat-completions.js';
import { parseToolArguments } from './tool-args.js';
import { createModelRuntime } from './model-client.js';
import type { ModelRuntime } from './model-client.js';
import type { ModelResponse } from './types.js';
import { collectEvents, textOf } from '../../../test/support/provider-streams';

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

    it.each([
      ['null', null],
      ['false', false],
      ['an empty object', {}],
      ['an empty string', ''],
    ])('does not treat error: %s on a good reply as a failure', (_name, error) => {
      const result = parseChatCompletionsReply(reply({ content: 'fine' }, { error }));
      expect(result).toMatchObject({ ok: true, value: { text: 'fine' } });
    });

    it('treats a non-empty error string in a 200 as a provider error', () => {
      const result = parseChatCompletionsReply(JSON.stringify({ error: 'model overloaded' }));
      expect(result).toMatchObject({ ok: false, error: { code: 'provider_error' } });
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

describe('parseChatCompletionsReply tool call cap', () => {
  const calls = (count: number): unknown[] =>
    Array.from({ length: count }, (_, i) => ({
      id: `c${i}`,
      type: 'function',
      function: { name: 'f', arguments: '{}' },
    }));

  it('accepts 128 tool calls in a whole reply and fails 129 as provider_bad_output', () => {
    expect(parsed(reply({ content: null, tool_calls: calls(128) })).toolCalls).toHaveLength(128);
    const result = parseChatCompletionsReply(reply({ content: null, tool_calls: calls(129) }));
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
  });
});

describe('parseToolArguments', () => {
  it('is JSON.parse with the raw text as the fallback', () => {
    expect(parseToolArguments('{"a":[1,2]}')).toEqual({ a: [1, 2] });
    expect(parseToolArguments('{a:1}')).toBe('{a:1}');
    expect(parseToolArguments(null)).toEqual({});
  });

  it('keeps arguments nested deeper than 64 as the raw text (B-L7), without recursing', () => {
    const nested = (depth: number): string => '['.repeat(depth) + ']'.repeat(depth);
    expect(parseToolArguments(nested(64))).toEqual(JSON.parse(nested(64)));
    expect(parseToolArguments(nested(65))).toBe(nested(65));
    expect(parseToolArguments(nested(200_000))).toBe(nested(200_000));
    // Brackets inside strings are not nesting, and an escaped quote does not end the string.
    const inString = JSON.stringify({ text: '['.repeat(500) + '\\"' + '{'.repeat(500) });
    expect(parseToolArguments(inString)).toEqual(JSON.parse(inString));
    expect(parseToolArguments(`{"a":${nested(70)}}`)).toBe(`{"a":${nested(70)}}`);
  });

  it('applies the depth cap to arguments that are already an object, without recursing', () => {
    const nested = (depth: number): Record<string, unknown> => {
      let node: Record<string, unknown> = {};
      for (let i = 1; i < depth; i++) node = { a: node };
      return node;
    };
    const ok = nested(64);
    expect(parseToolArguments(ok)).toBe(ok);
    expect(typeof parseToolArguments(nested(65))).toBe('string');
    expect(typeof parseToolArguments(nested(100_000))).toBe('string');
    // Arrays count too, and a wide shallow object is fine.
    let arr: unknown[] = [];
    for (let i = 0; i < 100_000; i++) arr = [arr];
    expect(typeof parseToolArguments({ list: arr })).toBe('string');
    const wide = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, [i]]));
    expect(parseToolArguments(wide)).toBe(wide);
  });
});

describe('chatCompletionsAdapter', () => {
  it('is the chat_completions format with the standard path', () => {
    expect(chatCompletionsAdapter).toMatchObject({
      format: 'chat_completions',
      defaultPath: '/chat/completions',
      effort: { bodyKey: 'reasoning_effort', mentions: ['reasoning_effort'] },
    });
    expect(chatCompletionsAdapter.readStream).toBeInstanceOf(Function);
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

describe('Chat Completions streams against the fake server', () => {
  it('asks for usage in the stream, and reads it from the last chunk like a whole reply', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([
      {
        reply: textReply('counted', {
          usage: { promptTokens: 2000, completionTokens: 4, cachedTokens: 1800 },
        }),
      },
    ]);
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(server.requests[0]?.body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      response: { usage: { input: 2000, output: 4, cached: 1800, estimated: false } },
    });
  });

  it('keeps reasoning text from reasoning_content and reasoning deltas, and sends it back when a passback field is set', async () => {
    for (const field of ['reasoning_content', 'reasoning'] as const) {
      const {
        client,
        fx,
        fake: server,
      } = await setup(
        [
          {
            match: { hasToolResults: false },
            reply: {
              reasoning: [{ text: 'a long thought' }],
              reasoningField: field,
              toolCalls: [{ id: 'c1', name: 'get_item', arguments: { key: 'X-1' } }],
              chunkSize: 3,
            },
          },
          { match: { hasToolResults: true }, reply: textReply('done') },
        ],
        { settings: { reasoningPassbackField: 'reasoning' } },
      );
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      const first = events.at(-1);
      if (first?.type !== 'done') throw new Error('no done');
      expect(textOf(events)).toBe('');
      expect(first.response.reasoning).toEqual([
        { type: 'reasoning_text', text: 'a long thought' },
      ]);
      const call = first.response.toolCalls[0];
      if (call === undefined) throw new Error('no call');
      const second = await collectEvents(
        client.stream(
          fx.config,
          modelRequest({
            messages: [
              { role: 'user', content: 'hello there' },
              {
                role: 'assistant',
                text: '',
                toolCalls: first.response.toolCalls,
                reasoning: first.response.reasoning,
              },
              { role: 'tool', callId: call.id, content: 'status: Review' },
            ],
          }),
        ),
      );
      expect(second.at(-1)).toMatchObject({ type: 'done', response: { text: 'done' } });
      const messages = (server.requests[1]?.body as { messages: Record<string, unknown>[] })
        .messages;
      expect(messages[2]).toMatchObject({ role: 'assistant', reasoning: 'a long thought' });
      await runtime?.close();
      runtime = undefined;
      await fake?.stop();
      fake = undefined;
    }
  });

  it('reads Ollama-style streams: a tool call sent whole, with no ids and no usage chunk', async () => {
    const { client, fx } = await setup([
      {
        reply: {
          toolCalls: [{ id: 'c1', name: 'get_item', arguments: { key: 'X-1' } }],
          toolCallStyle: 'single',
          mode: 'ndjson',
        },
      },
    ]);
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      streamFormat: 'ndjson',
      response: {
        finish: 'tool_calls',
        toolCalls: [{ id: 'c1', name: 'get_item', arguments: { key: 'X-1' } }],
      },
    });
  });
});

defineFormatContract(chatCompletionsContract);
