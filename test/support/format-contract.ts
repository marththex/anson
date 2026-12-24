/**
 * The agent-level test table both request formats must pass (REQ-PROV-02#1: "the same agent test
 * suite runs against both formats with the same fake server behaviors"). Each format's test file
 * calls `defineFormatContract` with its descriptor, so a case added here runs against Chat
 * Completions and Responses alike. Everything goes through `ModelClient` and the fake server; the
 * descriptor only says where a format puts a field on the wire.
 */
import { failureKind } from '../../src/server/providers/errors';
import { createModelRuntime } from '../../src/server/providers/model-client';
import type { ModelRuntime } from '../../src/server/providers/model-client';
import type { ModelTier, ProviderSettings } from '../../src/server/providers/types';
import { clearRegisteredSecrets } from '../../src/server/security/redact';
import { errorReply, jsonReply, startFakeLlm, textReply } from './fake-llm';
import type { FakeLlm, FakeLlmScript } from './fake-llm';
import { modelRequest, providerFixture } from './provider-fixtures';
import type { ProviderFixture, ProviderFixtureOptions } from './provider-fixtures';

type Body = Record<string, unknown>;

export interface FormatContract {
  /** Name of the describe block. */
  name: string;
  /** Provider row fields that select the format (`apiFormat`, `path`). */
  settings: Pick<ProviderSettings, 'apiFormat' | 'path'>;
  /** Path the fake server sees. */
  wirePath: string;
  /** What a server says when it does not know the effort field. */
  effortRejection: string;
  hasEffort(body: Body): boolean;
  /** The system prompt as the format carries it. */
  systemText(body: Body): unknown;
  /** The output limit as the format carries it. */
  tokenLimit(body: Body): unknown;
  /** `{ name, strict, schema }` of the structured-output request, if there is one. */
  schemaFormat(body: Body): Body | undefined;
  /** A good reply (text `fine`, with usage) as the format writes it, plus the given `error` field. */
  goodReply(error: unknown): Body;
  /** The tool results the body carries, in order. */
  toolOutputs(body: Body): { callId: string; content: string }[];
}

interface Setup {
  fx: ProviderFixture;
  client: ModelRuntime['client'];
  server: FakeLlm;
  unsupported: ModelTier[];
}

function isRecord(value: unknown): value is Body {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function records(value: unknown): Body[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

export const chatCompletionsContract: FormatContract = {
  name: 'Chat Completions',
  settings: { apiFormat: 'chat_completions', path: '/chat/completions' },
  wirePath: '/v1/chat/completions',
  effortRejection: 'Unrecognized request argument supplied: reasoning_effort',
  hasEffort: (body) => body.reasoning_effort !== undefined,
  systemText: (body) => records(body.messages)[0]?.content,
  tokenLimit: (body) => body.max_tokens,
  schemaFormat: (body) => {
    const format = isRecord(body.response_format) ? body.response_format : undefined;
    return isRecord(format?.json_schema) ? format.json_schema : undefined;
  },
  goodReply: (error) => ({
    choices: [{ message: { role: 'assistant', content: 'fine' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 1 },
    error,
  }),
  toolOutputs: (body) =>
    records(body.messages)
      .filter((m) => m.role === 'tool')
      .map((m) => ({ callId: String(m.tool_call_id), content: String(m.content) })),
};

export const responsesContract: FormatContract = {
  name: 'Responses',
  settings: { apiFormat: 'responses', path: '/responses' },
  wirePath: '/v1/responses',
  effortRejection: "Unknown parameter: 'reasoning.effort'.",
  hasEffort: (body) => isRecord(body.reasoning) && body.reasoning.effort !== undefined,
  systemText: (body) => body.instructions,
  tokenLimit: (body) => body.max_output_tokens,
  schemaFormat: (body) => {
    const text = isRecord(body.text) ? body.text : undefined;
    return isRecord(text?.format) ? text.format : undefined;
  },
  goodReply: (error) => ({
    status: 'completed',
    output: [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'fine' }],
      },
    ],
    usage: { input_tokens: 10, output_tokens: 1 },
    error,
  }),
  toolOutputs: (body) =>
    records(body.input)
      .filter((item) => item.type === 'function_call_output')
      .map((item) => ({ callId: String(item.call_id), content: String(item.output) })),
};

function failure(result: { ok: boolean; error?: { message: string } }): Error {
  return new Error(`expected a success: ${result.error?.message ?? ''}`);
}

export function defineFormatContract(format: FormatContract): void {
  const fakes: FakeLlm[] = [];
  const runtimes: ModelRuntime[] = [];

  afterEach(async () => {
    for (const r of runtimes.splice(0)) await r.close();
    for (const f of fakes.splice(0)) await f.stop();
    clearRegisteredSecrets();
  });

  async function setup(
    scripts: FakeLlmScript[],
    options: ProviderFixtureOptions = {},
  ): Promise<Setup> {
    const server = await startFakeLlm({ scripts });
    fakes.push(server);
    const fx = providerFixture(server.baseUrl, {
      ...options,
      settings: { ...format.settings, ...options.settings },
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
    runtimes.push(created.value);
    return { fx, client: created.value.client, server, unsupported };
  }

  async function arrived(server: FakeLlm): Promise<void> {
    const deadline = Date.now() + 3000;
    while (server.requests.length < 1) {
      if (Date.now() > deadline) throw new Error('the request never reached the fake server');
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  const sentBody = (server: FakeLlm, index = 0): Body => server.requests[index]?.body as Body;

  describe(`${format.name}: the agent-level contract`, () => {
    it('answers a text request on the right path, with the system prompt and the limit', async () => {
      const { client, fx, server } = await setup([
        { reply: textReply('hello', { usage: { promptTokens: 300, completionTokens: 12 } }) },
      ]);
      const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 321 }));
      if (!result.ok) throw failure(result);
      expect(result.value).toEqual({
        text: 'hello',
        toolCalls: [],
        reasoning: [],
        usage: { input: 300, output: 12, cached: 0, estimated: false },
        finish: 'stop',
      });
      expect(server.requests[0]?.path).toBe(format.wirePath);
      expect(format.systemText(sentBody(server))).toBe('You are a test assistant.');
      expect(format.tokenLimit(sentBody(server))).toBe(321);
      expect(server.requests[0]?.lastUser).toBe('hello there');
      expect(server.requests[0]?.headers.accept).toBe('application/json');
    });

    it('sends every call stand-alone: no provider-side state', async () => {
      const { client, fx, server } = await setup([{ reply: textReply('ok') }]);
      await client.complete(fx.config, modelRequest());
      expect(server.requests[0]?.rawBody).not.toMatch(/previous_response_id|conversation/);
    });

    it('returns tool calls with parsed and raw arguments', async () => {
      const { client, fx } = await setup([
        {
          reply: {
            text: 'calling',
            toolCalls: [
              { name: 'get_item', arguments: { key: 'X-1' } },
              { name: 'bad_args', arguments: '{"unterminated' },
            ],
            usage: { promptTokens: 300, completionTokens: 12 },
          },
        },
      ]);
      const result = await client.complete(
        fx.config,
        modelRequest({
          tools: [{ name: 'get_item', description: 'd', parameters: { type: 'object' } }],
        }),
      );
      if (!result.ok) throw failure(result);
      expect(result.value.text).toBe('calling');
      expect(result.value.finish).toBe('tool_calls');
      expect(result.value.toolCalls).toEqual([
        { id: 'call_0_0', name: 'get_item', arguments: { key: 'X-1' } },
        { id: 'call_0_1', name: 'bad_args', arguments: '{"unterminated' },
      ]);
    });

    it('runs a tool loop: the tool result goes back and the model answers', async () => {
      const { client, fx, server } = await setup([
        {
          match: { hasToolResults: false },
          reply: { toolCalls: [{ name: 'get_item', arguments: { key: 'X-1' } }] },
        },
        { match: { toolResult: 'status: Review' }, reply: textReply('X-1 is in Review') },
      ]);
      const tools = [{ name: 'get_item', description: 'd', parameters: { type: 'object' } }];
      const first = await client.complete(
        fx.config,
        modelRequest({ tools, messages: [{ role: 'user', content: 'where is X-1?' }] }),
      );
      if (!first.ok) throw failure(first);
      const call = first.value.toolCalls[0];
      if (call === undefined) throw new Error('no tool call');
      const second = await client.complete(
        fx.config,
        modelRequest({
          tools,
          messages: [
            { role: 'user', content: 'where is X-1?' },
            {
              role: 'assistant',
              text: first.value.text,
              toolCalls: first.value.toolCalls,
              reasoning: first.value.reasoning,
            },
            { role: 'tool', callId: call.id, content: 'status: Review' },
          ],
        }),
      );
      if (!second.ok) throw failure(second);
      expect(second.value).toMatchObject({ text: 'X-1 is in Review', finish: 'stop' });
      expect(format.toolOutputs(sentBody(server, 1))).toEqual([
        { callId: call.id, content: 'status: Review' },
      ]);
    });

    it('asks for strict structured output and parses the JSON reply', async () => {
      const { client, fx, server } = await setup([{ reply: jsonReply({ title: 'T', count: 2 }) }]);
      const schema = { type: 'object', properties: { title: { type: 'string' } } };
      const result = await client.complete(
        fx.config,
        modelRequest({ responseSchema: { name: 'out', schema } }),
      );
      if (!result.ok) throw failure(result);
      expect(JSON.parse(result.value.text)).toEqual({ title: 'T', count: 2 });
      expect(format.schemaFormat(sentBody(server))).toMatchObject({
        name: 'out',
        strict: true,
        schema,
      });
      expect(server.requests[0]?.responseSchema).toEqual(schema);
    });

    it('keeps usage.input as the provider reported it when most of it is cached (D4-L1)', async () => {
      const { client, fx } = await setup([
        {
          reply: textReply('ok', {
            usage: { promptTokens: 2000, completionTokens: 4, cachedTokens: 1800 },
          }),
        },
      ]);
      const result = await client.complete(fx.config, modelRequest());
      if (!result.ok) throw failure(result);
      // Not 2000 + 1800, not 2000 - 1800: the number the provider reported, unchanged.
      expect(result.value.usage).toEqual({
        input: 2000,
        output: 4,
        cached: 1800,
        estimated: false,
      });
    });

    it('reports a reply cut by the token limit as finish length', async () => {
      const { client, fx } = await setup([{ reply: textReply('partial', { finish: 'length' }) }]);
      const result = await client.complete(fx.config, modelRequest());
      if (!result.ok) throw failure(result);
      expect(result.value).toMatchObject({ text: 'partial', finish: 'length' });
    });

    it('maps a 401 to provider_auth without retrying or echoing the key', async () => {
      const KEY = 'sk-contract-0123456789abcdef';
      const { client, fx, server } = await setup([{ reply: errorReply(401) }], { secret: KEY });
      const result = await client.complete(fx.config, modelRequest());
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error).toMatchObject({ code: 'provider_auth', status: 401 });
      expect(JSON.stringify(result.error)).not.toContain(KEY);
      expect(server.requests).toHaveLength(1);
    });

    it('retries once without the effort field when the provider rejects it (D4-L2)', async () => {
      const { client, fx, server, unsupported } = await setup(
        [
          {
            match: { where: (r) => format.hasEffort(r.body as Body) },
            reply: errorReply(400, { message: format.effortRejection }),
          },
          { reply: textReply('fine') },
        ],
        { config: { tier: 'writer' } },
      );
      const result = await client.complete(fx.config, modelRequest({ reasoningEffort: 'high' }));
      expect(result).toMatchObject({ ok: true, value: { text: 'fine' } });
      expect(server.requests).toHaveLength(2);
      expect(format.hasEffort(sentBody(server, 0))).toBe(true);
      expect(format.hasEffort(sentBody(server, 1))).toBe(false);
      expect(format.tokenLimit(sentBody(server, 1))).toBe(256);
      expect(unsupported).toEqual(['writer']);
    });

    it('ends a cancelled call as cancelled, not as a provider failure', async () => {
      const { client, fx, server } = await setup([{ reply: { hang: true } }]);
      const controller = new AbortController();
      const pending = client.complete(fx.config, modelRequest({ signal: controller.signal }));
      await arrived(server);
      controller.abort();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.cancelled).toBe(true);
      expect(failureKind(result.error)).toBe('cancelled');
      expect(server.requests).toHaveLength(1);
    });

    it.each([
      ['null', null],
      ['false', false],
      ['an empty object', {}],
      ['an empty string', ''],
    ])('a good reply whose error field is %s is a success', async (_name, error) => {
      const { client, fx } = await setup([
        { reply: errorReply(200, { body: format.goodReply(error) }) },
      ]);
      const result = await client.complete(fx.config, modelRequest());
      expect(result).toMatchObject({ ok: true, value: { text: 'fine', finish: 'stop' } });
    });

    describe('a 200 reply with an error body never leaks credentials', () => {
      const KEY = 'sk-leak-probe-0123456789abcdef';
      const ORG = 'org-7f3a9c21';
      const SHORT = 'abc1234';

      it('masks the key and extra-header values in every field of the error', async () => {
        const { client, fx } = await setup(
          [
            {
              reply: errorReply(200, {
                body: {
                  error: {
                    message: `Incorrect API key provided: ${KEY} for org ${ORG} and tenant ${SHORT}`,
                    type: 'x',
                  },
                },
              }),
            },
          ],
          { secret: KEY, extraHeaders: { 'X-Org': ORG, 'X-Tenant': SHORT } },
        );
        const result = await client.complete(fx.config, modelRequest());
        expect(result.ok).toBe(false);
        if (result.ok) return;
        const text = JSON.stringify(result.error);
        for (const secret of [KEY, ORG, SHORT]) expect(text).not.toContain(secret);
        expect(result.error.bodyPrefix).toContain('[redacted]');
        expect(result.error.code).toBe('provider_auth');
      });

      it('masks them in an error that carries no classification wording', async () => {
        const { client, fx } = await setup(
          [{ reply: errorReply(200, { body: { error: { message: `seen ${KEY}` } } }) }],
          { secret: KEY },
        );
        const result = await client.complete(fx.config, modelRequest());
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(JSON.stringify(result.error)).not.toContain(KEY);
        expect(result.error).toMatchObject({ code: 'provider_error' });
      });
    });

    describe('auth variants on the wire (REQ-PROV-03#4)', () => {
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
        [
          'a custom header name (api-key)',
          { authHeader: 'api-key', authScheme: '' },
          'api-key',
          KEY,
        ],
      ])('%s', async (_name, auth, header, expected) => {
        const { client, fx, server } = await setup([{ reply: textReply('ok') }], {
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
        const { client, fx, server } = await setup([{ reply: textReply('ok') }], { secret: null });
        await client.complete(fx.config, modelRequest());
        expect(server.requests[0]?.headers.authorization).toBeUndefined();
      });

      it('decrypts extra headers at call time and lets them win over built-in headers', async () => {
        const { client, fx, server } = await setup([{ reply: textReply('ok') }], {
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
  });
}
