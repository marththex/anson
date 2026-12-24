import { errorReply, startFakeLlm, textReply, toolCallReply } from '../../../test/support/fake-llm';
import type { FakeLlm, FakeLlmScript, RecordedRequest } from '../../../test/support/fake-llm';
import { defineFormatContract, responsesContract } from '../../../test/support/format-contract';
import { modelRequest, providerFixture } from '../../../test/support/provider-fixtures';
import type { ProviderFixtureOptions } from '../../../test/support/provider-fixtures';
import { clearRegisteredSecrets } from '../security/redact.js';
import { createModelRuntime } from './model-client.js';
import type { ModelRuntime } from './model-client.js';
import { collectEvents } from '../../../test/support/provider-streams';
import { WORD_END } from './errors.js';
import {
  EFFORT_MENTIONS,
  buildResponsesBody,
  MIN_OUTPUT_TOKENS,
  parseResponsesObject,
  mapResponsesFinish,
  parseResponsesReply,
  responsesAdapter,
} from './responses.js';
import type {
  BodyOptions,
  CanonicalMessage,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelTier,
} from './types.js';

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
  unsupported: ModelTier[];
}> {
  fake = await startFakeLlm({ scripts });
  const fx = providerFixture(fake.baseUrl, {
    ...options,
    settings: { apiFormat: 'responses', path: '/responses', ...options.settings },
  });
  const unsupported: ModelTier[] = [];
  const created = createModelRuntime({
    network: { caBundlePaths: [] },
    keys: { encryptionKey: fx.key },
    onReasoningEffortUnsupported: (tier) => {
      unsupported.push(tier);
    },
    httpDeps: { sleep: () => Promise.resolve() },
  });
  if (!created.ok) throw new Error(created.error.message);
  runtime = created.value;
  return { fx, client: created.value.client, fake, unsupported };
}

function parsed(body: unknown): ModelResponse {
  const result = parseResponsesReply(JSON.stringify(body));
  if (!result.ok) throw new Error(`expected a parse: ${result.error.message}`);
  return result.value;
}

function message(text: string): Record<string, unknown> {
  return {
    type: 'message',
    id: 'msg_1',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [] }],
  };
}

function functionCall(args: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'move',
    arguments: args,
    status: 'completed',
    ...extra,
  };
}

const OPTIONS: BodyOptions = {
  model: 'm',
  stream: false,
  sendReasoningEffort: true,
  tokenLimitField: 'max_tokens',
  reasoningPassbackField: null,
};

function built(
  request = modelRequest(),
  options: Partial<BodyOptions> = {},
): Record<string, unknown> {
  const result = buildResponsesBody(request, { ...OPTIONS, ...options });
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

describe('buildResponsesBody', () => {
  it('builds the body of design 9.3', () => {
    const body = built(
      modelRequest({
        system: 'SYSTEM',
        tools: [{ name: 't', description: 'does t', parameters: { type: 'object' } }],
        responseSchema: { name: 'out', schema: { type: 'object' } },
        reasoningEffort: 'medium',
        maxOutputTokens: 777,
        cacheKey: 'anson:7:writer',
      }),
    );
    expect(body).toEqual({
      model: 'm',
      instructions: 'SYSTEM',
      input: [{ role: 'user', content: 'hello there' }],
      tools: [
        {
          type: 'function',
          name: 't',
          description: 'does t',
          parameters: { type: 'object' },
          strict: false,
        },
      ],
      text: {
        format: { type: 'json_schema', name: 'out', schema: { type: 'object' }, strict: true },
      },
      reasoning: { effort: 'medium' },
      max_output_tokens: 777,
      store: false,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'anson:7:writer',
    });
  });

  it('raises a token limit below the API minimum of 16 (a probe asks for 1)', () => {
    expect(built(modelRequest({ maxOutputTokens: 1 })).max_output_tokens).toBe(MIN_OUTPUT_TOKENS);
    expect(MIN_OUTPUT_TOKENS).toBe(16);
    expect(built(modelRequest({ maxOutputTokens: 16 })).max_output_tokens).toBe(16);
    expect(built(modelRequest({ maxOutputTokens: 4096 })).max_output_tokens).toBe(4096);
  });

  it.each([
    ['omit_fields removes reasoning', { omitFields: ['reasoning'] }, false],
    ['omit_fields removes something else', { omitFields: ['top_p'] }, true],
    [
      'extra_body replaces reasoning with one that has no effort',
      { extraBody: { reasoning: { summary: 'auto' } } },
      false,
    ],
    ['extra_body sets effort none', { extraBody: { reasoning: { effort: 'none' } } }, false],
    [
      'extra_body replaces reasoning with a value that is not an object',
      { extraBody: { reasoning: 'x' } },
      false,
    ],
    [
      'extra_body sets an effort',
      { extraBody: { reasoning: { effort: 'low', summary: 'auto' } } },
      true,
    ],
    ['extra_body adds an unrelated field', { extraBody: { top_k: 3 } }, true],
  ])('include when %s: %s', (_name, options, included) => {
    const body = built(modelRequest({ reasoningEffort: 'high' }), options);
    expect('include' in body).toBe(included);
  });

  it('refuses an empty system prompt', () => {
    const result = buildResponsesBody(modelRequest({ system: '  ' }), OPTIONS);
    expect(result.ok).toBe(false);
  });

  it('leaves out what is not asked for', () => {
    const body = built();
    for (const key of ['tools', 'text', 'prompt_cache_key', 'stream', 'previous_response_id']) {
      expect(body).not.toHaveProperty(key);
    }
  });

  it('asks for encrypted reasoning only when the effort is not none', () => {
    expect(built(modelRequest({ reasoningEffort: 'low' }))).toMatchObject({
      reasoning: { effort: 'low' },
      include: ['reasoning.encrypted_content'],
    });
    const none = built(modelRequest({ reasoningEffort: 'none' }));
    expect(none).toMatchObject({ reasoning: { effort: 'none' } });
    expect(none).not.toHaveProperty('include');
  });

  it('leaves out reasoning and include when the effort field is not sent', () => {
    const body = built(modelRequest({ reasoningEffort: 'high' }), { sendReasoningEffort: false });
    expect(body).not.toHaveProperty('reasoning');
    expect(body).not.toHaveProperty('include');
  });

  it('asks for a stream only when streaming, with no stream_options', () => {
    const body = built(modelRequest(), { stream: true });
    expect(body.stream).toBe(true);
    expect(body).not.toHaveProperty('stream_options');
  });

  it('keeps the first messages first: blocks 4 and 5 are the first user input items', () => {
    const body = built(
      modelRequest({
        messages: [
          { role: 'user', content: 'BLOCK-4 team notes (data)' },
          { role: 'user', content: 'BLOCK-5 volatile state' },
          { role: 'user', content: 'conversation turn' },
        ],
      }),
    );
    expect(body.input).toEqual([
      { role: 'user', content: 'BLOCK-4 team notes (data)' },
      { role: 'user', content: 'BLOCK-5 volatile state' },
      { role: 'user', content: 'conversation turn' },
    ]);
  });

  describe('assistant turns', () => {
    const rs = {
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      encrypted_content: 'ENC-1',
      unknown_future_field: { nested: [1, 2] },
    };

    it('puts reasoning first, then the text, then the calls; results as function_call_output', () => {
      const body = built(
        modelRequest({
          messages: [
            { role: 'user', content: 'q' },
            {
              role: 'assistant',
              text: 'let me look',
              reasoning: [rs],
              toolCalls: [
                { id: 'c1', name: 'a', arguments: { x: 1 } },
                { id: 'c2', name: 'b', arguments: '{"raw' },
                { id: 'c3', name: 'c', arguments: undefined },
              ],
            },
            { role: 'tool', callId: 'c1', content: 'r1' },
            { role: 'tool', callId: 'c2', content: 'r2' },
          ],
        }),
      );
      expect(body.input).toEqual([
        { role: 'user', content: 'q' },
        rs,
        { role: 'assistant', content: 'let me look' },
        { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{"x":1}' },
        { type: 'function_call', call_id: 'c2', name: 'b', arguments: '{"raw' },
        { type: 'function_call', call_id: 'c3', name: 'c', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: 'r1' },
        { type: 'function_call_output', call_id: 'c2', output: 'r2' },
      ]);
    });

    it('sends the reasoning item object itself, unchanged', () => {
      const body = built(
        modelRequest({ messages: [{ role: 'assistant', text: 'answer', reasoning: [rs] }] }),
      );
      const [sent] = body.input as unknown[];
      expect(sent).toBe(rs);
    });

    it('sends no reasoning for a turn with no text and no calls (it would have no following item)', () => {
      const body = built(
        modelRequest({
          messages: [
            { role: 'user', content: 'q' },
            { role: 'assistant', text: '', reasoning: [rs] },
            { role: 'user', content: 'again' },
          ],
        }),
      );
      expect(body.input).toEqual([
        { role: 'user', content: 'q' },
        { role: 'user', content: 'again' },
      ]);
    });

    it('sends reasoning before a turn that has only calls', () => {
      const body = built(
        modelRequest({
          messages: [
            {
              role: 'assistant',
              text: '',
              reasoning: [rs],
              toolCalls: [{ id: 'c1', name: 'a', arguments: {} }],
            },
          ],
        }),
      );
      expect(body.input).toEqual([
        rs,
        { type: 'function_call', call_id: 'c1', name: 'a', arguments: '{}' },
      ]);
    });

    it('ignores a reasoning value that is not a list (history comes from stored JSON)', () => {
      for (const reasoning of ['x', 5, { type: 'reasoning' }, null]) {
        const body = built(
          modelRequest({
            messages: [
              { role: 'assistant', text: 'a', reasoning: reasoning as unknown as unknown[] },
            ],
          }),
        );
        expect(body.input).toEqual([{ role: 'assistant', content: 'a' }]);
      }
    });

    it('does not send reasoning that cannot be sent back', () => {
      const body = built(
        modelRequest({
          messages: [
            {
              role: 'assistant',
              text: 'a',
              reasoning: [
                { type: 'reasoning', id: 'rs_plain', summary: [] },
                { type: 'reasoning', id: 'rs_empty', encrypted_content: '' },
                { type: 'reasoning_text', text: 'from chat completions' },
                'a string',
                null,
              ],
            },
          ],
        }),
      );
      expect(body.input).toEqual([{ role: 'assistant', content: 'a' }]);
    });
  });
});

describe('mapResponsesFinish', () => {
  it.each([
    ['completed', undefined, false, 'stop'],
    ['completed', undefined, true, 'tool_calls'],
    [undefined, undefined, true, 'tool_calls'],
    ['something_new', undefined, false, 'stop'],
    ['incomplete', 'max_output_tokens', false, 'length'],
    ['incomplete', 'max_output_tokens', true, 'length'],
    ['incomplete', 'content_filter', false, 'filtered'],
    ['incomplete', 'other', false, 'error'],
    ['incomplete', undefined, false, 'error'],
  ] as const)('%s / %s (calls: %s) is %s', (status, reason, calls, expected) => {
    expect(mapResponsesFinish(status, reason, calls)).toBe(expected);
  });
});

describe('parseResponsesReply', () => {
  it('reads text, usage and the finish reason', () => {
    expect(
      parsed({
        status: 'completed',
        output: [message('Hello')],
        usage: {
          input_tokens: 120,
          output_tokens: 7,
          input_tokens_details: { cached_tokens: 100 },
        },
      }),
    ).toEqual({
      text: 'Hello',
      toolCalls: [],
      reasoning: [],
      usage: { input: 120, output: 7, cached: 100, estimated: false },
      finish: 'stop',
    });
  });

  it('joins output_text parts and message items, and ignores other output item types', () => {
    const r = parsed({
      status: 'completed',
      output: [
        {
          type: 'message',
          content: [
            { type: 'output_text', text: 'a' },
            { type: 'output_text', text: 'b' },
          ],
        },
        { type: 'web_search_call', id: 'ws_1' },
        message('c'),
      ],
    });
    expect(r.text).toBe('abc');
  });

  it('accepts a message whose content is a plain string', () => {
    const r = parsed({ output: [{ type: 'message', content: 'plain' }] });
    expect(r.text).toBe('plain');
  });

  describe('function calls', () => {
    it('parses JSON arguments and finishes with tool_calls', () => {
      const r = parsed({
        status: 'completed',
        output: [functionCall('{"key":"X-1","n":2}')],
      });
      expect(r.toolCalls).toEqual([
        { id: 'call_1', name: 'move', arguments: { key: 'X-1', n: 2 } },
      ]);
      expect(r.finish).toBe('tool_calls');
    });

    it('keeps raw text that is not JSON and reads empty arguments as {}', () => {
      const r = parsed({
        output: [
          functionCall('{"unterminated', { call_id: 'a' }),
          functionCall('  ', { call_id: 'b' }),
          functionCall(undefined, { call_id: 'c' }),
          functionCall({ key: 'X-2' }, { call_id: 'd' }),
        ],
      });
      expect(r.toolCalls.map((c) => c.arguments)).toEqual([
        '{"unterminated',
        {},
        {},
        { key: 'X-2' },
      ]);
    });

    it('falls back to the item id, then to a made-up id that differs from reply to reply', () => {
      const body = {
        output: [
          functionCall('{}', { call_id: undefined, id: 'fc_x' }),
          functionCall('{}', { call_id: '', id: '' }),
          functionCall('{}', { call_id: undefined, id: undefined }),
        ],
      };
      const first = parsed(body).toolCalls.map((c) => c.id);
      const second = parsed(body).toolCalls.map((c) => c.id);
      expect(first[0]).toBe('fc_x');
      expect(first[1]).toMatch(/^call_[0-9a-f]{8}_1$/);
      expect(first[2]).toMatch(/^call_[0-9a-f]{8}_2$/);
      expect(second[1]).not.toBe(first[1]);
    });

    it('survives an odd call entry', () => {
      const r = parsed({ output: [functionCall('{}', { name: 42 }), 'junk', null, 7] });
      expect(r.toolCalls).toEqual([{ id: 'call_1', name: '', arguments: {} }]);
    });
  });

  it('stores reasoning items exactly as received, with their encrypted content', () => {
    const item = {
      type: 'reasoning',
      id: 'rs_1',
      summary: [{ type: 'summary_text', text: 'thinking' }],
      encrypted_content: 'ENC==',
      status: null,
      extra: { a: [1, { b: 2 }] },
    };
    const r = parsed({ output: [item, message('x')] });
    expect(r.reasoning).toEqual([item]);
    expect(JSON.stringify(r.reasoning)).toBe(JSON.stringify([item]));
  });

  it('reports a refusal with no other content as filtered', () => {
    const r = parsed({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }],
    });
    expect(r).toMatchObject({ text: '', finish: 'filtered' });
  });

  it('keeps a refusal that comes with text or a call as a normal reply', () => {
    const withText = parsed({
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'ok' }, { type: 'refusal' }] },
      ],
    });
    expect(withText.finish).toBe('stop');
    const withCall = parsed({
      output: [{ type: 'message', content: [{ type: 'refusal' }] }, functionCall('{}')],
    });
    expect(withCall.finish).toBe('tool_calls');
  });

  it('maps an incomplete reply by its reason', () => {
    expect(
      parsed({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: [message('part')],
      }),
    ).toMatchObject({ text: 'part', finish: 'length' });
    expect(
      parsed({
        status: 'incomplete',
        incomplete_details: { reason: 'content_filter' },
        output: [],
      }).finish,
    ).toBe('filtered');
    expect(parsed({ status: 'incomplete', incomplete_details: null, output: [] }).finish).toBe(
      'error',
    );
  });

  describe('usage (D4-L1)', () => {
    const usageOf = (usage: unknown): ModelResponse['usage'] =>
      parsed({ output: [message('x')], usage }).usage;

    it('keeps input_tokens unchanged; cached never changes it and never exceeds it', () => {
      expect(
        usageOf({
          input_tokens: 2000,
          output_tokens: 4,
          input_tokens_details: { cached_tokens: 1800 },
        }),
      ).toEqual({ input: 2000, output: 4, cached: 1800, estimated: false });
      expect(
        usageOf({
          input_tokens: 100,
          output_tokens: 1,
          input_tokens_details: { cached_tokens: 5000 },
        }).cached,
      ).toBe(100);
    });

    it.each([
      ['no usage', undefined],
      ['usage that is not an object', 'lots'],
      ['a zero input count', { input_tokens: 0, output_tokens: 9 }],
      ['no input count', { output_tokens: 9 }],
      ['a negative input count', { input_tokens: -3, output_tokens: 9 }],
      ['a non-numeric input count', { input_tokens: '12', output_tokens: 9 }],
    ])('marks %s as estimated with zeros', (_name, usage) => {
      const result = usageOf(usage);
      expect(result).toMatchObject({ input: 0, cached: 0, estimated: true });
    });

    it('keeps a usable output count when the input count is bad, and ignores a bad cached count', () => {
      expect(usageOf({ input_tokens: 0, output_tokens: 9 }).output).toBe(9);
      expect(
        usageOf({
          input_tokens: 50,
          output_tokens: 2,
          input_tokens_details: { cached_tokens: 'x' },
        }),
      ).toEqual({ input: 50, output: 2, cached: 0, estimated: false });
    });
  });

  describe('a failed response or an error object in a 200 keeps its classification', () => {
    const failedBody = (message: string, code = 'server_error'): string =>
      JSON.stringify({ status: 'failed', error: { code, message }, output: [] });

    it.each([
      [
        'context overflow',
        failedBody('This model maximum context length is 4096 tokens', 'context_length_exceeded'),
        'provider_context_overflow',
      ],
      ['a bad key', failedBody('Incorrect API key provided'), 'provider_auth'],
      ['anything else', failedBody('model overloaded'), 'provider_error'],
      [
        'an error object with a completed status',
        JSON.stringify({ status: 'completed', error: { message: 'model overloaded' }, output: [] }),
        'provider_error',
      ],
      [
        'an error object only',
        JSON.stringify({ error: { message: 'model overloaded' } }),
        'provider_error',
      ],
      [
        'a failed status with no error',
        JSON.stringify({ status: 'failed', output: [] }),
        'provider_error',
      ],
    ])('%s', (_name, body, code) => {
      const result = parseResponsesReply(body);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe(code);
      expect(result.error.status).toBeUndefined();
      expect(result.error.message).not.toContain('overloaded');
    });

    it('carries a redacted prefix of the provider text', () => {
      const result = parseResponsesReply(failedBody('model overloaded'));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.bodyPrefix).toContain('model overloaded');
    });

    it('is a provider error, not a caller cancel, when the provider cancelled the response', () => {
      const result = parseResponsesReply(JSON.stringify({ status: 'cancelled', output: [] }));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('provider_error');
      expect(result.error.cancelled).toBeUndefined();
    });
  });

  it.each([
    ['null', null],
    ['false', false],
    ['an empty object', {}],
    ['an empty string', ''],
  ])('does not treat error: %s on a good reply as a failure', (_name, error) => {
    const r = parsed({ status: 'completed', error, output: [message('fine')] });
    expect(r).toMatchObject({ text: 'fine', finish: 'stop' });
  });

  it('accepts 128 output items in a whole reply and fails 129 as provider_bad_output', () => {
    const items = (count: number): unknown[] =>
      Array.from({ length: count }, (_, i) => ({
        type: 'function_call',
        call_id: `c${i}`,
        name: 'f',
        arguments: '{}',
      }));
    const ok = parseResponsesReply(JSON.stringify({ status: 'completed', output: items(128) }));
    expect(ok).toMatchObject({ ok: true });
    const tooMany = parseResponsesReply(
      JSON.stringify({ status: 'completed', output: items(129) }),
    );
    expect(tooMany).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
  });

  it('parses an already-decoded response object (for a final stream event)', () => {
    const object = { status: 'completed', output: [message('hi')], usage: { input_tokens: 9 } };
    expect(parseResponsesObject(object, '')).toEqual(parseResponsesReply(JSON.stringify(object)));
    expect(parseResponsesObject('nope', '')).toMatchObject({
      ok: false,
      error: { code: 'provider_bad_output' },
    });
    expect(
      parseResponsesObject(
        { status: 'failed', error: { message: 'model overloaded' } },
        '{"error":{"message":"model overloaded"}}',
      ),
    ).toMatchObject({ ok: false, error: { code: 'provider_error' } });
  });

  it('treats a non-empty error string as a failure', () => {
    const result = parseResponsesReply(JSON.stringify({ error: 'model overloaded', output: [] }));
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_error' } });
  });

  it('treats status failed as a failure even when the error object is empty', () => {
    const result = parseResponsesReply(JSON.stringify({ status: 'failed', error: {}, output: [] }));
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_error' } });
  });

  describe('bad replies', () => {
    it.each([
      ['an empty body', ''],
      ['text that is not JSON', 'PRIVATE-BODY <html>oops</html>'],
      ['a JSON array', '[1,2]'],
      ['JSON null', 'null'],
      ['no output', '{"status":"completed"}'],
      ['output that is not a list', '{"output":"PRIVATE-BODY"}'],
      ['a response still queued', '{"status":"queued","output":[]}'],
      ['a response still running', '{"status":"in_progress","output":[]}'],
    ])('%s is provider_bad_output and the body is not echoed', (_name, text) => {
      const result = parseResponsesReply(text);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('provider_bad_output');
      expect(JSON.stringify(result.error)).not.toContain('PRIVATE-BODY');
    });
  });
});

describe('responsesAdapter', () => {
  it('is the responses format with the standard path and the nested effort field', () => {
    expect(responsesAdapter.format).toBe('responses');
    expect(responsesAdapter.defaultPath).toBe('/responses');
    expect(responsesAdapter.effort.bodyKey).toBe('reasoning');
    expect(responsesAdapter.effort.mentions).toEqual(expect.arrayContaining(['reasoning.effort']));
    expect(responsesAdapter.readStream).toBeInstanceOf(Function);
  });
});

function sentBody(server: FakeLlm, index = 0): Record<string, unknown> {
  return server.requests[index]?.body as Record<string, unknown>;
}

describe('Responses against the fake server', () => {
  it('sends the built body on the wire', async () => {
    const { client, fx, fake: server } = await setup([{ reply: toolCallReply('t', {}) }]);
    await client.complete(
      fx.config,
      modelRequest({
        tools: [{ name: 't', description: 'd', parameters: { type: 'object' } }],
        responseSchema: { name: 'out', schema: { type: 'object' } },
        reasoningEffort: 'medium',
        maxOutputTokens: 777,
        cacheKey: 'anson:1:writer',
      }),
    );
    const sent = server.requests[0];
    expect(sent?.path).toBe('/v1/responses');
    expect(sent?.body).toMatchObject({
      model: 'fake-model',
      instructions: 'You are a test assistant.',
      input: [{ role: 'user', content: 'hello there' }],
      max_output_tokens: 777,
      store: false,
      reasoning: { effort: 'medium' },
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'anson:1:writer',
      text: { format: { type: 'json_schema', name: 'out', strict: true } },
      tools: [{ type: 'function', name: 't' }],
    });
    expect(sent?.rawBody).not.toMatch(/previous_response_id|conversation|"stream"/);
    expect(server.requests[0]?.includesEncryptedReasoning).toBe(true);
  });

  it('applies extra_body over the body and omit_fields last, on the wire', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([{ reply: textReply('ok') }], {
      settings: {
        extraBody: { top_k: 20, store: true, prompt_cache_key: 'configured', metadata: { a: 1 } },
        omitFields: ['include', 'max_output_tokens', 'not_present'],
      },
    });
    await client.complete(fx.config, modelRequest({ cacheKey: 'built' }));
    const body = sentBody(server);
    expect(body).toMatchObject({
      top_k: 20,
      store: true,
      prompt_cache_key: 'configured',
      metadata: { a: 1 },
    });
    expect(body).not.toHaveProperty('include');
    expect(body).not.toHaveProperty('max_output_tokens');
  });

  it.each([
    ['store', { omitFields: ['store'] }],
    ['prompt_cache_key', { omitFields: ['prompt_cache_key'] }],
  ])('does not send %s when the provider omits it', async (field, settings) => {
    const { client, fx, fake: server } = await setup([{ reply: textReply('ok') }], { settings });
    await client.complete(fx.config, modelRequest({ cacheKey: 'anson:1:writer' }));
    expect(sentBody(server)).not.toHaveProperty(field);
  });

  it('sends no prompt_cache_key when the request has none', async () => {
    const { client, fx, fake: server } = await setup([{ reply: textReply('ok') }]);
    await client.complete(fx.config, modelRequest());
    expect(sentBody(server)).not.toHaveProperty('prompt_cache_key');
  });

  it('sends no include with effort none, and still sends the effort', async () => {
    const { client, fx, fake: server } = await setup([{ reply: textReply('ok') }]);
    await client.complete(fx.config, modelRequest({ reasoningEffort: 'none' }));
    expect(sentBody(server)).toMatchObject({ reasoning: { effort: 'none' } });
    expect(sentBody(server)).not.toHaveProperty('include');
  });

  it('keeps reasoning items that arrive without encrypted content, but does not send them back', async () => {
    const {
      client,
      fx,
      fake: server,
    } = await setup([
      {
        reply: {
          reasoning: [{ id: 'rs_p', text: 'plain' }],
          toolCalls: [{ name: 't', arguments: {} }],
        },
      },
      { reply: textReply('done') },
    ]);
    const first = await client.complete(fx.config, modelRequest({ reasoningEffort: 'none' }));
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.reasoning).toEqual([
      { type: 'reasoning', id: 'rs_p', summary: [{ type: 'summary_text', text: 'plain' }] },
    ]);
    const call = first.value.toolCalls[0];
    if (call === undefined) throw new Error('no call');
    await client.complete(
      fx.config,
      modelRequest({
        reasoningEffort: 'none',
        messages: [
          { role: 'user', content: 'q' },
          {
            role: 'assistant',
            text: '',
            toolCalls: first.value.toolCalls,
            reasoning: first.value.reasoning,
          },
          { role: 'tool', callId: call.id, content: 'r' },
        ],
      }),
    );
    expect(server.requests[1]?.rawBody).not.toContain('rs_p');
  });

  describe('reasoning pass-back in a tool loop (REQ-PROV-06)', () => {
    const FIRST_ITEMS = [
      {
        type: 'reasoning',
        id: 'rs_a',
        summary: [{ type: 'summary_text', text: 'first thought' }],
        encrypted_content: 'ENC-AAA/+==',
      },
      {
        type: 'reasoning',
        id: 'rs_b',
        summary: [],
        encrypted_content: 'ENC-BBB/+==',
      },
    ];

    it('sends the exact reasoning items of the first call with the second, in position', async () => {
      const {
        client,
        fx,
        fake: server,
      } = await setup([
        {
          match: { hasToolResults: false },
          reply: {
            reasoning: [
              { id: 'rs_a', text: 'first thought', encryptedContent: 'ENC-AAA/+==' },
              { id: 'rs_b', text: '', encryptedContent: 'ENC-BBB/+==' },
            ],
            text: 'looking',
            toolCalls: [{ id: 'call_x', name: 'get_item', arguments: { key: 'X-1' } }],
          },
        },
        { match: { hasToolResults: true }, reply: textReply('X-1 is in Review') },
      ]);
      const tools = [{ name: 'get_item', description: 'd', parameters: { type: 'object' } }];
      const request = (extra: Partial<ModelRequest> = {}) =>
        modelRequest({ tools, reasoningEffort: 'medium', ...extra });
      const first = await client.complete(
        fx.config,
        request({ messages: [{ role: 'user', content: 'where is X-1?' }] }),
      );
      if (!first.ok) throw new Error(first.error.message);
      expect(first.value.reasoning).toEqual(FIRST_ITEMS);

      const second = await client.complete(
        fx.config,
        request({
          messages: [
            { role: 'user', content: 'where is X-1?' },
            {
              role: 'assistant',
              text: first.value.text,
              toolCalls: first.value.toolCalls,
              reasoning: first.value.reasoning,
            },
            { role: 'tool', callId: 'call_x', content: 'status: Review' },
          ],
        }),
      );
      expect(second).toMatchObject({ ok: true, value: { text: 'X-1 is in Review' } });

      const input = (sentBody(server, 1).input ?? []) as unknown[];
      // Byte for byte in JSON terms: the items the first reply carried, in the same order.
      expect(JSON.stringify(input.slice(1, 3))).toBe(JSON.stringify(FIRST_ITEMS));
      expect(input).toEqual([
        { role: 'user', content: 'where is X-1?' },
        ...FIRST_ITEMS,
        { role: 'assistant', content: 'looking' },
        { type: 'function_call', call_id: 'call_x', name: 'get_item', arguments: '{"key":"X-1"}' },
        { type: 'function_call_output', call_id: 'call_x', output: 'status: Review' },
      ]);
      // The first call carried none: nothing to send back yet.
      expect(sentBody(server, 0).input).toEqual([{ role: 'user', content: 'where is X-1?' }]);
    });

    it('keeps the items of every earlier step of the loop, each before its own calls', async () => {
      const {
        client,
        fx,
        fake: server,
      } = await setup([
        {
          match: { hasToolResults: false },
          reply: {
            reasoning: [{ id: 'rs_1', text: 't1', encryptedContent: 'ENC-1' }],
            toolCalls: [{ id: 'c1', name: 'a', arguments: {} }],
          },
        },
        {
          match: { where: (r: RecordedRequest) => r.toolResults.length === 1 },
          reply: {
            reasoning: [{ id: 'rs_2', text: 't2', encryptedContent: 'ENC-2' }],
            toolCalls: [{ id: 'c2', name: 'b', arguments: {} }],
          },
        },
        { reply: textReply('end') },
      ]);
      const loop: CanonicalMessage[] = [{ role: 'user', content: 'go' }];
      let last: ModelResponse | undefined;
      for (let step = 0; step < 3; step++) {
        const result = await client.complete(fx.config, modelRequest({ messages: [...loop] }));
        if (!result.ok) throw new Error(result.error.message);
        last = result.value;
        if (result.value.toolCalls.length === 0) break;
        loop.push({
          role: 'assistant',
          text: result.value.text,
          toolCalls: result.value.toolCalls,
          reasoning: result.value.reasoning,
        });
        for (const call of result.value.toolCalls) {
          loop.push({ role: 'tool', callId: call.id, content: `result of ${call.name}` });
        }
      }
      expect(last?.text).toBe('end');
      const types = ((sentBody(server, 2).input ?? []) as { type?: string; id?: string }[]).map(
        (i) => i.type ?? 'message',
      );
      expect(types).toEqual([
        'message',
        'reasoning',
        'function_call',
        'function_call_output',
        'reasoning',
        'function_call',
        'function_call_output',
      ]);
      const ids = ((sentBody(server, 2).input ?? []) as { id?: string }[])
        .filter((i) => i.id !== undefined)
        .map((i) => i.id);
      expect(ids).toEqual(['rs_1', 'rs_2']);
    });
  });

  describe('the effort fallback with the nested field (D4-L2)', () => {
    const rejects = (message: string): FakeLlmScript => ({
      match: {
        where: (r: RecordedRequest) => {
          const body = r.body as { reasoning?: unknown; include?: unknown };
          return body.reasoning !== undefined;
        },
      },
      reply: errorReply(400, { message }),
    });

    it('retries once without reasoning and include, records the tier and calls the handler', async () => {
      const {
        client,
        fx,
        fake: server,
        unsupported,
      } = await setup(
        [
          rejects("Unsupported parameter: 'reasoning.effort' is not supported with this model."),
          { reply: textReply('fine') },
        ],
        { config: { tier: 'triage' } },
      );
      const result = await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }));
      expect(result).toMatchObject({ ok: true, value: { text: 'fine' } });
      expect(server.requests).toHaveLength(2);
      expect(sentBody(server, 0)).toMatchObject({
        reasoning: { effort: 'high' },
        include: ['reasoning.encrypted_content'],
      });
      const retry = sentBody(server, 1);
      expect(retry).not.toHaveProperty('reasoning');
      expect(retry).not.toHaveProperty('include');
      expect(retry).toMatchObject({ instructions: 'You are a test assistant.', store: false });
      expect(unsupported).toEqual(['triage']);
    });

    it('remembers the outcome: the next call does not send the field', async () => {
      const {
        client,
        fx,
        fake: server,
        unsupported,
      } = await setup(
        [rejects('Unknown parameter: reasoning.effort'), { reply: textReply('fine') }],
        { config: { tier: 'writer' } },
      );
      await client.complete(fx.config, modelRequest());
      await client.complete(fx.config, modelRequest());
      expect(server.requests).toHaveLength(3);
      expect(sentBody(server, 2)).not.toHaveProperty('reasoning');
      expect(unsupported).toEqual(['writer']);
    });

    it.each([
      'Unrecognized request argument supplied: reasoning',
      'Encrypted content is not supported with this model.',
    ])('records the tier as unsupported after: %s', async (wording) => {
      const {
        client,
        fx,
        fake: server,
        unsupported,
      } = await setup(
        [
          {
            match: { where: (r) => (r.body as { reasoning?: unknown }).reasoning !== undefined },
            reply: errorReply(400, { message: wording }),
          },
          { reply: textReply('fine') },
        ],
        { config: { tier: 'writer' } },
      );
      const result = await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }));
      expect(result.ok).toBe(true);
      expect(server.requests).toHaveLength(2);
      expect(sentBody(server, 1)).not.toHaveProperty('include');
      expect(unsupported).toEqual(['writer']);
    });

    it('retries once, without recording the tier, when the provider rejects the include value', async () => {
      const {
        client,
        fx,
        fake: server,
        unsupported,
      } = await setup(
        [
          rejects("Invalid value: 'reasoning.encrypted_content'. This model does not support it."),
          { reply: textReply('fine') },
        ],
        { config: { tier: 'writer' } },
      );
      const result = await client.complete(fx.config, modelRequest());
      expect(result.ok).toBe(true);
      expect(server.requests).toHaveLength(2);
      expect(unsupported).toEqual([]);
    });

    it.each([
      [
        'omit_fields removes reasoning (nothing is sent to reject)',
        { omitFields: ['reasoning'] },
        true,
      ],
      [
        'extra_body decides reasoning (removing ours would change nothing)',
        { extraBody: { reasoning: { effort: 'low' } } },
        false,
      ],
    ])('does not retry when %s', async (_name, settings, succeeds) => {
      const s = await setup(
        [
          {
            match: { where: (r) => (r.body as { reasoning?: unknown }).reasoning !== undefined },
            reply: errorReply(400, { message: 'Unknown parameter: reasoning.effort' }),
          },
          { reply: textReply('ok') },
        ],
        { settings, config: { tier: 'writer' } },
      );
      const result = await s.client.complete(s.fx.config, modelRequest());
      expect(result.ok).toBe(succeeds);
      expect(s.fake.requests).toHaveLength(1);
      expect(s.unsupported).toEqual([]);
    });

    describe('which wording names the effort field', () => {
      const NAMING = [
        "Unsupported parameter: 'reasoning.effort' is not supported with this model.",
        'Unrecognized request argument supplied: reasoning_effort',
        "Invalid value: 'reasoning.encrypted_content'. This model does not support it.",
        "Unknown parameter: 'reasoning'.",
        'Unknown parameter: "reasoning".',
        'Unknown parameter: reasoning',
        "Unrecognized parameter 'reasoning' in the request body",
        'Unrecognized parameter "reasoning" in the request body',
        'Encrypted content is not supported with this model.',
        'Unrecognized request argument supplied: reasoning',
      ];

      it('has a wording in this table for every entry of the mention list', () => {
        for (const mention of EFFORT_MENTIONS) {
          const phrase = mention.endsWith(WORD_END) ? mention.slice(0, -WORD_END.length) : mention;
          expect(NAMING.some((text) => text.toLowerCase().includes(phrase))).toBe(true);
        }
      });

      it.each(NAMING)('retries once without the field after: %s', async (wording) => {
        const {
          client,
          fx,
          fake: server,
        } = await setup(
          [
            {
              match: { where: (r) => (r.body as { reasoning?: unknown }).reasoning !== undefined },
              reply: errorReply(400, { message: wording }),
            },
            { reply: textReply('fine') },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, modelRequest());
        expect(result).toMatchObject({ ok: true, value: { text: 'fine' } });
        expect(server.requests).toHaveLength(2);
        expect(sentBody(server, 1)).not.toHaveProperty('reasoning');
      });

      it.each([
        "Item 'rs_123' of type 'reasoning' was provided without its required following item.",
        "Invalid 'input[2].encrypted_content': could not be decrypted or verified.",
        "Item 'rs_123' of type 'reasoning' was provided without its required 'summary' entry.",
        "Input item type 'reasoning' is not supported by this model.",
        'The encrypted content for item rs_1 could not be verified. Reason: Encrypted content organization_id did not match the target organization.',
        'Unknown parameter: reasoning_summary',
        'Unrecognized request argument supplied: reasoning_summary',
      ])('does not retry, record or remember anything after: %s', async (wording) => {
        const {
          client,
          fx,
          fake: server,
          unsupported,
        } = await setup([{ reply: errorReply(400, { message: wording }) }], {
          config: { tier: 'writer' },
        });
        const first = await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }));
        expect(first).toMatchObject({ ok: false, error: { status: 400 } });
        expect(server.requests).toHaveLength(1);
        expect(unsupported).toEqual([]);
        // Nothing was remembered: the next call still sends the effort and the encrypted include.
        await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }));
        expect(server.requests).toHaveLength(2);
        expect(sentBody(server, 1)).toMatchObject({
          reasoning: { effort: 'high' },
          include: ['reasoning.encrypted_content'],
        });
        expect(unsupported).toEqual([]);
      });
    });
  });

  describe('failures in a 200 reply', () => {
    it('reports status failed through the classifier, masking the key', async () => {
      const KEY = 'sk-failed-probe-0123456789ab';
      const { client, fx } = await setup(
        [
          {
            reply: errorReply(200, {
              body: {
                status: 'failed',
                output: [],
                error: { code: 'invalid_api_key', message: `Incorrect API key provided: ${KEY}` },
              },
            }),
          },
        ],
        { secret: KEY },
      );
      const result = await client.complete(fx.config, modelRequest());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe('provider_auth');
      expect(JSON.stringify(result.error)).not.toContain(KEY);
      expect(result.error.bodyPrefix).toContain('[redacted]');
    });

    it('reports a failed context overflow with its own code', async () => {
      const { client, fx } = await setup([
        {
          reply: errorReply(200, {
            body: {
              status: 'failed',
              output: [],
              error: {
                code: 'context_length_exceeded',
                message: 'Your input exceeds the context window of this model.',
              },
            },
          }),
        },
      ]);
      const result = await client.complete(fx.config, modelRequest());
      expect(result).toMatchObject({ ok: false, error: { code: 'provider_context_overflow' } });
    });
  });

  it('maps filtered and length finishes of the fake', async () => {
    const { client, fx } = await setup([
      { match: { lastUser: 'filter' }, reply: { reasoning: [{ text: 'x' }], finish: 'filtered' } },
      { reply: { text: 'cut', finish: 'length' } },
    ]);
    const filtered = await client.complete(
      fx.config,
      modelRequest({ messages: [{ role: 'user', content: 'filter' }] }),
    );
    expect(filtered).toMatchObject({ ok: true, value: { finish: 'filtered' } });
    const length = await client.complete(fx.config, modelRequest());
    expect(length).toMatchObject({ ok: true, value: { text: 'cut', finish: 'length' } });
  });

  describe('stream() with stream_format off', () => {
    async function collect(iterable: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
      const events: ModelStreamEvent[] = [];
      for await (const event of iterable) events.push(event);
      return events;
    }

    it('answers with a whole reply sent as events, without asking for a stream', async () => {
      const {
        client,
        fx,
        fake: server,
      } = await setup(
        [{ reply: { text: 'hi', toolCalls: [{ id: 'c1', name: 't', arguments: {} }] } }],
        { settings: { streamFormat: 'off' } },
      );
      const events = await collect(client.stream(fx.config, modelRequest()));
      expect(events.map((e) => e.type)).toEqual(['text', 'tool_call', 'done']);
      expect(events.at(-1)).toMatchObject({ type: 'done', streamFormat: 'none' });
      expect(sentBody(server)).not.toHaveProperty('stream');
      expect(server.requests[0]?.headers.accept).toBe('application/json');
    });
  });
});

describe('Responses streams against the fake server', () => {
  it('asks for encrypted reasoning, keeps each reasoning item exactly as received and sends it back', async () => {
    const OPAQUE = 'enc_Zm9v+/YmFy==_opaque';
    const {
      client,
      fx,
      fake: server,
    } = await setup([
      {
        match: { hasToolResults: false },
        reply: {
          reasoning: [{ id: 'rs_keep', text: 'thinking', encryptedContent: OPAQUE }],
          toolCalls: [{ id: 'call_1', name: 'get_item', arguments: { key: 'X-1' } }],
          chunkSize: 3,
        },
      },
      { match: { hasToolResults: true }, reply: textReply('done') },
    ]);
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(sentBody(server)).toMatchObject({
      stream: true,
      include: ['reasoning.encrypted_content'],
    });
    const final = events.at(-1);
    if (final?.type !== 'done') throw new Error('no done');
    expect(final.response.reasoning).toEqual([
      expect.objectContaining({ type: 'reasoning', id: 'rs_keep', encrypted_content: OPAQUE }),
    ]);
    const call = final.response.toolCalls[0];
    if (call === undefined) throw new Error('no call');
    const next = await collectEvents(
      client.stream(
        fx.config,
        modelRequest({
          messages: [
            { role: 'user', content: 'hello there' },
            {
              role: 'assistant',
              text: '',
              toolCalls: final.response.toolCalls,
              reasoning: final.response.reasoning,
            },
            { role: 'tool', callId: call.id, content: 'status: Review' },
          ],
        }),
      ),
    );
    expect(next.at(-1)).toMatchObject({ type: 'done', response: { text: 'done' } });
    const input = (sentBody(server, 1).input as Record<string, unknown>[]) ?? [];
    expect(input.find((item) => item.type === 'reasoning')).toMatchObject({
      id: 'rs_keep',
      encrypted_content: OPAQUE,
    });
  });

  it('reports a reply cut by the token limit as length, and one cut by the filter as filtered', async () => {
    const { client, fx } = await setup([
      { match: { lastUser: 'cut' }, reply: textReply('part', { finish: 'length' }) },
      { reply: textReply('', { finish: 'filtered' }) },
    ]);
    const cut = await collectEvents(
      client.stream(fx.config, modelRequest({ messages: [{ role: 'user', content: 'cut' }] })),
    );
    expect(cut.at(-1)).toMatchObject({
      type: 'done',
      response: { text: 'part', finish: 'length' },
    });
    const filtered = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(filtered.at(-1)).toMatchObject({ type: 'done', response: { finish: 'filtered' } });
  });
});

defineFormatContract(responsesContract);
