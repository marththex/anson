import { z } from 'zod';
import { createModelRuntime } from './model-client.js';
import type { ModelRuntime } from './model-client.js';
import { completeStructured, extractJson, parseStructuredText } from './structured.js';
import type { ModelTier } from './types.js';
import { clearRegisteredSecrets } from '../security/redact.js';
import { errorReply, jsonReply, startFakeLlm, textReply } from '../../../test/support/fake-llm';
import type { FakeLlm, FakeLlmScript } from '../../../test/support/fake-llm';
import { modelRequest, providerFixture } from '../../../test/support/provider-fixtures';
import type { ProviderFixture } from '../../../test/support/provider-fixtures';

const ItemDraft = z.object({
  title: z.string().min(1).max(120),
  points: z.number().int().default(1),
  parentKey: z
    .string()
    .regex(/^[A-Z]+-\d+$/)
    .optional(),
  kind: z.enum(['story', 'task']).default('story'),
  labels: z.array(z.object({ name: z.string(), color: z.string().optional() })).default([]),
});

describe('extractJson', () => {
  it('reads plain JSON, whatever surrounds it with whitespace', () => {
    expect(extractJson('  {"a":1}\n')).toEqual({ value: { a: 1 } });
    expect(extractJson('[1,2]')).toEqual({ value: [1, 2] });
    expect(extractJson('null')).toEqual({ value: null });
  });

  it('reads a fenced code block, with or without the language', () => {
    expect(extractJson('```json\n{"a":1}\n```')).toEqual({ value: { a: 1 } });
    expect(extractJson('Here you go:\n```\n{"a":2}\n```\nDone.')).toEqual({ value: { a: 2 } });
    expect(extractJson('```JSON {"a":3}```')).toEqual({ value: { a: 3 } });
  });

  it('finds an object in surrounding text, with braces inside strings', () => {
    expect(extractJson('Sure! {"a":"}{","b":{"c":1}} Hope that helps.')).toEqual({
      value: { a: '}{', b: { c: 1 } },
    });
  });

  it('skips a brace group that is not JSON and takes the next one', () => {
    expect(extractJson('use {curly} braces: {"a":1}')).toEqual({ value: { a: 1 } });
  });

  it('gives up on text with no JSON, an unbalanced object and an empty reply', () => {
    expect(extractJson('I cannot do that.')).toBeUndefined();
    expect(extractJson('{"a":')).toBeUndefined();
    expect(extractJson('   ')).toBeUndefined();
    expect(extractJson('```json\nnot json\n```')).toBeUndefined();
  });
});

describe('parseStructuredText', () => {
  it('validates with the original Zod schema and applies its defaults', () => {
    const parsed = parseStructuredText(
      ItemDraft,
      '{"title":"Export CSV","points":null,"parentKey":null,"kind":null,"labels":null}',
    );
    expect(parsed).toEqual({
      ok: true,
      value: { title: 'Export CSV', points: 1, kind: 'story', labels: [] },
    });
  });

  it('treats "" as absent for an optional id-like and an enum field', () => {
    const parsed = parseStrict('{"title":"T","points":2,"parentKey":"","kind":"","labels":[]}');
    expect(parsed).toEqual({
      ok: true,
      value: { title: 'T', points: 2, kind: 'story', labels: [] },
    });
  });

  it('normalises inside arrays of objects', () => {
    const parsed = parseStrict(
      '{"title":"T","points":null,"parentKey":null,"kind":"task","labels":[{"name":"a","color":null},{"name":"b","color":""}]}',
    );
    expect(parsed).toMatchObject({
      ok: true,
      value: { kind: 'task', labels: [{ name: 'a' }, { name: 'b' }] },
    });
  });

  it('is provider_bad_output for text that is not JSON, and never repeats the text', () => {
    const result = parseStructuredText(ItemDraft, 'The secret plan is SECRET-MARKER-91 and more');
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
    expect(JSON.stringify(result)).not.toContain('SECRET-MARKER-91');
  });

  it('is provider_bad_output for an empty reply', () => {
    expect(parseStructuredText(ItemDraft, '')).toMatchObject({
      ok: false,
      error: { code: 'provider_bad_output' },
    });
  });

  it('names the invalid fields and issue codes, never the values', () => {
    const result = parseStructuredText(
      ItemDraft,
      JSON.stringify({
        title: 12345,
        points: 'SECRET-VALUE-77',
        parentKey: 'secret value 88',
        kind: 'secret-kind-99',
        labels: [{ name: 5 }],
        'weird key ✓': 1,
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('provider_bad_output');
    expect(result.error.message).toMatch(/title \(invalid_type\)/);
    expect(result.error.message).toMatch(/points \(invalid_type\)/);
    expect(result.error.message).toMatch(/parentKey \(invalid_format\)/);
    expect(result.error.message).toMatch(/kind \(invalid_value\)/);
    expect(result.error.message).toMatch(/labels\.0\.name \(invalid_type\)/);
    for (const echoed of ['SECRET-VALUE-77', 'secret value 88', 'secret-kind-99', '12345']) {
      expect(JSON.stringify(result.error)).not.toContain(echoed);
    }
  });

  it('lists at most five fields and counts the rest', () => {
    const Many = z.object({
      a: z.string(),
      b: z.string(),
      c: z.string(),
      d: z.string(),
      e: z.string(),
      f: z.string(),
      g: z.string(),
    });
    const result = parseStructuredText(Many, '{}');
    expect(result).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/e \(invalid_type\) and 2 more\.$/) as string },
    });
  });

  it('names array positions, and masks a path segment that is not a plain identifier', () => {
    const Loose = z.object({ list: z.array(z.string()), 'odd key ✓': z.string() });
    const result = parseStructuredText(Loose, '{"list":[1],"odd key ✓":2}');
    expect(result).toMatchObject({
      ok: false,
      error: {
        message: expect.stringContaining('list.0 (invalid_type), ? (invalid_type)') as string,
      },
    });
  });

  function parseStrict(text: string): ReturnType<typeof parseStructuredText> {
    return parseStructuredText(ItemDraft, text);
  }
});

describe.each([
  {
    name: 'Chat Completions',
    settings: { apiFormat: 'chat_completions', path: '/chat/completions' },
    schemaRejection: "Invalid parameter: 'response_format' of type 'json_schema' is not supported.",
    schemaOf: (body: Record<string, unknown>): unknown =>
      (body.response_format as { json_schema?: { schema?: unknown } } | undefined)?.json_schema
        ?.schema,
    systemOf: (body: Record<string, unknown>): string =>
      String((body.messages as { content: unknown }[])[0]?.content),
  },
  {
    name: 'Responses',
    settings: { apiFormat: 'responses', path: '/responses' },
    schemaRejection: "Unknown parameter: 'text.format'.",
    schemaOf: (body: Record<string, unknown>): unknown =>
      (body.text as { format?: { schema?: unknown } } | undefined)?.format?.schema,
    systemOf: (body: Record<string, unknown>): string => String(body.instructions),
  },
] as const)('completeStructured: $name', (format) => {
  const fakes: FakeLlm[] = [];
  const runtimes: ModelRuntime[] = [];

  afterEach(async () => {
    for (const r of runtimes.splice(0)) await r.close();
    for (const f of fakes.splice(0)) await f.stop();
    clearRegisteredSecrets();
  });

  async function setup(
    scripts: FakeLlmScript[],
    config: { tier?: ModelTier; jsonSchemaMode?: 'native' | 'prompt_only' } = { tier: 'writer' },
  ): Promise<{
    fx: ProviderFixture;
    runtime: ModelRuntime;
    server: FakeLlm;
    recorded: ModelTier[];
  }> {
    const server = await startFakeLlm({ scripts });
    fakes.push(server);
    const fx = providerFixture(server.baseUrl, {
      settings: format.settings,
      config,
    });
    const recorded: ModelTier[] = [];
    const created = createModelRuntime({
      network: { caBundlePaths: [] },
      keys: { encryptionKey: fx.key },
      onJsonSchemaUnsupported: (tier) => {
        recorded.push(tier);
      },
      httpDeps: { sleep: () => Promise.resolve() },
    });
    if (!created.ok) throw new Error(created.error.message);
    runtimes.push(created.value);
    return { fx, runtime: created.value, server, recorded };
  }

  const spec = { name: 'item_draft', schema: ItemDraft };
  const body = (server: FakeLlm, index = 0): Record<string, unknown> =>
    server.requests[index]?.body as Record<string, unknown>;

  it('sends the strict schema and returns the validated value with its response', async () => {
    const { fx, runtime, server } = await setup([
      {
        reply: jsonReply(
          { title: 'Export CSV', points: null, parentKey: '', kind: null, labels: null },
          { usage: { promptTokens: 120, completionTokens: 9 } },
        ),
      },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: true,
      value: {
        value: { title: 'Export CSV', points: 1, kind: 'story', labels: [] },
        response: { finish: 'stop', usage: { input: 120, output: 9 } },
      },
    });
    const sent = format.schemaOf(body(server)) as Record<string, unknown>;
    expect(sent.additionalProperties).toBe(false);
    expect(sent.required).toEqual(['title', 'points', 'parentKey', 'kind', 'labels']);
    expect(JSON.stringify(sent)).not.toMatch(/minLength|maxLength|pattern|default/);
    expect((sent.properties as Record<string, unknown>).parentKey).toEqual({
      type: ['string', 'null'],
    });
  });

  it('reads JSON wrapped in a fence or a sentence', async () => {
    const { fx, runtime } = await setup([
      { reply: textReply('Here it is:\n```json\n{"title":"A","points":3,"kind":"task"}\n```') },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: true,
      value: { value: { title: 'A', points: 3, kind: 'task' } },
    });
  });

  it('is provider_bad_output for invalid JSON, without the text in the error', async () => {
    const { fx, runtime } = await setup([{ reply: textReply('{"title": "SECRET-MARKER-5') }]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
    expect(JSON.stringify(result)).not.toContain('SECRET-MARKER-5');
  });

  it('is provider_bad_output for JSON that does not fit the schema, without the values', async () => {
    const { fx, runtime } = await setup([
      { reply: jsonReply({ title: '', points: 'SECRET-MARKER-6', kind: 'epic' }) },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
    if (result.ok) return;
    expect(result.error.message).toContain('title (too_small)');
    expect(result.error.message).toContain('points (invalid_type)');
    expect(JSON.stringify(result)).not.toContain('SECRET-MARKER-6');
  });

  it('is provider_bad_output for a reply with no text at all', async () => {
    const { fx, runtime } = await setup([{ reply: textReply('', { finish: 'stop' }) }]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
  });

  it('passes a provider failure through unchanged', async () => {
    const { fx, runtime } = await setup([{ reply: errorReply(401) }]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_auth', status: 401 } });
  });

  it('falls back to the prompt after a 400 that names the schema, then parses and validates', async () => {
    const { fx, runtime, server, recorded } = await setup([
      {
        match: { where: (r) => r.responseSchema !== undefined },
        reply: errorReply(400, { message: format.schemaRejection }),
      },
      { reply: textReply('```json\n{"title":"From prompt","points":null}\n```') },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: true,
      value: { value: { title: 'From prompt', points: 1, kind: 'story' } },
    });
    expect(server.requests).toHaveLength(2);
    expect(format.schemaOf(body(server, 1))).toBeUndefined();
    expect(format.systemOf(body(server, 1))).toContain('OUTPUT FORMAT');
    expect(format.systemOf(body(server, 1))).toContain('"item_draft"');
    expect(recorded).toEqual(['writer']);
  });

  it('validates the prompt-only reply too: a mismatch is provider_bad_output', async () => {
    const { fx, runtime, server } = await setup([{ reply: textReply('{"title": 42}') }], {
      tier: 'writer',
      jsonSchemaMode: 'prompt_only',
    });
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
    expect(server.requests).toHaveLength(1);
    expect(format.schemaOf(body(server))).toBeUndefined();
  });

  it('keeps the system prompt of the caller first in prompt-only mode', async () => {
    const { fx, runtime, server } = await setup([{ reply: jsonReply({ title: 'T' }) }], {
      tier: 'writer',
      jsonSchemaMode: 'prompt_only',
    });
    await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(format.systemOf(body(server)).startsWith('You are a test assistant.\n\n')).toBe(true);
  });

  it('keeps the usage of a reply it threw away, and of the attempts before it', async () => {
    const { fx, runtime } = await setup([
      {
        reply: textReply('', {
          finish: 'length',
          usage: { promptTokens: 100, completionTokens: 200 },
        }),
        times: 1,
      },
      { reply: textReply('{"title": 42}', { usage: { promptTokens: 110, completionTokens: 9 } }) },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'provider_bad_output',
        discardedUsage: [
          { input: 100, output: 200 },
          { input: 110, output: 9 },
        ],
      },
    });
    if (!result.ok) expect(result.error.finish).toBeUndefined();
  });

  it('says the reply was cut at the output limit, and keeps its usage', async () => {
    const { fx, runtime } = await setup([
      {
        reply: textReply('{"title":"Half of a', {
          finish: 'length',
          usage: { promptTokens: 100, completionTokens: 256 },
        }),
      },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'provider_bad_output',
        finish: 'length',
        message: expect.stringContaining('cut off at the output limit') as string,
        discardedUsage: [{ input: 100, output: 256 }],
      },
    });
    expect(JSON.stringify(result)).not.toContain('Half of a');
  });

  it('keeps the usage of the cut replies when the retry is cut too', async () => {
    const { fx, runtime } = await setup([
      {
        reply: textReply('', {
          finish: 'length',
          usage: { promptTokens: 100, completionTokens: 50 },
        }),
      },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'provider_bad_output', finish: 'length', discardedUsage: [{}, {}] },
    });
  });

  it('puts the response usage and how the schema travelled on a success', async () => {
    const { fx, runtime } = await setup([
      { reply: jsonReply({ title: 'T' }, { usage: { promptTokens: 77, completionTokens: 5 } }) },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({
      ok: true,
      value: { response: { usage: { input: 77, output: 5 }, schemaMode: 'native' } },
    });
  });

  it('throws for a schema name providers refuse, before any request', async () => {
    const { fx, runtime, server } = await setup([{ reply: jsonReply({ title: 'T' }) }]);
    await expect(
      completeStructured(runtime.client, fx.config, modelRequest(), {
        name: 'bad name',
        schema: ItemDraft,
      }),
    ).rejects.toThrow(/schema name/);
    expect(server.requests).toHaveLength(0);
  });

  it('retries once with the limit doubled when the reply is empty and cut, then succeeds', async () => {
    const { fx, runtime, server } = await setup([
      { reply: textReply('', { finish: 'length' }), times: 1 },
      { reply: jsonReply({ title: 'After retry' }) },
    ]);
    const result = await completeStructured(
      runtime.client,
      fx.config,
      modelRequest({ maxOutputTokens: 200 }),
      spec,
    );
    expect(result).toMatchObject({ ok: true, value: { value: { title: 'After retry' } } });
    expect(server.requests).toHaveLength(2);
  });

  it('is provider_bad_output when the reply is cut twice', async () => {
    const { fx, runtime, server } = await setup([{ reply: textReply('', { finish: 'length' }) }]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
    expect(server.requests).toHaveLength(2);
  });

  it('is provider_bad_output for a cut reply whose partial JSON cannot be read', async () => {
    const { fx, runtime, server } = await setup([
      { reply: textReply('{"title":"Half of a', { finish: 'length' }) },
    ]);
    const result = await completeStructured(runtime.client, fx.config, modelRequest(), spec);
    expect(result).toMatchObject({ ok: false, error: { code: 'provider_bad_output' } });
    // It has text, so it is not the empty-length case: no retry.
    expect(server.requests).toHaveLength(1);
  });
});
