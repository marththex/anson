import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { probeCutWarning } from './probe.js';
import type { ContextProbeReport } from './probe.js';
import {
  NOT_A_MODEL_API,
  providerBusyMessage,
  tierUpdateFromProbe,
  ROUTING_WARNING,
  TOOL_CALLS_UNRELIABLE_WARNING,
  runConnectionTest,
  runTierTests,
} from './test-connection.js';
import type { ConnectionTestOptions, TierTestEntry } from './test-connection.js';
import { errorReply, jsonReply, textReply, toolCallReply } from '../../../test/support/fake-llm';
import type { FakeLlmScript, RecordedRequest } from '../../../test/support/fake-llm';
import { modelRequest } from '../../../test/support/provider-fixtures';
import { FORMAT_CASES, createRuntimeHarness } from '../../../test/support/provider-runtime';
import type { FormatCase, RuntimeSetup } from '../../../test/support/provider-runtime';

const SCHEMA_OK = { title: 'Connection test', count: 3, note: null };

/** What a healthy provider says: schema, tool call and tool result, plain text. */
function healthy(extra: FakeLlmScript[] = []): FakeLlmScript[] {
  return [
    ...extra,
    { name: 'schema', match: { responseSchema: true }, reply: jsonReply(SCHEMA_OK) },
    { name: 'schema-in-prompt', match: { prompt: 'OUTPUT FORMAT' }, reply: jsonReply(SCHEMA_OK) },
    {
      name: 'tool-result',
      match: { tool: 'record_number', hasToolResults: true },
      reply: textReply('Recorded.'),
    },
    {
      name: 'tool-call',
      match: { tool: 'record_number', hasToolResults: false },
      reply: toolCallReply('record_number', { n: 42 }),
    },
    { name: 'plain', reply: textReply('OK') },
  ];
}

const body = (r: RecordedRequest | undefined): Record<string, unknown> =>
  r?.body as Record<string, unknown>;

describe.each(FORMAT_CASES)('runConnectionTest: $name', (format: FormatCase) => {
  const harness = createRuntimeHarness();
  afterEach(() => harness.cleanup());

  const isResponses = format.name === 'Responses';
  const schemaRejection = isResponses
    ? "Unknown parameter: 'text.format'."
    : "Unknown parameter: 'response_format'.";
  const effortRejection = isResponses
    ? "Unknown parameter: 'reasoning.effort'."
    : "Unknown parameter: 'reasoning_effort'.";
  const effortKey = isResponses ? 'reasoning' : 'reasoning_effort';
  const hasEffort = (r: RecordedRequest): boolean => format.effortOf(body(r)) !== undefined;

  const provider = { settings: format.settings, config: { tier: 'writer' as const } };

  function opts(
    s: RuntimeSetup,
    extra: Partial<ConnectionTestOptions> = {},
  ): ConnectionTestOptions {
    return { client: s.runtime.client, ...extra };
  }

  describe('a healthy provider', () => {
    it('passes every check and reports what to store', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain).toMatchObject({ ok: true });
      expect(report.toolCall).toMatchObject({ ok: true, passed: 3, of: 3 });
      expect(report.toolCall.warn).toBeUndefined();
      expect(report.jsonSchema).toMatchObject({ ok: true, mode: 'native' });
      expect(report.streaming).toMatchObject({ ok: true, detected: 'sse' });
      expect(report.reasoningEffort).toEqual({ effort: 'low', status: 'supported' });
      expect(report.warnings).toEqual([]);
      expect(report.contextProbe).toBeUndefined();
      expect(report.routing).toBeUndefined();
      expect(report.cancelled).toBeUndefined();
      expect(report.capabilities).toEqual({
        toolCallsReliable: true,
        jsonSchemaMode: 'native',
        streaming: 'sse',
      });
      expect(report.tierUpdate).toEqual({
        tier: 'writer',
        reasoningEffortSupported: true,
        jsonSchemaMode: 'native',
      });
      for (const check of [report.plain, report.toolCall, report.jsonSchema, report.streaming]) {
        expect(check.ms).toBeGreaterThanOrEqual(0);
      }
      // 1 plain + 3 trials of 2 calls + 1 schema + 1 stream.
      expect(s.server.requests).toHaveLength(9);
      s.server.assertNoUnmatched();
    });

    it('sends a plain call with the system and user text of the design', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      await runConnectionTest(
        s.fx.config,
        opts(s, { reasoningEffort: 'medium', maxOutputTokens: 300 }),
      );
      const first = s.server.requests[0];
      expect(first?.lastUser).toBe('Reply with the word OK.');
      expect(first?.promptText).toContain('You are a connectivity test.');
      expect(format.effortOf(body(first))).toBe('medium');
      expect(format.limitOf(body(first))).toBe(300);
    });

    it('runs three tool trials, each with the tool-result round trip', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      await runConnectionTest(s.fx.config, opts(s));
      const withTool = s.server.requests.filter((r) => r.toolNames.includes('record_number'));
      expect(withTool).toHaveLength(6);
      expect(withTool.filter((r) => r.toolResults.length === 0)).toHaveLength(3);
      const second = withTool.filter((r) => r.toolResults.length > 0);
      expect(second).toHaveLength(3);
      expect(second[0]?.toolResults.join('')).toContain('42');
      expect(withTool[0]?.lastUser).toBe('Call record_number with n=42.');
    });

    it('asks for the optional-field schema natively, in strict form', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      await runConnectionTest(s.fx.config, opts(s));
      const request = s.server.requests.find((r) => r.responseSchema !== undefined);
      const schema = (request?.responseSchema ?? {}) as {
        required?: string[];
        properties?: Record<string, { type?: unknown }>;
        additionalProperties?: boolean;
      };
      expect(schema.required).toEqual(['title', 'count', 'note']);
      expect(schema.properties?.note?.type).toEqual(['string', 'null']);
      expect(schema.additionalProperties).toBe(false);
    });

    it('passes the reasoning items of the tool call back with the result', async () => {
      if (!isResponses) return;
      const withReasoning: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: false },
        reply: toolCallReply('record_number', { n: 42 }, { reasoning: [{ text: 'thinking' }] }),
      };
      const s = await harness.setup({ scripts: healthy([withReasoning]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.toolCall.passed).toBe(3);
      const second = s.server.requests.find((r) => r.toolResults.length > 0);
      const input = body(second).input as { type?: string; encrypted_content?: string }[];
      expect(
        input.some((i) => i.type === 'reasoning' && typeof i.encrypted_content === 'string'),
      ).toBe(true);
    });
  });

  describe('tool calls', () => {
    it.each([
      [1, true],
      [2, true],
    ])('warns when %i of 3 trials make the call', async (good) => {
      const flaky: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: false },
        reply: (_r, n) =>
          n < good ? toolCallReply('record_number', { n: 42 }) : textReply('no call'),
      };
      const s = await harness.setup({ scripts: healthy([flaky]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.toolCall).toMatchObject({ ok: true, passed: good, warn: 'unreliable' });
      expect(report.warnings).toContain(TOOL_CALLS_UNRELIABLE_WARNING);
      expect(report.capabilities.toolCallsReliable).toBe(false);
    });

    it('fails when no trial passes, without echoing what the model said', async () => {
      const refuses: FakeLlmScript = {
        match: { tool: 'record_number' },
        reply: textReply('MODEL-SAID-THIS'),
      };
      const s = await harness.setup({ scripts: healthy([refuses]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.toolCall).toMatchObject({ ok: false, passed: 0 });
      expect(report.toolCall.warn).toBeUndefined();
      expect(report.toolCall.error).toBe('The model did not call the tool.');
      expect(report.warnings).toEqual([]);
      expect(report.capabilities.toolCallsReliable).toBe(false);
      expect(JSON.stringify(report)).not.toContain('MODEL-SAID-THIS');
    });

    it('fails a trial whose arguments are wrong or whose follow-up has no text', async () => {
      const wrong: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: false },
        reply: toolCallReply('record_number', { n: 41 }),
      };
      const s1 = await harness.setup({ scripts: healthy([wrong]) }, provider);
      const r1 = await runConnectionTest(s1.fx.config, opts(s1));
      expect(r1.toolCall).toMatchObject({
        passed: 0,
        error: expect.stringContaining('n=42') as string,
      });

      const silent: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: true },
        reply: textReply('  '),
      };
      const s2 = await harness.setup({ scripts: healthy([silent]) }, provider);
      const r2 = await runConnectionTest(s2.fx.config, opts(s2));
      expect(r2.toolCall).toMatchObject({
        passed: 0,
        error: 'The model sent no text after the tool result.',
      });
    });

    it('reports a model that does not support tools, and still runs the other checks', async () => {
      const noTools: FakeLlmScript = {
        match: { tool: 'record_number' },
        reply: errorReply(400, { message: 'registry.example/model does not support tools' }),
      };
      const s = await harness.setup({ scripts: healthy([noTools]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain.ok).toBe(true);
      expect(report.toolCall).toMatchObject({ ok: false, passed: 0 });
      expect(report.toolCall.error).toBeDefined();
      expect(report.capabilities.toolCallsReliable).toBe(false);
      expect(report.jsonSchema.ok).toBe(true);
      expect(report.streaming.ok).toBe(true);
      s.server.unmatched.length = 0;
    });
  });

  describe('connection failures', () => {
    it('reports an authentication failure and skips the rest', async () => {
      const s = await harness.setup({ scripts: [{ reply: errorReply(401) }] }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain.ok).toBe(false);
      expect(report.plain.error).toBeDefined();
      for (const check of [report.toolCall, report.jsonSchema, report.streaming]) {
        expect(check).toMatchObject({ ok: false, skipped: true });
      }
      expect(report.capabilities).toEqual({});
      expect(report.tierUpdate).toEqual({ tier: 'writer' });
      expect(report.reasoningEffort.status).toBe('unknown');
      expect(s.server.requests).toHaveLength(1);
    });

    it('reports an unreachable server', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      await s.server.stop();
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain).toMatchObject({ ok: false });
      expect(report.plain.error).toMatch(/reach/i);
      expect(report.toolCall.skipped).toBe(true);
      expect(report.capabilities).toEqual({});
    });

    it('reports a timeout', async () => {
      const s = await harness.setup(
        { scripts: [{ reply: textReply('OK', { delayMs: 2000 }) }] },
        { ...provider, settings: { ...format.settings, timeoutMs: 150 } },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain.ok).toBe(false);
      expect(report.plain.error).toMatch(/time|slow|respond/i);
      expect(report.toolCall.skipped).toBe(true);
      expect(s.server.requests).toHaveLength(1);
    });

    it('keeps going after a failure that is not auth, timeout or network (a 404 for the model)', async () => {
      const s = await harness.setup({ scripts: [{ reply: errorReply(404) }] }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain.ok).toBe(false);
      expect(report.toolCall.skipped).toBeUndefined();
      expect(report.toolCall.passed).toBe(0);
      expect(s.server.requests.length).toBeGreaterThan(5);
    });

    it('ends the test when the server answers 200 with something that is not JSON (wrong URL, login page)', async () => {
      const html: FakeLlmScript = {
        reply: errorReply(200, { body: '<html><body>Please log in</body></html>' }),
      };
      const s = await harness.setup({ scripts: [html] }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain).toMatchObject({ ok: false, error: NOT_A_MODEL_API });
      expect(report.plain.error).toMatch(/base URL/);
      for (const check of [report.toolCall, report.jsonSchema, report.streaming]) {
        expect(check).toMatchObject({ ok: false, skipped: true });
      }
      expect(report.capabilities).toEqual({});
      expect(report.tierUpdate).toEqual({ tier: 'writer' });
      expect(s.server.requests).toHaveLength(1);
      expect(JSON.stringify(report)).not.toContain('Please log in');
    });

    it('never puts the key in the report, even when the server echoes it', async () => {
      const echo = errorReply(401, {
        message: 'Incorrect API key provided: sk-test-0123456789abcdef.',
      });
      const s = await harness.setup({ scripts: [{ reply: echo }] }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(JSON.stringify(report)).not.toContain('sk-test-0123456789abcdef');
    });
  });

  describe('JSON schema', () => {
    it('reports prompt_only when native mode is rejected, and says which tier to record', async () => {
      const rejects: FakeLlmScript = {
        match: { responseSchema: true },
        reply: errorReply(400, { message: schemaRejection }),
      };
      const s = await harness.setup({ scripts: healthy([rejects]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: true, mode: 'prompt_only' });
      expect(report.capabilities.jsonSchemaMode).toBe('prompt_only');
      expect(report.tierUpdate.jsonSchemaMode).toBe('prompt_only');
      expect(s.schemaRecorded).toEqual(['writer']);
    });

    it('retries in the prompt when the native reply is not valid JSON', async () => {
      const garbage: FakeLlmScript = {
        match: { responseSchema: true },
        reply: textReply('I cannot do that'),
      };
      const s = await harness.setup({ scripts: healthy([garbage]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: true, mode: 'prompt_only' });
      expect(report.tierUpdate.jsonSchemaMode).toBe('prompt_only');
    });

    it('reports failed when neither mode gives valid JSON, and stores no mode for the tier', async () => {
      const garbage: FakeLlmScript = {
        match: (r) => r.promptText.includes('count 3') && r.toolNames.length === 0,
        reply: textReply('no json here'),
      };
      const s = await harness.setup({ scripts: healthy([garbage]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: false, mode: 'failed' });
      expect(report.jsonSchema.error).toBeDefined();
      expect(report.capabilities.jsonSchemaMode).toBe('failed');
      expect(report.tierUpdate).not.toHaveProperty('jsonSchemaMode');
    });

    it('retests native mode with forceNativeSchema, so a tier that fell back can be reset', async () => {
      const s = await harness.setup(
        { scripts: healthy() },
        { ...provider, config: { tier: 'writer', jsonSchemaMode: 'prompt_only' } },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: true, mode: 'native' });
      expect(report.tierUpdate.jsonSchemaMode).toBe('native');
      const sentNative = s.server.requests.filter((r) => r.responseSchema !== undefined);
      expect(sentNative).toHaveLength(1);
    });

    it('forgets an earlier fallback in this process once native mode works again', async () => {
      const rejects: FakeLlmScript = {
        match: { responseSchema: true },
        reply: errorReply(400, { message: schemaRejection }),
      };
      const s = await harness.setup({ scripts: healthy([rejects]) }, provider);
      expect((await runConnectionTest(s.fx.config, opts(s))).jsonSchema.mode).toBe('prompt_only');
      s.server.setScripts(healthy());
      s.server.reset();
      const again = await runConnectionTest(s.fx.config, opts(s));
      expect(again.jsonSchema.mode).toBe('native');
      // A later ordinary call (no force) now sends the schema natively again.
      s.server.reset();
      await s.runtime.client.complete(
        s.fx.config,
        modelRequest({
          responseSchema: { name: 'later', schema: { type: 'object', properties: {} } },
        }),
      );
      expect(s.server.requests[0]?.responseSchema).toBeDefined();
    });
  });

  describe('reasoning effort', () => {
    const rejectsEffort: FakeLlmScript = {
      match: { where: hasEffort },
      reply: errorReply(400, { message: effortRejection }),
    };

    it('reports a tier whose provider rejects the field, and the tier to flag', async () => {
      const s = await harness.setup({ scripts: healthy([rejectsEffort]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain.ok).toBe(true);
      expect(report.reasoningEffort).toEqual({ effort: 'low', status: 'unsupported' });
      expect(report.tierUpdate.reasoningEffortSupported).toBe(false);
      expect(s.effortRecorded).toEqual(['writer']);
      // Only the first request carried the field; the rest of the test left it out.
      expect(s.server.requests.filter(hasEffort)).toHaveLength(1);
      expect(report.toolCall.passed).toBe(3);
    });

    it('retests a tier flagged unsupported, and re-enables it when the provider takes the field', async () => {
      const s = await harness.setup(
        { scripts: healthy() },
        { ...provider, config: { tier: 'writer', reasoningEffortSupported: false } },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.reasoningEffort.status).toBe('supported');
      expect(report.tierUpdate.reasoningEffortSupported).toBe(true);
      expect(hasEffort(s.server.requests[0] as RecordedRequest)).toBe(true);
    });

    it('does not flag the tier when only the value was refused', async () => {
      const refusesValue: FakeLlmScript = {
        match: { where: hasEffort },
        reply: errorReply(400, {
          message: `Invalid value for '${effortKey === 'reasoning' ? 'reasoning.effort' : 'reasoning_effort'}': 'low'. Supported values are: 'none'.`,
        }),
      };
      const s = await harness.setup({ scripts: healthy([refusesValue]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.reasoningEffort.status).toBe('value_rejected');
      expect(report.tierUpdate).not.toHaveProperty('reasoningEffortSupported');
      expect(s.effortRecorded).toEqual([]);
    });

    it('says when a provider setting decides the field', async () => {
      const s = await harness.setup(
        { scripts: healthy() },
        { ...provider, settings: { ...format.settings, omitFields: [effortKey] } },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.reasoningEffort.status).toBe('by_setting');
      expect(report.tierUpdate).not.toHaveProperty('reasoningEffortSupported');
    });

    it('records nothing for a provider-only test (no tier)', async () => {
      const s = await harness.setup(
        { scripts: healthy([rejectsEffort]) },
        { settings: format.settings },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.reasoningEffort.status).toBe('unsupported');
      expect(report.tierUpdate.tier).toBeUndefined();
      expect(s.effortRecorded).toEqual([]);
    });
  });

  describe('streaming', () => {
    const streamAs = (mode: 'sse' | 'ndjson' | 'json'): FakeLlmScript => ({
      match: { stream: true },
      reply: textReply('OK', { mode }),
    });

    it.each([
      ['sse', 'sse'],
      ['ndjson', 'ndjson'],
      ['json', 'none'],
    ] as const)('detects %s as %s', async (mode, detected) => {
      const s = await harness.setup({ scripts: healthy([streamAs(mode)]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.streaming).toMatchObject({ ok: true, detected });
      expect(report.capabilities.streaming).toBe(detected);
    });

    it('does not stream when the provider turns it off', async () => {
      const s = await harness.setup(
        { scripts: healthy() },
        { ...provider, settings: { ...format.settings, streamFormat: 'off' } },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.streaming).toMatchObject({ ok: true, skipped: true });
      expect(report.streaming.detected).toBeUndefined();
      expect(report.capabilities).not.toHaveProperty('streaming');
      expect(s.server.requests.some((r) => r.stream)).toBe(false);
    });

    it('records nothing when the stream fails before its format is known', async () => {
      const fails: FakeLlmScript = {
        match: { stream: true },
        reply: errorReply(500, { message: 'boom' }),
      };
      const s = await harness.setup({ scripts: healthy([fails]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.streaming.ok).toBe(false);
      expect(report.streaming.detected).toBeUndefined();
      expect(report.streaming.error).toBeDefined();
      expect(report.capabilities).not.toHaveProperty('streaming');
    });
  });

  describe('context probe', () => {
    it('is not run unless asked for', async () => {
      const s = await harness.setup({ scripts: healthy(), window: 16384 }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.contextProbe).toBeUndefined();
      expect(report.tierUpdate).not.toHaveProperty('detectedContext');
    });

    it('stores the first passing step of a truncating server as the lower bound', async () => {
      const s = await harness.setup({ scripts: healthy(), window: 16384 }, provider);
      const report = await runConnectionTest(
        s.fx.config,
        opts(s, { probe: { contextWindow: 32768 } }),
      );
      expect(report.contextProbe).toMatchObject({ ok: false, detected: 15400, step: 50 });
      expect(report.tierUpdate.detectedContext).toBe(15400);
      expect(report.warnings).toEqual([probeCutWarning(15400)]);
    });

    it('clears the stored value when the server takes the whole prompt', async () => {
      const s = await harness.setup({ scripts: healthy(), window: 16384 }, provider);
      const report = await runConnectionTest(
        s.fx.config,
        opts(s, { probe: { contextWindow: 16384 } }),
      );
      expect(report.contextProbe).toMatchObject({ ok: true, calls: 1 });
      expect(report.tierUpdate.detectedContext).toBeNull();
      expect(report.warnings).toEqual([]);
    });

    it('clears it too when no step passes', async () => {
      const s = await harness.setup({ scripts: healthy(), window: 1500 }, provider);
      const report = await runConnectionTest(
        s.fx.config,
        opts(s, { probe: { contextWindow: 32768 } }),
      );
      expect(report.contextProbe).toMatchObject({ ok: false, calls: 4 });
      expect(report.tierUpdate.detectedContext).toBeNull();
      expect(report.warnings).toHaveLength(1);
    });
  });

  describe('routing', () => {
    it('passes when the model asks for the items group', async () => {
      const asks: FakeLlmScript = {
        match: { tool: 'request_tools' },
        reply: toolCallReply('request_tools', { groups: ['items'] }),
      };
      const s = await harness.setup({ scripts: healthy([asks]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s, { routing: true }));
      expect(report.routing).toMatchObject({ ok: true });
      expect(report.warnings).toEqual([]);
      const sent = s.server.requests.find((r) => r.toolNames.includes('request_tools'));
      expect(sent?.toolNames.sort()).toEqual(['compute_metric', 'request_tools', 'search_items']);
      expect(sent?.lastUser).toBe('Move item X-1 to Review.');
    });

    it('passes when the model calls an items tool directly (auto-grant)', async () => {
      const direct: FakeLlmScript = {
        match: { tool: 'request_tools' },
        reply: toolCallReply('move_item', { key: 'X-1', column: 'Review' }),
      };
      const s = await harness.setup({ scripts: healthy([direct]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s, { routing: true }));
      expect(report.routing?.ok).toBe(true);
    });

    it.each([
      ['asks for another group', toolCallReply('request_tools', { groups: ['sprints'] })],
      ['answers in text', textReply('Done!')],
    ])('only warns when the model %s', async (_name, reply) => {
      const s = await harness.setup(
        { scripts: healthy([{ match: { tool: 'request_tools' }, reply }]) },
        provider,
      );
      const report = await runConnectionTest(s.fx.config, opts(s, { routing: true }));
      expect(report.routing).toMatchObject({ ok: false, warn: ROUTING_WARNING });
      expect(report.warnings).toEqual([ROUTING_WARNING]);
      expect(report.plain.ok).toBe(true);
    });
  });

  describe.each([408, 429, 500, 502, 503])(
    'a throttling or failing provider (HTTP %i)',
    (status) => {
      const callTool = toolCallReply('record_number', { n: 42 });

      it('ends the test on the plain call and concludes nothing', async () => {
        const s = await harness.setup({ scripts: [{ reply: errorReply(status) }] }, provider);
        const report = await runConnectionTest(s.fx.config, opts(s));
        expect(report.plain).toMatchObject({ ok: false, error: providerBusyMessage(status) });
        for (const check of [report.toolCall, report.jsonSchema, report.streaming]) {
          expect(check).toMatchObject({ ok: false, skipped: true });
        }
        expect(report.capabilities).toEqual({});
        expect(report.tierUpdate).toEqual({ tier: 'writer' });
        expect(s.server.requests).toHaveLength(1);
      });

      it('makes a tool trial inconclusive: no warning, nothing stored', async () => {
        const busy: FakeLlmScript = {
          match: { tool: 'record_number', hasToolResults: false },
          reply: (_r, n) => (n === 0 ? callTool : errorReply(status)),
        };
        const s = await harness.setup({ scripts: healthy([busy]) }, provider);
        const report = await runConnectionTest(s.fx.config, opts(s));
        expect(report.toolCall).toMatchObject({ ok: false, passed: 1, inconclusive: true });
        expect(report.toolCall.warn).toBeUndefined();
        expect(report.warnings).toEqual([]);
        expect(report.capabilities).not.toHaveProperty('toolCallsReliable');
      });

      it('does not turn three failed trials into "tool calls unreliable"', async () => {
        const busy: FakeLlmScript = {
          match: { tool: 'record_number' },
          reply: errorReply(status),
        };
        const s = await harness.setup({ scripts: healthy([busy]) }, provider);
        const report = await runConnectionTest(s.fx.config, opts(s));
        expect(report.toolCall).toMatchObject({ ok: false, passed: 0, inconclusive: true });
        expect(report.capabilities).not.toHaveProperty('toolCallsReliable');
      });

      it('makes the schema check inconclusive: nothing stored for the mode', async () => {
        const busy: FakeLlmScript = { match: { responseSchema: true }, reply: errorReply(status) };
        const s = await harness.setup({ scripts: healthy([busy]) }, provider);
        const report = await runConnectionTest(s.fx.config, opts(s));
        expect(report.jsonSchema).toMatchObject({ ok: false, inconclusive: true });
        expect(report.capabilities).not.toHaveProperty('jsonSchemaMode');
        expect(report.tierUpdate).not.toHaveProperty('jsonSchemaMode');
        expect(report.streaming.ok).toBe(true);
      });
    },
  );

  describe('a schema reply cut at the output limit', () => {
    it('is inconclusive in both modes, never stored as failed', async () => {
      const cut: FakeLlmScript = {
        match: (r) => r.promptText.includes('count 3') && r.toolNames.length === 0 && !r.stream,
        reply: { text: '{"title":"Conn', finish: 'length' },
      };
      const s = await harness.setup({ scripts: healthy([cut]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: false, mode: 'failed', inconclusive: true });
      expect(report.jsonSchema.error).toMatch(/output limit/);
      expect(report.capabilities).not.toHaveProperty('jsonSchemaMode');
      expect(report.tierUpdate).not.toHaveProperty('jsonSchemaMode');
    });
  });

  describe('a schema reply cut natively', () => {
    it('is inconclusive and is not recorded as prompt_only, even though prompt mode would work', async () => {
      const cutNative: FakeLlmScript = {
        match: { responseSchema: true },
        reply: { text: '{"title":"Conn', finish: 'length' },
      };
      const s = await harness.setup({ scripts: healthy([cutNative]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: false, inconclusive: true });
      expect(report.jsonSchema.error).toMatch(/output limit/);
      expect(report.capabilities).not.toHaveProperty('jsonSchemaMode');
      expect(report.tierUpdate).not.toHaveProperty('jsonSchemaMode');
      expect(s.schemaRecorded).toEqual([]);
      // One schema request: the prompt-mode retry did not happen.
      expect(
        s.server.requests.filter((r) => r.promptText.includes('count 3') && !r.stream),
      ).toHaveLength(1);
    });
  });

  describe('a schema reply cut only in prompt mode', () => {
    it('is inconclusive too: the native reply was garbage, the prompt-mode one ran out of tokens', async () => {
      const garbage: FakeLlmScript = {
        match: { responseSchema: true },
        reply: textReply('not json'),
      };
      const cut: FakeLlmScript = {
        match: { prompt: 'OUTPUT FORMAT' },
        reply: { text: '{"title":"Conn', finish: 'length' },
      };
      const s = await harness.setup({ scripts: healthy([garbage, cut]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: false, inconclusive: true });
      expect(report.capabilities).not.toHaveProperty('jsonSchemaMode');
    });
  });

  describe('time budget values', () => {
    it.each([Number.NaN, 0, -5, Number.POSITIVE_INFINITY, 2 ** 40])(
      'a budget of %s gives a normal result, not a throw',
      async (timeBudgetMs) => {
        const s = await harness.setup({ scripts: healthy(), window: 16384 }, provider);
        const report = await runConnectionTest(
          s.fx.config,
          opts(s, { timeBudgetMs, probe: { contextWindow: 16384, timeBudgetMs } }),
        );
        expect(report.timedOut).toBeUndefined();
        expect(report.plain.ok).toBe(true);
        expect(report.contextProbe).toMatchObject({ ok: true });
      },
    );
  });

  describe('the probe update for a probe-only action', () => {
    it('turns a probe report into tierUpdate fields', async () => {
      const s = await harness.setup({ scripts: healthy(), window: 16384 }, provider);
      const report = await runConnectionTest(
        s.fx.config,
        opts(s, { probe: { contextWindow: 32768 } }),
      );
      expect(report.contextProbe).toBeDefined();
      expect(tierUpdateFromProbe(report.contextProbe as ContextProbeReport)).toStrictEqual({
        detectedContext: 15400,
      });
      expect(report.tierUpdate.detectedContext).toBe(15400);
    });

    it.each([
      [{ detectedContext: null }, { detectedContext: null }],
      [{ detectedContext: 9000 }, { detectedContext: 9000 }],
      [{}, {}],
    ])('maps %j to %j', (probe, expected) => {
      const base: ContextProbeReport = { requested: 1, reported: 0, ok: false, calls: 1, ms: 0 };
      const update = tierUpdateFromProbe({ ...base, ...probe });
      expect(update).toStrictEqual(expected);
      // An empty update has no key at all: "absent leaves the stored value", not "undefined".
      expect(Object.hasOwn(update, 'detectedContext')).toBe('detectedContext' in expected);
    });
  });

  describe('cancel', () => {
    it('stops during a call and skips the checks after it', async () => {
      const s = await harness.setup(
        { scripts: [{ reply: textReply('OK', { hang: true }) }] },
        provider,
      );
      const controller = new AbortController();
      const running = runConnectionTest(s.fx.config, opts(s, { signal: controller.signal }));
      for (let i = 0; i < 500 && s.server.requests.length === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      controller.abort();
      const report = await running;
      expect(report.cancelled).toBe(true);
      expect(report.plain.ok).toBe(false);
      expect(report.toolCall.skipped).toBe(true);
      expect(report.jsonSchema.skipped).toBe(true);
      expect(report.streaming.skipped).toBe(true);
      expect(report.capabilities).toEqual({});
      expect(s.server.requests).toHaveLength(1);
    });

    it('does nothing when already cancelled', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      const controller = new AbortController();
      controller.abort();
      const report = await runConnectionTest(s.fx.config, opts(s, { signal: controller.signal }));
      expect(report.cancelled).toBe(true);
      expect(s.server.requests).toHaveLength(0);
    });

    it('keeps what it learned before a cancel between checks', async () => {
      const controller = new AbortController();
      const cancelAfterSchema: FakeLlmScript = {
        match: { responseSchema: true },
        reply: () => {
          controller.abort();
          return jsonReply(SCHEMA_OK);
        },
      };
      const s = await harness.setup({ scripts: healthy([cancelAfterSchema]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s, { signal: controller.signal }));
      expect(report.cancelled).toBe(true);
      expect(report.toolCall).toMatchObject({ ok: true, passed: 3 });
      expect(report.streaming.skipped).toBe(true);
      expect(s.server.requests.some((r) => r.stream)).toBe(false);
    });
  });

  describe('the effort retest across runs on one runtime (clearEffortMemory)', () => {
    it('shows a tier that fell back as supported once the provider takes the field again', async () => {
      const rejectsEffort: FakeLlmScript = {
        match: { where: hasEffort },
        reply: errorReply(400, { message: effortRejection }),
      };
      const s = await harness.setup({ scripts: healthy([rejectsEffort]) }, provider);
      const first = await runConnectionTest(s.fx.config, opts(s));
      expect(first.reasoningEffort.status).toBe('unsupported');
      expect(s.effortRecorded).toEqual(['writer']);
      // The client now remembers the fallback; without the retest the field would never be sent.
      s.server.setScripts(healthy());
      s.server.reset();
      const second = await runConnectionTest(s.fx.config, opts(s));
      expect(second.reasoningEffort).toEqual({ effort: 'low', status: 'supported' });
      expect(second.tierUpdate.reasoningEffortSupported).toBe(true);
      expect(hasEffort(s.server.requests[0] as RecordedRequest)).toBe(true);
    });
  });

  describe('replies that came back unusable (provider_bad_output)', () => {
    it('fails the plain check only and still runs the others', async () => {
      const cutShort: FakeLlmScript = {
        match: { lastUser: 'Reply with the word OK.', stream: false },
        reply: { text: '', finish: 'length' },
      };
      const s = await harness.setup({ scripts: healthy([cutShort]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.plain.ok).toBe(false);
      expect(report.plain.error).toBeDefined();
      expect(report.plain.skipped).toBeUndefined();
      expect(report.toolCall).toMatchObject({ ok: true, passed: 3 });
      expect(report.jsonSchema).toMatchObject({ ok: true, mode: 'native' });
      expect(report.streaming).toMatchObject({ ok: true, detected: 'sse' });
      expect(report.reasoningEffort.status).toBe('unknown');
    });

    it('counts a tool trial that ends in bad output as failed and runs the other trials', async () => {
      const emptyTwice: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: true },
        reply: (_r, n) => (n < 2 ? { text: '', finish: 'length' } : textReply('Recorded.')),
      };
      const s = await harness.setup({ scripts: healthy([emptyTwice]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.toolCall).toMatchObject({ ok: true, passed: 2, warn: 'unreliable' });
      expect(report.toolCall.inconclusive).toBeUndefined();
      expect(report.capabilities.toolCallsReliable).toBe(false);
      expect(report.warnings).toContain(TOOL_CALLS_UNRELIABLE_WARNING);
    });
  });

  describe('tool trials cut short', () => {
    const call = toolCallReply('record_number', { n: 42 });

    it('a dropped connection in trial 2 gives no verdict and no warning', async () => {
      const drops: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: false },
        reply: (_r, n) => (n === 1 ? { ...call, disconnectAfter: 0 } : call),
      };
      const s = await harness.setup({ scripts: healthy([drops]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.toolCall).toMatchObject({ ok: false, passed: 1, inconclusive: true });
      expect(report.toolCall.warn).toBeUndefined();
      expect(report.warnings).toEqual([]);
      expect(report.capabilities).not.toHaveProperty('toolCallsReliable');
      expect(report.capabilities.jsonSchemaMode).toBe('native');
    });

    it('a cancel in trial 2 gives no verdict and no warning', async () => {
      const controller = new AbortController();
      const cancels: FakeLlmScript = {
        match: { tool: 'record_number', hasToolResults: false },
        reply: (_r, n) => {
          if (n === 1) controller.abort();
          return call;
        },
      };
      const s = await harness.setup({ scripts: healthy([cancels]) }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s, { signal: controller.signal }));
      expect(report.cancelled).toBe(true);
      expect(report.toolCall).toMatchObject({ ok: false, passed: 1, inconclusive: true });
      expect(report.toolCall.warn).toBeUndefined();
      expect(report.warnings).toEqual([]);
      expect(report.capabilities).toEqual({});
    });
  });

  describe('a schema mode decided by settings', () => {
    it('is reported as prompt_only but never stored as learned', async () => {
      const schemaKey = isResponses ? 'text' : 'response_format';
      const s = await harness.setup(
        { scripts: healthy() },
        { ...provider, settings: { ...format.settings, omitFields: [schemaKey] } },
      );
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.jsonSchema).toMatchObject({ ok: true, mode: 'prompt_only', bySetting: true });
      expect(report.capabilities).not.toHaveProperty('jsonSchemaMode');
      expect(report.tierUpdate).not.toHaveProperty('jsonSchemaMode');
      expect(s.schemaRecorded).toEqual([]);
    });
  });

  describe('time budget', () => {
    it('ends a slow test as timed out, with partial results that store nothing', async () => {
      const s = await harness.setup(
        { scripts: [{ reply: textReply('OK', { delayMs: 3000 }) }] },
        provider,
      );
      const started = Date.now();
      const report = await runConnectionTest(s.fx.config, opts(s, { timeBudgetMs: 150 }));
      expect(Date.now() - started).toBeLessThan(2500);
      expect(report.timedOut).toBe(true);
      expect(report.cancelled).toBeUndefined();
      expect(report.plain.ok).toBe(false);
      expect(report.toolCall.skipped).toBe(true);
      expect(report.capabilities).toEqual({});
      expect(report.tierUpdate).toEqual({ tier: 'writer' });
    });

    it('is cancelled, not timed out, when the caller cancels first', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      const controller = new AbortController();
      controller.abort();
      const report = await runConnectionTest(
        s.fx.config,
        opts(s, { signal: controller.signal, timeBudgetMs: 1 }),
      );
      expect(report.cancelled).toBe(true);
      expect(report.timedOut).toBeUndefined();
    });

    it('lets a normal test finish well inside the default budget', async () => {
      const s = await harness.setup({ scripts: healthy() }, provider);
      const report = await runConnectionTest(s.fx.config, opts(s));
      expect(report.timedOut).toBeUndefined();
      expect(report.cancelled).toBeUndefined();
    });
  });
});

describe('design 9.7 and the warning texts', () => {
  it('quotes the unreliable-tool-calls warning word for word', () => {
    const design = readFileSync(join(process.cwd(), 'docs', 'design.md'), 'utf8');
    expect(design).toContain(`"${TOOL_CALLS_UNRELIABLE_WARNING}"`);
    expect(TOOL_CALLS_UNRELIABLE_WARNING).toMatch(/^This model does not make tool calls reliably/);
  });
});

describe('runTierTests', () => {
  const harness = createRuntimeHarness();
  afterEach(() => harness.cleanup());

  function entries(
    s: RuntimeSetup,
    shape: Partial<Record<'triage' | 'writer' | 'planner', Partial<TierTestEntry>>> = {},
  ): TierTestEntry[] {
    return (['triage', 'writer', 'planner'] as const).map((tier) => ({
      tier,
      providerId: 'prov-1',
      config: { ...s.fx.config, model: 'm1' },
      reasoningEffort: tier === 'triage' ? 'none' : tier === 'writer' ? 'low' : 'medium',
      maxOutputTokens: 512,
      contextWindow: 32768,
      ...shape[tier],
    }));
  }

  it('tests once when every tier maps to the same provider and model', async () => {
    const s = await harness.setup({ scripts: healthy() });
    const results = await runTierTests(entries(s), { client: s.runtime.client });
    expect(s.server.requests).toHaveLength(9);
    expect(results.map((r) => r.tier)).toEqual(['triage', 'writer', 'planner']);
    for (const r of results) {
      expect(r.sharedWith).toEqual(['triage', 'writer', 'planner']);
      expect(r.report.tierUpdate).toMatchObject({ tier: r.tier, jsonSchemaMode: 'native' });
      expect(r.report.toolCall.passed).toBe(3);
    }
    // The shared test ran with the first tier's effort.
    expect(body(s.server.requests[0])).toMatchObject({ reasoning_effort: 'none' });
  });

  it('carries the probe result only to tiers with the same context_window', async () => {
    const s = await harness.setup({ scripts: healthy(), window: 16384 });
    const results = await runTierTests(entries(s, { planner: { contextWindow: 65536 } }), {
      client: s.runtime.client,
      probe: true,
    });
    expect(results[0]?.report.tierUpdate.detectedContext).toBe(15400);
    expect(results[1]?.report.tierUpdate.detectedContext).toBe(15400);
    expect(results[2]?.report.tierUpdate).not.toHaveProperty('detectedContext');
    // The tier with another window has no probe result at all, and not the probe's warning either.
    expect(results[1]?.report.contextProbe).toMatchObject({ detected: 15400 });
    expect(results[2]?.report.contextProbe).toBeUndefined();
    expect(results[0]?.report.warnings).toEqual([probeCutWarning(15400)]);
    expect(results[2]?.report.warnings).toEqual([]);
  });

  it('tests once per model: two tiers on one model share a test, the third has its own', async () => {
    const s = await harness.setup({ scripts: healthy() });
    const other = { config: { ...s.fx.config, model: 'm2' } };
    const results = await runTierTests(entries(s, { writer: other }), { client: s.runtime.client });
    expect(s.server.requests).toHaveLength(18);
    expect(results.map((r) => r.tier)).toEqual(['triage', 'writer', 'planner']);
    expect(results.map((r) => r.sharedWith)).toEqual([
      ['triage', 'planner'],
      undefined,
      ['triage', 'planner'],
    ]);
    expect(new Set(s.server.requests.map((r) => r.model))).toEqual(new Set(['m1', 'm2']));
  });

  it('tests once per provider and model: another provider is its own group', async () => {
    const s = await harness.setup({ scripts: healthy() });
    const results = await runTierTests(entries(s, { planner: { providerId: 'prov-2' } }), {
      client: s.runtime.client,
    });
    expect(results).toHaveLength(3);
    expect(s.server.requests).toHaveLength(18);
    expect(results.map((r) => r.sharedWith)).toEqual([
      ['triage', 'writer'],
      ['triage', 'writer'],
      undefined,
    ]);
  });

  it('gives each tier its own copy of the report', async () => {
    const s = await harness.setup({ scripts: healthy() });
    const results = await runTierTests(entries(s), { client: s.runtime.client });
    const [first, second] = results;
    expect(first?.report).not.toBe(second?.report);
    expect(first?.report.warnings).not.toBe(second?.report.warnings);
    expect(first?.report.capabilities).not.toBe(second?.report.capabilities);
    if (first === undefined) throw new Error('no result');
    first.report.warnings.push('changed');
    first.report.capabilities.streaming = 'none';
    expect(second?.report.warnings).toEqual([]);
    expect(second?.report.capabilities.streaming).toBe('sse');
  });

  it('tests a single mapped tier, and returns nothing for none', async () => {
    const s = await harness.setup({ scripts: healthy() });
    const one = await runTierTests(entries(s).slice(1, 2), { client: s.runtime.client });
    expect(one).toHaveLength(1);
    expect(one[0]?.sharedWith).toBeUndefined();
    expect(await runTierTests([], { client: s.runtime.client })).toEqual([]);
  });

  describe('what a shared test carries to the other tiers', () => {
    const rejectsNone = (message: string): FakeLlmScript => ({
      match: { where: (r) => (r.body as Record<string, unknown>).reasoning_effort === 'none' },
      reply: errorReply(400, { message }),
    });

    it('keeps an "unsupported" result to the tiers with the same effort', async () => {
      const s = await harness.setup({
        scripts: healthy([rejectsNone("Unknown parameter: 'reasoning_effort'.")]),
      });
      const results = await runTierTests(entries(s), { client: s.runtime.client });
      const [triage, writer, planner] = results;
      expect(triage?.report.reasoningEffort).toEqual({ effort: 'none', status: 'unsupported' });
      expect(triage?.report.tierUpdate.reasoningEffortSupported).toBe(false);
      for (const other of [writer, planner]) {
        expect(other?.report.reasoningEffort.status).toBe('unknown');
        expect(other?.report.tierUpdate).not.toHaveProperty('reasoningEffortSupported');
      }
      expect(writer?.report.reasoningEffort.effort).toBe('low');
      // Model-level results still reach every tier.
      for (const r of results) {
        expect(r.report.tierUpdate.jsonSchemaMode).toBe('native');
        expect(r.report.capabilities.toolCallsReliable).toBe(true);
      }
    });

    it('keeps a refused value to the tested tier', async () => {
      const s = await harness.setup({
        scripts: healthy([rejectsNone("Invalid value: 'none' for reasoning_effort.")]),
      });
      const results = await runTierTests(entries(s), { client: s.runtime.client });
      expect(results[0]?.report.reasoningEffort.status).toBe('value_rejected');
      expect(results[1]?.report.reasoningEffort.status).toBe('unknown');
      expect(results[2]?.report.tierUpdate).not.toHaveProperty('reasoningEffortSupported');
    });

    it('carries "supported" to every tier, whatever their effort', async () => {
      const s = await harness.setup({ scripts: healthy() });
      const results = await runTierTests(entries(s), { client: s.runtime.client });
      for (const r of results) {
        expect(r.report.reasoningEffort.status).toBe('supported');
        expect(r.report.tierUpdate.reasoningEffortSupported).toBe(true);
      }
      expect(results.map((r) => r.report.reasoningEffort.effort)).toEqual([
        'none',
        'low',
        'medium',
      ]);
    });

    it('ends a mapping that runs out of its time budget', async () => {
      const s = await harness.setup({
        scripts: [{ reply: textReply('OK', { delayMs: 3000 }) }],
      });
      const results = await runTierTests(entries(s), {
        client: s.runtime.client,
        timeBudgetMs: 150,
      });
      expect(results).toHaveLength(3);
      expect(results.every((r) => r.report.timedOut === true)).toBe(true);
      expect(results[0]?.report.capabilities).toEqual({});
    });
  });

  it('reports every tier after a cancel, with nothing concluded', async () => {
    const s = await harness.setup({ scripts: healthy() });
    const controller = new AbortController();
    controller.abort();
    const results = await runTierTests(entries(s, { writer: { providerId: 'prov-2' } }), {
      client: s.runtime.client,
      signal: controller.signal,
    });
    expect(results.map((r) => r.tier)).toEqual(['triage', 'writer', 'planner']);
    for (const r of results) {
      expect(r.report.cancelled).toBe(true);
      expect(r.report.capabilities).toEqual({});
      expect(r.report.plain.skipped).toBe(true);
    }
    expect(s.server.requests).toHaveLength(0);
  });

  it('reports the groups not reached when the budget ends, as timed out', async () => {
    const s = await harness.setup({ scripts: [{ reply: textReply('OK', { delayMs: 3000 }) }] });
    const results = await runTierTests(entries(s, { writer: { providerId: 'prov-2' } }), {
      client: s.runtime.client,
      timeBudgetMs: 150,
    });
    expect(results.map((r) => r.tier)).toEqual(['triage', 'writer', 'planner']);
    for (const r of results) {
      expect(r.report.timedOut).toBe(true);
      expect(r.report.cancelled).toBeUndefined();
      expect(r.report.capabilities).toEqual({});
    }
    // Only the first group's first call went out.
    expect(s.server.requests).toHaveLength(1);
  });
});
