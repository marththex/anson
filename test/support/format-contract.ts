/**
 * The agent-level test table both request formats must pass (REQ-PROV-02#1: "the same agent test
 * suite runs against both formats with the same fake server behaviors"). Each format's test file
 * calls `defineFormatContract` with its descriptor, so a case added here runs against Chat
 * Completions and Responses alike. Everything goes through `ModelClient` and the fake server; the
 * descriptor only says where a format puts a field on the wire.
 */
import { failureKind } from '../../src/server/providers/errors';
import type { ModelError } from '../../src/server/providers/errors';
import { createModelRuntime } from '../../src/server/providers/model-client';
import type { ModelRuntime } from '../../src/server/providers/model-client';
import type {
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelTier,
  ProviderSettings,
} from '../../src/server/providers/types';
import { clearRegisteredSecrets } from '../../src/server/security/redact';
import { errorReply, jsonReply, startFakeLlm, textReply } from './fake-llm';
import type { FakeLlm, FakeLlmReply, FakeLlmScript } from './fake-llm';
import { collectEvents, textOf } from './provider-streams';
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
  /** What a server says when it does not take the native response schema. */
  schemaRejection: string;
  hasEffort(body: Body): boolean;
  /** The system prompt as the format carries it. */
  systemText(body: Body): unknown;
  /** The output limit as the format carries it. */
  tokenLimit(body: Body): unknown;
  /** `{ name, strict, schema }` of the structured-output request, if there is one. */
  schemaFormat(body: Body): Body | undefined;
  /** The top-level body key that carries the response schema (`omit_fields` can remove it). */
  schemaField: string;
  /** A value `extra_body` can give the schema field that is not a schema (it replaces ours). */
  schemaOverride: unknown;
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
  /** Tiers recorded as `prompt_only` through the schema handler. */
  schemaModes: ModelTier[];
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
  schemaRejection: "Invalid parameter: 'response_format' of type 'json_schema' is not supported.",
  hasEffort: (body) => body.reasoning_effort !== undefined,
  systemText: (body) => records(body.messages)[0]?.content,
  tokenLimit: (body) => body.max_tokens,
  schemaField: 'response_format',
  schemaOverride: { type: 'text' },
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
  schemaRejection: "Unknown parameter: 'text.format'.",
  hasEffort: (body) => isRecord(body.reasoning) && body.reasoning.effort !== undefined,
  systemText: (body) => body.instructions,
  tokenLimit: (body) => body.max_output_tokens,
  schemaField: 'text',
  schemaOverride: { verbosity: 'low' },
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
    const schemaModes: ModelTier[] = [];
    const created = createModelRuntime({
      network: { caBundlePaths: [] },
      keys: { encryptionKey: fx.key },
      onReasoningEffortUnsupported: (tier) => {
        unsupported.push(tier);
      },
      onJsonSchemaUnsupported: (tier) => {
        schemaModes.push(tier);
      },
      httpDeps: { sleep: () => Promise.resolve() },
    });
    if (!created.ok) throw new Error(created.error.message);
    runtimes.push(created.value);
    return { fx, client: created.value.client, server, unsupported, schemaModes };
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
        effort: 'sent',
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

  describe(`${format.name}: structured output and length retry (REQ-PROV-13, REQ-PROV-11#3)`, () => {
    const SCHEMA = {
      name: 'out',
      schema: {
        type: 'object',
        properties: { title: { type: ['string', 'null'] } },
        required: ['title'],
        additionalProperties: false,
      },
    };
    const hasSchema = (body: Body): boolean => format.schemaFormat(body) !== undefined;
    const sawSchema = (r: { body: unknown }): boolean => hasSchema(r.body as Body);
    const withSchema = (extra: Partial<ModelRequest> = {}): ModelRequest =>
      modelRequest({ responseSchema: SCHEMA, ...extra });
    const inPrompt = (body: Body): void => {
      expect(hasSchema(body)).toBe(false);
      const system = String(format.systemText(body));
      expect(system.startsWith('You are a test assistant.')).toBe(true);
      expect(system).toContain('OUTPUT FORMAT');
      expect(system).toContain(JSON.stringify(SCHEMA.schema));
    };

    describe('the schema fallback', () => {
      it('sends the strict schema natively and leaves the system prompt alone', async () => {
        const { client, fx, server, schemaModes } = await setup([
          { reply: jsonReply({ title: 'T' }) },
        ]);
        const result = await client.complete(fx.config, withSchema());
        expect(result).toMatchObject({ ok: true });
        expect(format.schemaFormat(sentBody(server))).toMatchObject({
          name: 'out',
          strict: true,
          schema: SCHEMA.schema,
        });
        expect(format.systemText(sentBody(server))).toBe('You are a test assistant.');
        expect(schemaModes).toEqual([]);
      });

      it('retries once with the schema in the prompt after a 400 that names it, and records the tier', async () => {
        const { client, fx, server, schemaModes, unsupported } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema());
        expect(result).toMatchObject({ ok: true, value: { text: '{"title":"T"}' } });
        expect(server.requests).toHaveLength(2);
        expect(hasSchema(sentBody(server, 0))).toBe(true);
        inPrompt(sentBody(server, 1));
        expect(schemaModes).toEqual(['writer']);
        expect(unsupported).toEqual([]);
        // The retry keeps everything else: limit, effort, the user message.
        expect(format.tokenLimit(sentBody(server, 1))).toBe(256);
        expect(format.hasEffort(sentBody(server, 1))).toBe(true);
        expect(server.requests[1]?.lastUser).toBe('hello there');
      });

      it('remembers the outcome: the next call goes straight to the prompt and the handler is not called again', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        await client.complete(fx.config, withSchema());
        const second = await client.complete(fx.config, withSchema());
        expect(second.ok).toBe(true);
        expect(server.requests).toHaveLength(3);
        inPrompt(sentBody(server, 2));
        expect(schemaModes).toEqual(['writer']);
        // A different tier of the same provider has its own memory.
        const other = await client.complete({ ...fx.config, tier: 'planner' }, withSchema());
        expect(other.ok).toBe(true);
        expect(hasSchema(sentBody(server, 3))).toBe(true);
      });

      it('forgets the outcome on clearSchemaMemory', async () => {
        const { client, fx, server } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
              times: 1,
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        await client.complete(fx.config, withSchema());
        client.clearSchemaMemory({ baseUrl: fx.config.provider.baseUrl });
        await client.complete(fx.config, withSchema());
        expect(server.requests).toHaveLength(3);
        expect(hasSchema(sentBody(server, 2))).toBe(true);
      });

      it('never sends the schema natively when the tier is stored as prompt_only', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [{ reply: jsonReply({ title: 'T' }) }],
          { config: { tier: 'writer', jsonSchemaMode: 'prompt_only' } },
        );
        const result = await client.complete(fx.config, withSchema());
        expect(result.ok).toBe(true);
        expect(server.requests).toHaveLength(1);
        inPrompt(sentBody(server));
        expect(schemaModes).toEqual([]);
      });

      it('does not fall back for a 400 that is about something else', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [{ reply: errorReply(400, { message: 'Invalid value for temperature' }) }],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema());
        expect(result).toMatchObject({ ok: false, error: { code: 'provider_error', status: 400 } });
        expect(server.requests).toHaveLength(1);
        expect(schemaModes).toEqual([]);
      });

      it('does not fall back for a 400 that names the schema only in the echoed request', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [
            {
              reply: errorReply(400, {
                body: {
                  error: {
                    message: 'Invalid value for temperature',
                    type: 'invalid_request_error',
                  },
                  request: { response_format: { type: 'json_schema' } },
                },
              }),
            },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema());
        expect(result.ok).toBe(false);
        expect(server.requests).toHaveLength(1);
        expect(schemaModes).toEqual([]);
      });

      it.each([401, 403, 429])(
        'does not fall back for a %i whose text names the schema',
        async (status) => {
          const { client, fx, server, schemaModes } = await setup(
            [{ reply: errorReply(status, { message: format.schemaRejection }) }],
            { config: { tier: 'writer' } },
          );
          const result = await client.complete(fx.config, withSchema());
          expect(result.ok).toBe(false);
          expect(server.requests).toHaveLength(1);
          expect(schemaModes).toEqual([]);
        },
      );

      describe.each([
        [
          'omit_fields lists it',
          (): Partial<ProviderSettings> => ({ omitFields: [format.schemaField] }),
        ],
        [
          'extra_body replaces it',
          (): Partial<ProviderSettings> => ({
            extraBody: { [format.schemaField]: format.schemaOverride },
          }),
        ],
      ])('when %s', (_name, settingsOf) => {
        it('puts the schema in the prompt from the start, and remembers nothing', async () => {
          const { client, fx, server, schemaModes } = await setup(
            [{ reply: jsonReply({ title: 'T' }) }],
            { config: { tier: 'writer' }, settings: settingsOf() },
          );
          for (let call = 1; call <= 2; call++) {
            const result = await client.complete(fx.config, withSchema());
            expect(result).toMatchObject({ ok: true, value: { schemaMode: 'prompt_only' } });
            expect(server.requests).toHaveLength(call);
            inPrompt(sentBody(server, call - 1));
          }
          expect(schemaModes).toEqual([]);
        });

        it('does not retry or record a 400 that names the schema', async () => {
          const { client, fx, server, schemaModes } = await setup(
            [{ reply: errorReply(400, { message: format.schemaRejection }) }],
            { config: { tier: 'writer' }, settings: settingsOf() },
          );
          const result = await client.complete(fx.config, withSchema());
          expect(result.ok).toBe(false);
          expect(server.requests).toHaveLength(1);
          expect(schemaModes).toEqual([]);
        });
      });

      it('sends no schema block for a call that has none, whatever the settings', async () => {
        const { client, fx, server } = await setup([{ reply: textReply('ok') }], {
          settings: { omitFields: [format.schemaField] },
        });
        await client.complete(fx.config, modelRequest());
        expect(String(format.systemText(sentBody(server)))).toBe('You are a test assistant.');
      });

      it('does not fall back for a request that has no schema', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [{ reply: errorReply(400, { message: format.schemaRejection }) }],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, modelRequest());
        expect(result.ok).toBe(false);
        expect(server.requests).toHaveLength(1);
        expect(schemaModes).toEqual([]);
      });

      it('returns the second 400 when the prompt-only retry fails too, with no third request', async () => {
        const { client, fx, server } = await setup(
          [{ reply: errorReply(400, { message: format.schemaRejection }) }],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema());
        expect(result).toMatchObject({ ok: false, error: { status: 400 } });
        expect(server.requests).toHaveLength(2);
      });

      it('survives a handler that throws', async () => {
        const server = await startFakeLlm({
          scripts: [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
        });
        fakes.push(server);
        const fx = providerFixture(server.baseUrl, {
          settings: format.settings,
          config: { tier: 'writer' },
        });
        const created = createModelRuntime({
          network: { caBundlePaths: [] },
          keys: { encryptionKey: fx.key },
          onJsonSchemaUnsupported: () => {
            throw new Error('database is down');
          },
          httpDeps: { sleep: () => Promise.resolve() },
        });
        if (!created.ok) throw new Error(created.error.message);
        runtimes.push(created.value);
        const result = await created.value.client.complete(fx.config, withSchema());
        expect(result.ok).toBe(true);
        expect(server.requests).toHaveLength(2);
      });

      it('does not mistake the effort rejection for a schema rejection, and the reverse', async () => {
        const { client, fx, server, schemaModes, unsupported } = await setup(
          [
            {
              match: { where: (r) => format.hasEffort(r.body as Body) },
              reply: errorReply(400, { message: format.effortRejection }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema({ reasoningEffort: 'high' }));
        expect(result.ok).toBe(true);
        expect(server.requests).toHaveLength(2);
        expect(hasSchema(sentBody(server, 1))).toBe(true);
        expect(format.hasEffort(sentBody(server, 1))).toBe(false);
        expect(unsupported).toEqual(['writer']);
        expect(schemaModes).toEqual([]);
      });

      it('drops both fields at once when one 400 names both', async () => {
        const { client, fx, server, schemaModes, unsupported } = await setup(
          [
            {
              match: { where: (r) => format.hasEffort(r.body as Body) && sawSchema(r) },
              reply: errorReply(400, {
                message: `${format.effortRejection} ${format.schemaRejection}`,
              }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema({ reasoningEffort: 'high' }));
        expect(result.ok).toBe(true);
        expect(server.requests).toHaveLength(2);
        expect(format.hasEffort(sentBody(server, 1))).toBe(false);
        inPrompt(sentBody(server, 1));
        expect(unsupported).toEqual(['writer']);
        expect(schemaModes).toEqual(['writer']);
      });

      it('runs the two fallbacks one after the other: three requests at most', async () => {
        const { client, fx, server, schemaModes, unsupported } = await setup(
          [
            {
              match: { where: (r) => format.hasEffort(r.body as Body) },
              reply: errorReply(400, { message: format.effortRejection }),
            },
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema({ reasoningEffort: 'high' }));
        expect(result.ok).toBe(true);
        expect(server.requests).toHaveLength(3);
        expect(format.hasEffort(sentBody(server, 1))).toBe(false);
        expect(hasSchema(sentBody(server, 1))).toBe(true);
        expect(format.hasEffort(sentBody(server, 2))).toBe(false);
        inPrompt(sentBody(server, 2));
        expect(unsupported).toEqual(['writer']);
        expect(schemaModes).toEqual(['writer']);
      });

      it('stops after three requests when a provider keeps refusing', async () => {
        const { client, fx, server } = await setup(
          [
            {
              reply: errorReply(400, {
                message: `${format.effortRejection} ${format.schemaRejection}`,
              }),
            },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema({ reasoningEffort: 'high' }));
        expect(result.ok).toBe(false);
        expect(server.requests.length).toBeLessThanOrEqual(3);
      });

      it('falls back in stream mode too', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
            },
            { reply: jsonReply({ title: 'S' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const events = await collectEvents(client.stream(fx.config, withSchema()));
        expect(events.at(-1)).toMatchObject({ type: 'done', response: { text: '{"title":"S"}' } });
        expect(server.requests).toHaveLength(2);
        expect(sentBody(server, 1).stream).toBe(true);
        inPrompt(sentBody(server, 1));
        expect(schemaModes).toEqual(['writer']);
      });
    });

    describe('how the schema travelled, and the wording of a rejection', () => {
      it('says so on the response: native, prompt_only, or nothing without a schema', async () => {
        const { client, fx } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
              times: 1,
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const fallback = await client.complete(fx.config, withSchema());
        expect(fallback).toMatchObject({ ok: true, value: { schemaMode: 'prompt_only' } });
        const plain = await client.complete(fx.config, modelRequest());
        expect(plain.ok && plain.value.schemaMode).toBeUndefined();
        const native = await client.complete({ ...fx.config, tier: 'planner' }, withSchema());
        expect(native).toMatchObject({ ok: true, value: { schemaMode: 'native' } });
      });

      it('says so in stream mode too', async () => {
        const { client, fx } = await setup([{ reply: jsonReply({ title: 'T' }) }]);
        const events = await collectEvents(client.stream(fx.config, withSchema()));
        expect(events.at(-1)).toMatchObject({ type: 'done', response: { schemaMode: 'native' } });
      });

      it('forceNativeSchema sends the schema natively whatever is stored or remembered', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [{ reply: jsonReply({ title: 'T' }) }],
          { config: { tier: 'writer', jsonSchemaMode: 'prompt_only' } },
        );
        const forced = { ...fx.config, forceNativeSchema: true };
        const first = await client.complete(forced, withSchema());
        expect(first).toMatchObject({ ok: true, value: { schemaMode: 'native' } });
        expect(hasSchema(sentBody(server, 0))).toBe(true);
        // The plain config still honours the stored mode.
        await client.complete(fx.config, withSchema());
        inPrompt(sentBody(server, 1));
        expect(schemaModes).toEqual([]);
      });

      it('forceNativeSchema ignores the memory of an earlier rejection, and still falls back', async () => {
        const { client, fx, server } = await setup(
          [
            {
              reply: errorReply(400, { message: format.schemaRejection }),
              match: { where: sawSchema },
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        await client.complete(fx.config, withSchema());
        expect(server.requests).toHaveLength(2);
        const forced = await client.complete(
          { ...fx.config, forceNativeSchema: true },
          withSchema(),
        );
        expect(forced).toMatchObject({ ok: true, value: { schemaMode: 'prompt_only' } });
        expect(server.requests).toHaveLength(4);
        expect(hasSchema(sentBody(server, 2))).toBe(true);
        inPrompt(sentBody(server, 3));
      });

      it('throws for a schema name providers refuse (a bug of the caller)', async () => {
        const { client, fx, server } = await setup([{ reply: jsonReply({ title: 'T' }) }]);
        for (const name of ['', 'has space', 'x'.repeat(65), 'dot.name']) {
          await expect(
            client.complete(fx.config, modelRequest({ responseSchema: { ...SCHEMA, name } })),
          ).rejects.toThrow(/schema name/);
        }
        expect(server.requests).toHaveLength(0);
      });

      it('retries a refused schema in the prompt but records and remembers nothing', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, {
                message:
                  "Invalid schema for response_format 'out': In context=(), 'additionalProperties' is required to be supplied and to be false.",
              }),
            },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const first = await client.complete(fx.config, withSchema());
        expect(first).toMatchObject({ ok: true, value: { schemaMode: 'prompt_only' } });
        inPrompt(sentBody(server, 1));
        // Nothing was remembered: the next call tries the native mode again.
        await client.complete(fx.config, withSchema());
        expect(server.requests).toHaveLength(4);
        expect(hasSchema(sentBody(server, 2))).toBe(true);
        expect(schemaModes).toEqual([]);
      });

      const REFUSED = 'retry only';
      const UNSUPPORTED = 'retry and record';
      it.each([
        [
          'OpenAI: the schema name',
          "Invalid 'response_format.json_schema.name': string does not match pattern.",
          REFUSED,
        ],
        ['Ollama: its grammar conversion failed', 'invalid JSON schema in format', REFUSED],
        [
          'llama.cpp: conversion failed',
          'JSON schema conversion failed: Unrecognized schema: {"type":"foo"}',
          REFUSED,
        ],
        [
          'vLLM: xgrammar features',
          'The provided JSON schema contains features not supported by xgrammar.',
          REFUSED,
        ],
        ['vLLM: guided decoding', 'Guided decoding is not supported by this backend', UNSUPPORTED],
        [
          'a parameter the schema field contains',
          "Unknown parameter: 'response_format.json_schema.schema.additionalProperties'.",
          UNSUPPORTED,
        ],
        ['LM Studio', "'response_format.type' must be 'json_schema' or 'text'", UNSUPPORTED],
      ])('%s', async (_name, message, outcome) => {
        const { client, fx, server, schemaModes } = await setup(
          [
            { match: { where: sawSchema }, reply: errorReply(400, { message }) },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema());
        expect(result).toMatchObject({ ok: true, value: { schemaMode: 'prompt_only' } });
        expect(server.requests).toHaveLength(2);
        expect(schemaModes).toEqual(outcome === UNSUPPORTED ? ['writer'] : []);
      });

      it.each([
        [
          'OpenAI tool schema',
          "Invalid schema for function 'get_item': In context=(), 'additionalProperties' is required to be supplied and to be false.",
        ],
        ['tool parameters', 'tools[0].function.parameters is not valid JSON Schema'],
        ['tool parameters, plain', 'Invalid tool parameters: the schema must be an object'],
      ])('is not a schema rejection: %s', async (_name, message) => {
        const { client, fx, server, schemaModes } = await setup(
          [{ reply: errorReply(400, { message }) }],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(
          fx.config,
          withSchema({
            tools: [{ name: 'get_item', description: 'd', parameters: { type: 'object' } }],
          }),
        );
        expect(result).toMatchObject({ ok: false, error: { status: 400 } });
        expect(server.requests).toHaveLength(1);
        expect(schemaModes).toEqual([]);
      });
    });

    describe('the length retry', () => {
      const cut = (): FakeLlmReply => textReply('', { finish: 'length' });

      it('asks again with the limit doubled when the reply is empty and cut by the limit', async () => {
        const { client, fx, server } = await setup([
          { reply: cut(), times: 1 },
          { reply: textReply('the answer') },
        ]);
        const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
        expect(result).toMatchObject({ ok: true, value: { text: 'the answer', finish: 'stop' } });
        expect(server.requests).toHaveLength(2);
        expect(format.tokenLimit(sentBody(server, 0))).toBe(300);
        expect(format.tokenLimit(sentBody(server, 1))).toBe(600);
      });

      it('doubles the limit of a reasoning model that spent it all thinking', async () => {
        const { client, fx, server } = await setup([
          {
            reply: { reasoning: [{ text: 'hmm' }], text: '', finish: 'length' },
            times: 1,
          },
          { reply: textReply('done') },
        ]);
        const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
        expect(result).toMatchObject({ ok: true, value: { text: 'done' } });
        expect(format.tokenLimit(sentBody(server, 1))).toBe(600);
      });

      it('reports provider_bad_output when the second reply is empty and cut too', async () => {
        const { client, fx, server } = await setup([{ reply: cut() }]);
        const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
        expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
        expect(server.requests).toHaveLength(2);
        expect(format.tokenLimit(sentBody(server, 1))).toBe(600);
      });

      it('does not retry a cut reply that has text', async () => {
        const { client, fx, server } = await setup([
          { reply: textReply('part', { finish: 'length' }) },
        ]);
        const result = await client.complete(fx.config, modelRequest());
        expect(result).toMatchObject({ ok: true, value: { text: 'part', finish: 'length' } });
        expect(server.requests).toHaveLength(1);
      });

      it('does not retry an empty reply that finished normally', async () => {
        const { client, fx, server } = await setup([{ reply: textReply('', { finish: 'stop' }) }]);
        await client.complete(fx.config, modelRequest());
        expect(server.requests).toHaveLength(1);
      });

      it('does not retry a cut reply that carries a tool call', async () => {
        const { client, fx, server } = await setup([
          {
            reply: {
              text: '',
              toolCalls: [{ name: 'get_item', arguments: { key: 'X' } }],
              finish: 'length',
            },
          },
        ]);
        const result = await client.complete(
          fx.config,
          modelRequest({
            tools: [{ name: 'get_item', description: 'd', parameters: { type: 'object' } }],
          }),
        );
        expect(result).toMatchObject({ ok: true, value: { finish: 'length' } });
        expect(server.requests).toHaveLength(1);
      });

      it('keeps the schema fallback in the second round: the prompt-only mode learned stays on', async () => {
        const { client, fx, server, schemaModes } = await setup(
          [
            {
              match: { where: sawSchema },
              reply: errorReply(400, { message: format.schemaRejection }),
            },
            { reply: cut(), times: 1 },
            { reply: jsonReply({ title: 'T' }) },
          ],
          { config: { tier: 'writer' } },
        );
        const result = await client.complete(fx.config, withSchema({ maxOutputTokens: 300 }));
        expect(result.ok).toBe(true);
        expect(server.requests).toHaveLength(3);
        inPrompt(sentBody(server, 2));
        expect(format.tokenLimit(sentBody(server, 2))).toBe(600);
        expect(schemaModes).toEqual(['writer']);
      });

      it('retries in stream mode too, and the consumer sees one reply', async () => {
        const { client, fx, server } = await setup([
          { reply: cut(), times: 1 },
          { reply: textReply('after the retry') },
        ]);
        const events = await collectEvents(
          client.stream(fx.config, modelRequest({ maxOutputTokens: 300 })),
        );
        expect(textOf(events)).toBe('after the retry');
        expect(events.filter((e) => e.type === 'done')).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({ type: 'done', response: { finish: 'stop' } });
        expect(server.requests).toHaveLength(2);
        expect(format.tokenLimit(sentBody(server, 1))).toBe(600);
        expect(sentBody(server, 1).stream).toBe(true);
      });

      it('ends a stream as provider_bad_output when the retry is cut too', async () => {
        const { client, fx, server } = await setup([{ reply: cut() }]);
        const events = await collectEvents(
          client.stream(fx.config, modelRequest({ maxOutputTokens: 300 })),
        );
        expect(events.map((e) => e.type)).toEqual(['error']);
        expect(events[0]).toMatchObject({ error: { code: 'provider_bad_output' } });
        expect(server.requests).toHaveLength(2);
      });

      describe('the usage of the replies it threw away', () => {
        const cutWithUsage = (promptTokens: number, completionTokens: number): FakeLlmReply =>
          textReply('', { finish: 'length', usage: { promptTokens, completionTokens } });

        it('keeps the cut reply usage beside the result, never inside usage', async () => {
          const { client, fx } = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            { reply: textReply('ok', { usage: { promptTokens: 120, completionTokens: 7 } }) },
          ]);
          const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
          if (!result.ok) throw failure(result);
          expect(result.value.usage).toEqual({
            input: 120,
            output: 7,
            cached: 0,
            estimated: false,
          });
          expect(result.value.discardedUsage).toEqual([
            { input: 100, output: 300, cached: 0, estimated: false },
          ]);
        });

        it('has no discardedUsage when nothing was discarded', async () => {
          const { client, fx } = await setup([{ reply: textReply('ok') }]);
          const result = await client.complete(fx.config, modelRequest());
          expect(result.ok && 'discardedUsage' in result.value).toBe(false);
        });

        it('puts both cut replies on the provider_bad_output error', async () => {
          const { client, fx } = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            { reply: cutWithUsage(100, 600) },
          ]);
          const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
          expect(result).toMatchObject({
            ok: false,
            error: {
              code: 'provider_bad_output',
              finish: 'length',
              discardedUsage: [
                { input: 100, output: 300 },
                { input: 100, output: 600 },
              ],
            },
          });
        });

        it('reports the cut reply, not a 4xx, when the doubled limit is refused', async () => {
          const { client, fx, server } = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            {
              reply: errorReply(400, {
                message: 'max_tokens is too large: 600 > 512 for this model',
              }),
            },
          ]);
          const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
          expect(result).toMatchObject({
            ok: false,
            error: {
              code: 'provider_bad_output',
              finish: 'length',
              discardedUsage: [{ input: 100, output: 300 }],
            },
          });
          expect(server.requests).toHaveLength(2);
        });

        it('keeps another failure of the retry as it is, with the usage spent', async () => {
          const { client, fx } = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            { reply: errorReply(401) },
          ]);
          const result = await client.complete(fx.config, modelRequest({ maxOutputTokens: 300 }));
          expect(result).toMatchObject({
            ok: false,
            error: { code: 'provider_auth', discardedUsage: [{ input: 100, output: 300 }] },
          });
        });

        it('does the same in stream mode: done carries it, the error carries it', async () => {
          const ok = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            { reply: textReply('ok', { usage: { promptTokens: 120, completionTokens: 7 } }) },
          ]);
          const done = await collectEvents(
            ok.client.stream(ok.fx.config, modelRequest({ maxOutputTokens: 300 })),
          );
          expect(done.at(-1)).toMatchObject({
            type: 'done',
            response: {
              usage: { input: 120, output: 7 },
              discardedUsage: [{ input: 100, output: 300 }],
            },
          });
          const cut = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            { reply: cutWithUsage(100, 600) },
          ]);
          const failed = await collectEvents(
            cut.client.stream(cut.fx.config, modelRequest({ maxOutputTokens: 300 })),
          );
          expect(failed.map((e) => e.type)).toEqual(['error']);
          expect(failed[0]).toMatchObject({
            error: {
              code: 'provider_bad_output',
              finish: 'length',
              discardedUsage: [{ output: 300 }, { output: 600 }],
            },
          });
          const refused = await setup([
            { reply: cutWithUsage(100, 300), times: 1 },
            { reply: errorReply(400, { message: 'max_tokens is too large' }) },
          ]);
          const events = await collectEvents(
            refused.client.stream(refused.fx.config, modelRequest({ maxOutputTokens: 300 })),
          );
          expect(events).toMatchObject([
            {
              type: 'error',
              error: { code: 'provider_bad_output', discardedUsage: [{ output: 300 }] },
            },
          ]);
        });
      });

      describe('whitespace before the cut in a stream', () => {
        it('is not shown twice: a reply of only whitespace that is cut is retried silently', async () => {
          const { client, fx, server } = await setup([
            { reply: textReply('\n\n', { finish: 'length', chunkSize: 1 }), times: 1 },
            { reply: textReply('the answer') },
          ]);
          const events = await collectEvents(
            client.stream(fx.config, modelRequest({ maxOutputTokens: 300 })),
          );
          expect(textOf(events)).toBe('the answer');
          expect(events.at(-1)).toMatchObject({ type: 'done', response: { text: 'the answer' } });
          expect(server.requests).toHaveLength(2);
        });

        it('passes leading whitespace through, in order, once real text follows', async () => {
          const { client, fx } = await setup([
            { reply: textReply('\n\nhello there', { chunkSize: 1 }) },
          ]);
          const events = await collectEvents(client.stream(fx.config, modelRequest()));
          expect(textOf(events)).toBe('\n\nhello there');
          expect(events.at(-1)).toMatchObject({
            type: 'done',
            response: { text: '\n\nhello there' },
          });
        });

        it('passes whitespace through when the reply ends normally with nothing else', async () => {
          const { client, fx } = await setup([{ reply: textReply('\n', { chunkSize: 1 }) }]);
          const events = await collectEvents(client.stream(fx.config, modelRequest()));
          expect(textOf(events)).toBe('\n');
          expect(events.at(-1)).toMatchObject({ type: 'done', response: { finish: 'stop' } });
        });
      });
    });
  });

  describe(`${format.name}: streaming (design 9.4)`, () => {
    const TEXT = 'héllo 😀 世界 ✓ the quick brown fox';
    const TOOLS = [{ name: 'get_item', description: 'd', parameters: { type: 'object' } }];
    const richReply = (extra: Partial<FakeLlmReply> = {}): FakeLlmReply => ({
      text: TEXT,
      reasoning: [{ id: 'rs_a', text: 'thinking it over', encryptedContent: 'enc_opaque_a' }],
      toolCalls: [
        { id: 'call_a', name: 'get_item', arguments: { key: 'X-1', note: 'ünï 😀' } },
        { id: 'call_b', name: 'bad_args', arguments: '{"unterminated' },
      ],
      usage: { promptTokens: 2000, completionTokens: 12, cachedTokens: 1800 },
      chunkSize: 40,
      ...extra,
    });

    async function streamed(
      scripts: FakeLlmScript[],
      options: ProviderFixtureOptions = {},
      request: Partial<ModelRequest> = {},
    ): Promise<Setup & { events: ModelStreamEvent[] }> {
      const s = await setup(scripts, options);
      const events = await collectEvents(s.client.stream(s.fx.config, modelRequest(request)));
      return { ...s, events };
    }

    function finalResponse(events: readonly ModelStreamEvent[]): ModelResponse {
      const event = events.at(-1);
      if (event?.type !== 'done') throw new Error(`expected done, got ${JSON.stringify(event)}`);
      return event.response;
    }

    function finalError(events: readonly ModelStreamEvent[]): ModelError {
      const event = events.at(-1);
      if (event?.type !== 'error')
        throw new Error(`expected an error, got ${JSON.stringify(event)}`);
      return event.error;
    }

    function oneTerminal(events: readonly ModelStreamEvent[]): void {
      expect(events.filter((e) => e.type === 'done' || e.type === 'error')).toHaveLength(1);
      expect(['done', 'error']).toContain(events.at(-1)?.type);
    }

    it('asks for a stream, sends text as deltas and ends with the response a whole reply would give', async () => {
      const reply = richReply({ chunkSize: 3 });
      const { client, fx, server, events } = await streamed([{ reply }], {}, { tools: TOOLS });
      expect(sentBody(server).stream).toBe(true);
      expect(server.requests[0]?.headers.accept).toBe('text/event-stream');
      const deltas = events.filter((e) => e.type === 'text');
      expect(deltas.length).toBeGreaterThan(3);
      expect(textOf(events)).toBe(TEXT);
      const whole = await client.complete(fx.config, modelRequest({ tools: TOOLS }));
      if (!whole.ok) throw failure(whole);
      expect(finalResponse(events)).toEqual(whole.value);
      expect(finalResponse(events)).toMatchObject({
        usage: { input: 2000, output: 12, cached: 1800, estimated: false },
        finish: 'tool_calls',
      });
      expect(events.at(-1)).toMatchObject({ streamFormat: 'sse' });
    });

    it('buffers tool-call arguments: each call comes once, whole, after all the text', async () => {
      const { events } = await streamed([{ reply: richReply({ chunkSize: 2 }) }]);
      const kinds = events.map((e) => e.type);
      expect(kinds.filter((k) => k === 'tool_call')).toHaveLength(2);
      expect(kinds.lastIndexOf('text')).toBeLessThan(kinds.indexOf('tool_call'));
      expect(kinds.slice(-3)).toEqual(['tool_call', 'tool_call', 'done']);
      const calls = events.flatMap((e) => (e.type === 'tool_call' ? [e.call] : []));
      expect(calls).toEqual([
        { id: 'call_a', name: 'get_item', arguments: { key: 'X-1', note: 'ünï 😀' } },
        { id: 'call_b', name: 'bad_args', arguments: '{"unterminated' },
      ]);
    });

    it('keeps reasoning for the response without sending it as text', async () => {
      const { client, fx, events } = await streamed([{ reply: richReply() }]);
      const whole = await client.complete(fx.config, modelRequest());
      if (!whole.ok) throw failure(whole);
      expect(finalResponse(events).reasoning).toHaveLength(1);
      expect(finalResponse(events).reasoning).toEqual(whole.value.reasoning);
      expect(textOf(events)).not.toContain('thinking');
    });

    it('keeps usage.input as reported when most of it is cached (D4-L1), as a whole reply does', async () => {
      const { events } = await streamed([
        {
          reply: textReply('ok', {
            usage: { promptTokens: 2000, completionTokens: 4, cachedTokens: 1800 },
          }),
        },
      ]);
      expect(finalResponse(events).usage).toEqual({
        input: 2000,
        output: 4,
        cached: 1800,
        estimated: false,
      });
    });

    it.each([
      ['length', 'length'],
      ['filtered', 'filtered'],
    ] as const)('reports a reply that finished with %s', async (finish, expected) => {
      const { events } = await streamed([{ reply: textReply('partial', { finish }) }]);
      expect(finalResponse(events)).toMatchObject({ text: 'partial', finish: expected });
    });

    describe('hostile framing: the same response however the bytes arrive', () => {
      const framings: [string, Partial<FakeLlmReply>][] = [
        ['splitWrites 1', { framing: { splitWrites: 1 } }],
        [
          'random-seeded splits inside multi-byte characters',
          { framing: { splitWrites: 'random-seeded' } },
        ],
        ['CRLF line ends', { framing: { crlf: true } }],
        ['comment blocks before every frame', { framing: { comments: true } }],
        ['multi-line data', { framing: { multilineData: true } }],
        [
          'all of them together',
          {
            framing: {
              splitWrites: 'random-seeded',
              crlf: true,
              comments: true,
              multilineData: true,
            },
          },
        ],
        ['a tool call sent whole in one delta', { toolCallStyle: 'single' }],
        [
          'single tool calls, split writes and CRLF',
          { toolCallStyle: 'single', framing: { splitWrites: 3, crlf: true } },
        ],
      ];
      for (const mode of ['sse', 'ndjson'] as const) {
        it.each(framings)(`${mode}: %s`, async (_name, extra) => {
          // The same reply as a stream (this framing) and, for the baseline, as one JSON object.
          const { client, fx, events } = await streamed([
            { match: { stream: true }, reply: richReply({ mode, ...extra }) },
            { match: { stream: false }, reply: richReply({ mode: 'json' }) },
          ]);
          const whole = await client.complete(fx.config, modelRequest());
          if (!whole.ok) throw failure(whole);
          oneTerminal(events);
          expect(textOf(events)).toBe(TEXT);
          expect(finalResponse(events)).toEqual(whole.value);
          expect(finalResponse(events).text).toBe(TEXT);
          expect(events.at(-1)).toMatchObject({ streamFormat: mode });
        });
      }

      it('the writes really are split: the fake sent pieces of one byte', async () => {
        const sizes: number[] = [];
        const server = await startFakeLlm({
          scripts: [
            { reply: textReply('héllo 😀', { chunkSize: 40, framing: { splitWrites: 1 } }) },
          ],
          onWrite: (n) => sizes.push(n),
        });
        fakes.push(server);
        const fx = providerFixture(server.baseUrl, { settings: format.settings });
        const created = createModelRuntime({
          network: { caBundlePaths: [] },
          keys: { encryptionKey: fx.key },
        });
        if (!created.ok) throw new Error(created.error.message);
        runtimes.push(created.value);
        const events = await collectEvents(created.value.client.stream(fx.config, modelRequest()));
        expect(textOf(events)).toBe('héllo 😀');
        expect(Math.max(...sizes)).toBe(1);
      });
    });

    describe('a failure in the middle of the stream', () => {
      it('an error event ends the sequence with the text received so far, and no done', async () => {
        const { events } = await streamed([
          {
            reply: textReply(TEXT, {
              chunkSize: 4,
              streamError: { afterFrames: 6, message: 'upstream broke' },
            }),
          },
        ]);
        oneTerminal(events);
        const last = events.at(-1);
        expect(last?.type).toBe('error');
        const error = finalError(events);
        expect(error).toMatchObject({ code: 'provider_error' });
        expect(error.cancelled).toBeUndefined();
        expect(error.bodyPrefix).toContain('upstream broke');
        expect(last).toMatchObject({ partialText: textOf(events) });
        expect(textOf(events).length).toBeGreaterThan(0);
        expect(TEXT.startsWith(textOf(events))).toBe(true);
      });

      it('is a failure with include_usage and a large afterFrames, and the fake sends no finish chunk before the error', async () => {
        const { events, server } = await streamed([
          { reply: textReply('ab', { streamError: { afterFrames: 999, message: 'late' } }) },
        ]);
        oneTerminal(events);
        expect(finalError(events).bodyPrefix).toContain('late');
        expect(events.some((e) => e.type === 'done')).toBe(false);
        // What the fake itself puts on the wire (P3-02 carry-over): the error replaces the normal
        // end, so no finish chunk, no usage chunk, no [DONE] and no completed event came before it.
        // (The parser fails on an error after a finish chunk anyway, so the events above alone
        // would not notice the fake sending one.)
        const response = await fetch(`${server.url}${format.wirePath}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'm',
            messages: [{ role: 'user', content: 'hi' }],
            input: 'hi',
            stream: true,
            stream_options: { include_usage: true },
          }),
        });
        const wire = await response.text();
        expect(wire).toContain('late');
        expect(wire).not.toMatch(
          /"finish_reason":"(?:stop|length|tool_calls|content_filter)"|response\.(?:completed|incomplete)|\[DONE\]|"usage":\{/,
        );
      });

      it('fails on the first frame too: a 200 stream whose first event is an error', async () => {
        const { events, server } = await streamed([
          {
            reply: textReply('x', {
              streamError: {
                afterFrames: 0,
                message: 'Incorrect API key provided',
                code: 'invalid_api_key',
              },
            }),
          },
        ]);
        expect(events).toHaveLength(1);
        expect(finalError(events)).toMatchObject({ code: 'provider_auth' });
        expect(server.requests).toHaveLength(1);
      });

      it('masks the key when the provider echoes it in the error event', async () => {
        const KEY = 'sk-echo-0123456789abcdef';
        const { events } = await streamed(
          [
            {
              reply: textReply('abcdef', {
                chunkSize: 2,
                streamError: { afterFrames: 3, message: `Incorrect API key provided: ${KEY}` },
              }),
            },
          ],
          { secret: KEY },
        );
        expect(JSON.stringify(events)).not.toContain(KEY);
        expect(finalError(events).bodyPrefix).toContain('[redacted]');
      });

      it('a dropped connection is an error that keeps the partial text, and is not retried', async () => {
        const { events, server } = await streamed(
          [{ reply: textReply('abcdefghijklmnop', { chunkSize: 2, disconnectAfter: 5 }) }],
          { settings: { maxRetries: 3 } },
        );
        oneTerminal(events);
        const error = finalError(events);
        expect(error.code).toBe('provider_error');
        expect(error.cancelled).toBeUndefined();
        expect(events.at(-1)).toMatchObject({ partialText: textOf(events) });
        expect(textOf(events).length).toBeGreaterThan(0);
        expect(server.requests).toHaveLength(1);
      });

      it('retries only while no byte has arrived: a connection killed before the first frame is retried', async () => {
        const { events, server } = await streamed(
          [{ reply: [{ disconnectAfter: 0 }, textReply('fine')] }],
          { settings: { maxRetries: 2 } },
        );
        expect(finalResponse(events).text).toBe('fine');
        expect(server.requests).toHaveLength(2);
      });
    });

    describe('replies that are not a stream', () => {
      it('reads one JSON reply sent in answer to stream:true, and reports no stream format', async () => {
        const { client, fx, events } = await streamed([{ reply: richReply({ mode: 'json' }) }]);
        oneTerminal(events);
        expect(events.at(-1)).toMatchObject({ streamFormat: 'none' });
        expect(events.map((e) => e.type)).toEqual(['text', 'tool_call', 'tool_call', 'done']);
        const whole = await client.complete(fx.config, modelRequest());
        if (!whole.ok) throw failure(whole);
        expect(finalResponse(events)).toEqual(whole.value);
      });

      it('is provider_bad_output for a 2xx with an empty body', async () => {
        const { events, server } = await streamed([{ reply: errorReply(200, { body: '' }) }]);
        expect(events).toHaveLength(1);
        expect(finalError(events)).toMatchObject({ code: 'provider_bad_output' });
        expect(server.requests).toHaveLength(1);
      });

      it('is a provider error for a 200 JSON body that carries {"error": ...}, masked', async () => {
        const KEY = 'sk-json-err-0123456789abcdef';
        const { events } = await streamed(
          [
            {
              reply: errorReply(200, {
                body: {
                  error: { message: `Incorrect API key provided: ${KEY}`, code: 'invalid_api_key' },
                },
              }),
            },
          ],
          { secret: KEY },
        );
        expect(events).toHaveLength(1);
        expect(finalError(events)).toMatchObject({ code: 'provider_auth' });
        expect(JSON.stringify(events)).not.toContain(KEY);
      });

      it('a good JSON reply with an empty error field is a success', async () => {
        const { events } = await streamed([
          { reply: errorReply(200, { body: format.goodReply(null) }) },
        ]);
        expect(finalResponse(events)).toMatchObject({ text: 'fine', finish: 'stop' });
        expect(events.at(-1)).toMatchObject({ streamFormat: 'none' });
      });
    });

    describe('stream_format', () => {
      it('auto reads SSE and NDJSON replies alike', async () => {
        for (const mode of ['sse', 'ndjson'] as const) {
          const { events } = await streamed([{ reply: textReply('same', { mode }) }]);
          expect(events.at(-1)).toMatchObject({ streamFormat: mode });
          expect(finalResponse(events).text).toBe('same');
        }
      });

      it.each(['sse', 'ndjson'] as const)('%s, forced, reads that format', async (mode) => {
        const { events, server } = await streamed([{ reply: textReply('forced', { mode }) }], {
          settings: { streamFormat: mode },
        });
        expect(events.at(-1)).toMatchObject({ streamFormat: mode });
        expect(finalResponse(events).text).toBe('forced');
        expect(sentBody(server).stream).toBe(true);
      });

      it('sse, forced, does not read NDJSON as events: it says the body had none', async () => {
        const { events } = await streamed([{ reply: textReply('x', { mode: 'ndjson' }) }], {
          settings: { streamFormat: 'sse' },
        });
        expect(finalError(events)).toMatchObject({
          code: 'provider_bad_output',
          message: 'The provider stream carried no events',
        });
      });

      it('off never asks for a stream and answers with the whole reply as events', async () => {
        const { events, server } = await streamed([{ reply: textReply('whole') }], {
          settings: { streamFormat: 'off' },
        });
        expect(sentBody(server)).not.toHaveProperty('stream');
        expect(server.requests[0]?.headers.accept).toBe('application/json');
        expect(events.map((e) => e.type)).toEqual(['text', 'done']);
        expect(events.at(-1)).toMatchObject({ streamFormat: 'none' });
      });
    });

    it('turns an HTTP error before the stream into one error event, without retrying a 401', async () => {
      const { events, server } = await streamed([{ reply: errorReply(401) }], {
        settings: { maxRetries: 2 },
      });
      expect(events).toHaveLength(1);
      expect(finalError(events)).toMatchObject({ code: 'provider_auth', status: 401 });
      expect(server.requests).toHaveLength(1);
    });

    it('retries once without the effort field in stream mode too (D4-L2)', async () => {
      const { events, server, unsupported } = await streamed(
        [
          {
            match: { where: (r) => format.hasEffort(r.body as Body) },
            reply: errorReply(400, { message: format.effortRejection }),
          },
          { reply: textReply('after retry') },
        ],
        { config: { tier: 'writer' } },
        { reasoningEffort: 'high' },
      );
      expect(finalResponse(events).text).toBe('after retry');
      expect(server.requests).toHaveLength(2);
      expect(sentBody(server, 1).stream).toBe(true);
      expect(unsupported).toEqual(['writer']);
    });

    it('ends a cancel in the middle of the stream as cancelled, never as a provider failure', async () => {
      const { client, fx } = await setup([
        { reply: textReply('z'.repeat(600), { chunkSize: 2, chunkDelayMs: 4 }) },
      ]);
      const controller = new AbortController();
      const events: ModelStreamEvent[] = [];
      for await (const event of client.stream(
        fx.config,
        modelRequest({ signal: controller.signal }),
      )) {
        events.push(event);
        if (events.length === 3) controller.abort();
      }
      oneTerminal(events);
      const error = finalError(events);
      expect(error.cancelled).toBe(true);
      expect(failureKind(error)).toBe('cancelled');
      expect(events.at(-1)).toMatchObject({ partialText: textOf(events) });
    });

    it('a consumer that breaks out of the loop stops the stream and shutdown returns at once', async () => {
      const { client, fx, server } = await setup([
        { reply: textReply('w'.repeat(800), { chunkSize: 2, chunkDelayMs: 4 }) },
      ]);
      for await (const event of client.stream(fx.config, modelRequest())) {
        expect(event.type).toBe('text');
        break;
      }
      const started = Date.now();
      await client.shutdown();
      expect(Date.now() - started).toBeLessThan(2000);
      expect(server.requests).toHaveLength(1);
    });
  });
}
