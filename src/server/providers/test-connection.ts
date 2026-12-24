/**
 * Test connection (design 9.7, REQ-PROV-09): a handful of small calls that tell an Admin whether a
 * provider and model work for Anson, and what they learned about it. It reports each check's
 * status, a short message (a provider error message, already redacted, never model text) and the
 * capabilities to store. It writes nothing: P3-11's admin API persists `capabilities` on the
 * provider and `tierUpdate` on the tier (and calls `clearEffortMemory` and `clearSchemaMemory`
 * on a provider or tier update).
 *
 * Checks, in order: plain call (also tells whether the model takes `reasoning_effort`), tool call
 * (three trials, each with the tool-result round trip), JSON schema (native, retested with
 * `forceNativeSchema`, else in the prompt), streaming (the detected format), and the optional
 * context probe (`probe.ts`) and routing check (warnings only). Nothing logs: the report holds
 * timings, pass flags and error messages.
 */
import { z } from 'zod';
import { isCancelled, type ModelError } from './errors.js';
import type { ModelClient } from './model-client.js';
import {
  boundedTimeoutMs,
  probeContext,
  type ContextProbeReport,
  type ProbeOptions,
} from './probe.js';
import { completeStructured } from './structured.js';
import type {
  CanonicalMessage,
  DetectedStreamFormat,
  EffortOutcome,
  JsonSchemaMode,
  ModelCallConfig,
  ModelRequest,
  ModelResponse,
  ModelTier,
  ReasoningEffort,
  ToolDefinition,
} from './types.js';

/** Design 9.7 item 2, word for word (a test compares it with the design). */
export const TOOL_CALLS_UNRELIABLE_WARNING =
  'This model does not make tool calls reliably; Anson may fail on multi-step tasks.';
/** Routing check failure (a warning only; the design gives no text). */
export const ROUTING_WARNING =
  'The model did not ask for the items tools when told to move an item; chat may miss tools it needs.';

export const TOOL_TRIALS = 3;
const TEST_SYSTEM = 'You are a connectivity test.';
const DEFAULT_MAX_OUTPUT_TOKENS = 1024;

export type JsonSchemaCheckMode = JsonSchemaMode | 'failed';
export type ReasoningEffortStatus = 'supported' | EffortOutcomeNotSent | 'unknown';
type EffortOutcomeNotSent = Exclude<EffortOutcome, 'sent'>;

interface CheckBase {
  ok: boolean;
  ms: number;
  /** Provider error message or a fixed sentence; never model text, never a secret. */
  error?: string;
  /** True when the check was not run (an earlier failure made it pointless, or a cancel). */
  skipped?: true;
}

export interface ConnectionReport {
  plain: CheckBase;
  /** `inconclusive`: the check was cut short (cancel, time, network, auth) before it could judge the
   * model: no warning, nothing stored. */
  toolCall: CheckBase & {
    passed: number;
    of: typeof TOOL_TRIALS;
    warn?: 'unreliable';
    inconclusive?: true;
  };
  /** `bySetting`: `omit_fields` or `extra_body` put the schema in the prompt, so `prompt_only` is
   * configuration and is not stored as learned. */
  jsonSchema: CheckBase & { mode: JsonSchemaCheckMode; bySetting?: true; inconclusive?: true };
  /** `detected` is absent when no format was detected (an error before the first byte) or the
   * provider's `stream_format` is `off` (`skipped`). */
  streaming: {
    ok: boolean;
    ms: number;
    detected?: DetectedStreamFormat;
    error?: string;
    skipped?: true;
  };
  /** What happened to `reasoning_effort` in the plain call (the tier's effort is retested). */
  reasoningEffort: { effort: ReasoningEffort; status: ReasoningEffortStatus };
  /** Only when `opts.probe` is given (`probe=1`). */
  contextProbe?: ContextProbeReport;
  /** Only when `opts.routing` is true. A failure is a warning only. */
  routing?: { ok: boolean; ms: number; warn?: string };
  warnings: string[];
  /** Stored on `model_providers.capabilities`; a field is absent when the test learned nothing. */
  capabilities: ProviderCapabilities;
  /** Stored on the tier named in `config.tier`; absent for a provider-only test. */
  tierUpdate: TierCapabilityUpdate;
  /** True when the caller's signal ended the test; the checks after it are `skipped`. A cancelled or
   * timed-out report is partial: persist nothing from it. */
  cancelled?: true;
  /** True when the time budget (`timeBudgetMs`) ended the test (and the caller did not cancel). */
  timedOut?: true;
}

/** Design 9.7 item 7: `model_providers.capabilities`. */
export interface ProviderCapabilities {
  /** 3 of 3 tool trials passed (false for 0 to 2). */
  toolCallsReliable?: boolean;
  jsonSchemaMode?: JsonSchemaCheckMode;
  /** The stream format the provider used. */
  streaming?: DetectedStreamFormat;
}

/**
 * What the test learned for one tier. A field that is absent means "leave the stored value".
 * `null` means "clear it".
 */
export interface TierCapabilityUpdate {
  tier?: ModelTier;
  /** `model_tiers.reasoning_effort_supported`: false when the provider rejected the field, true
   * when it took it (this also re-enables a tier that had been flagged false). */
  reasoningEffortSupported?: boolean;
  /** `model_tiers.json_schema_mode`: what the provider took in this test (native resets a tier that
   * had fallen back to `prompt_only`). Never set for `failed`. */
  jsonSchemaMode?: JsonSchemaMode;
  /** `model_tiers.detected_context`: see `ContextProbeReport.detectedContext`. */
  detectedContext?: number | null;
}

export type ConnectionClient = Pick<
  ModelClient,
  'complete' | 'stream' | 'clearEffortMemory' | 'clearSchemaMemory'
>;

export interface ConnectionTestOptions {
  client: ConnectionClient;
  /** The tier's effort (default `low`). It is retested whatever the stored flag says. */
  reasoningEffort?: ReasoningEffort;
  /** The tier's output limit (default 1024). */
  maxOutputTokens?: number;
  signal?: AbortSignal;
  /** Longest the whole test may take, probe included (default 5 minutes); ending it gives a
   * report marked `timedOut` with the checks after it skipped. */
  timeBudgetMs?: number;
  /** Run the context probe (`probe=1`) for this `context_window`. */
  probe?: Pick<ProbeOptions, 'contextWindow' | 'timeBudgetMs'> & { size?: number };
  /** Run the routing check. */
  routing?: boolean;
}

function elapsed(since: number): number {
  return Math.round(performance.now() - since);
}

function userMessage(content: string): CanonicalMessage {
  return { role: 'user', content };
}

/** Longest a whole test may take unless the caller says otherwise. */
export const DEFAULT_TEST_BUDGET_MS = 300_000;

/** A status that says "not now" (the provider is throttling or failing), not anything about the model. */
function isTransientStatus(status: number | undefined): boolean {
  return status !== undefined && (status === 408 || status === 429 || status >= 500);
}

/**
 * Auth, timeout, network or configuration failures (no HTTP status) and a throttling or failing
 * provider (408, 429, 5xx) say nothing about the model and will not get better with more calls, so
 * they end the test on the plain call and make a tool trial or the schema check inconclusive. A
 * reply that came back but was unusable (`provider_bad_output`, such as a reasoning model that used
 * its whole output limit) is a failure of that check only, and another 4xx (a 400 or 404 about
 * `tools`) is a real answer about the model.
 */
function endsTest(error: ModelError): boolean {
  if (error.code === 'provider_bad_output') return false;
  return (
    error.code === 'provider_auth' ||
    error.code === 'provider_timeout' ||
    error.status === undefined ||
    isTransientStatus(error.status)
  );
}

const RECORD_NUMBER: ToolDefinition = {
  name: 'record_number',
  description: 'Records a number.',
  parameters: {
    type: 'object',
    properties: { n: { type: 'integer' } },
    required: ['n'],
    additionalProperties: false,
  },
};

const SCHEMA_SPEC = {
  name: 'connection_test',
  schema: z.object({
    title: z.string(),
    count: z.number().int(),
    note: z.string().optional(),
  }),
};

/** The chat tool groups' verbatim lines (design 7.4), for the routing check. */
const ROUTING_SYSTEM = [
  'You are Anson, a scrum master assistant. You start with the read and metrics tools. Ask for more tools with request_tools({groups}) when you need them. Groups:',
  'read: look up items, sprints, members, proposals, the style guide, and similar stories',
  'metrics: burndown, burnup, velocity, cycle time, throughput, cumulative flow, capacity, forecasts, and sprint scope suggestions',
  'items: draft and create stories, tasks and bugs; update, assign, move, rank, archive, link, and comment on items',
  'sprints: create, update, start, and complete sprints; set capacity',
  'retro: open a retro, summarize it, and set its summary',
  'helpers: pin charts, create reports, write summaries, remember and forget team notes',
].join('\n');

const ROUTING_TOOLS: ToolDefinition[] = [
  {
    name: 'search_items',
    description: 'Searches items.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'compute_metric',
    description: 'Computes a metric.',
    parameters: {
      type: 'object',
      properties: { metric: { type: 'string' } },
      required: ['metric'],
      additionalProperties: false,
    },
  },
  {
    name: 'request_tools',
    description: 'Loads tool groups.',
    parameters: {
      type: 'object',
      properties: { groups: { type: 'array', items: { type: 'string' } } },
      required: ['groups'],
      additionalProperties: false,
    },
  },
];

/** The `items` group of design 7.4: a model that calls one of these directly is routed (auto-grant). */
const ITEMS_TOOLS: ReadonlySet<string> = new Set([
  'create_item',
  'update_item',
  'assign_item',
  'move_item',
  'rank_item',
  'set_item_sprint',
  'archive_item',
  'link_items',
  'unlink_items',
  'comment_on_item',
  'draft_story_text',
  'extract_tasks',
  'check_story_style',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function skippedCheck(reason: string): CheckBase {
  return { ok: false, ms: 0, skipped: true, error: reason };
}

interface TrialResult {
  passed: boolean;
  /** The reason a failed trial gives (fixed sentence or provider message). */
  reason?: string;
  /** The failure says nothing about the model (cancel, auth, network): the check has no verdict. */
  inconclusive?: boolean;
}

/** One trial: ask for the tool call, send the result back, expect text (covers reasoning pass-back). */
async function toolTrial(
  options: ConnectionTestOptions,
  config: ModelCallConfig,
  base: Pick<ModelRequest, 'reasoningEffort' | 'maxOutputTokens'>,
): Promise<TrialResult> {
  const first: ModelRequest = {
    ...base,
    system: TEST_SYSTEM,
    messages: [userMessage('Call record_number with n=42.')],
    tools: [RECORD_NUMBER],
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const called = await options.client.complete(config, first);
  if (!called.ok) return failedTrial(called.error);
  const reply = called.value;
  const call = reply.toolCalls.find((c) => c.name === RECORD_NUMBER.name);
  if (call === undefined) return { passed: false, reason: 'The model did not call the tool.' };
  if (!isRecord(call.arguments) || call.arguments.n !== 42) {
    return { passed: false, reason: 'The tool call did not have the arguments asked for (n=42).' };
  }
  const messages: CanonicalMessage[] = [
    ...first.messages,
    {
      role: 'assistant',
      text: reply.text,
      toolCalls: reply.toolCalls,
      reasoning: reply.reasoning,
    },
    ...reply.toolCalls.map((c): CanonicalMessage => ({
      role: 'tool',
      callId: c.id,
      content: c === call ? '{"recorded":42}' : '{"error":"not available"}',
    })),
  ];
  const answered = await options.client.complete(config, { ...first, messages });
  if (!answered.ok) return failedTrial(answered.error);
  if (answered.value.text.trim() === '') {
    return { passed: false, reason: 'The model sent no text after the tool result.' };
  }
  return { passed: true };
}

function failedTrial(error: ModelError): TrialResult {
  return {
    passed: false,
    reason: error.message,
    inconclusive: endsTest(error) || isCancelled(error),
  };
}

async function checkPlain(
  options: ConnectionTestOptions,
  config: ModelCallConfig,
  base: Pick<ModelRequest, 'reasoningEffort' | 'maxOutputTokens'>,
): Promise<{ check: CheckBase; response?: ModelResponse; error?: ModelError }> {
  const started = performance.now();
  const result = await options.client.complete(config, {
    ...base,
    system: TEST_SYSTEM,
    messages: [userMessage('Reply with the word OK.')],
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!result.ok) {
    return {
      check: { ok: false, ms: elapsed(started), error: result.error.message },
      error: result.error,
    };
  }
  if (result.value.text.trim() === '') {
    return {
      check: { ok: false, ms: elapsed(started), error: 'The model sent an empty reply.' },
      response: result.value,
    };
  }
  return { check: { ok: true, ms: elapsed(started) }, response: result.value };
}

async function checkToolCall(
  options: ConnectionTestOptions,
  config: ModelCallConfig,
  base: Pick<ModelRequest, 'reasoningEffort' | 'maxOutputTokens'>,
): Promise<{ check: ConnectionReport['toolCall']; conclusive: boolean }> {
  const started = performance.now();
  let passed = 0;
  let reason: string | undefined;
  let conclusive = true;
  for (let i = 0; i < TOOL_TRIALS; i++) {
    if (options.signal?.aborted === true) {
      conclusive = false;
      break;
    }
    const trial = await toolTrial(options, config, base);
    if (trial.passed) {
      passed++;
    } else {
      reason ??= trial.reason;
      if (trial.inconclusive === true) {
        conclusive = false;
        break;
      }
    }
  }
  const check: ConnectionReport['toolCall'] = {
    ok: conclusive && passed > 0,
    passed,
    of: TOOL_TRIALS,
    ms: elapsed(started),
  };
  if (!conclusive) {
    // Cut short: the passes so far say nothing about reliability, so no warning and no verdict.
    check.inconclusive = true;
    check.error = reason ?? 'The tool check was stopped before it finished.';
  } else {
    if (passed > 0 && passed < TOOL_TRIALS) check.warn = 'unreliable';
    if (passed === 0 && reason !== undefined) check.error = reason;
  }
  return { check, conclusive };
}

/** The JSON ran into the output limit: that says nothing about the provider's schema support. */
function cutAtLimit(started: number): {
  check: ConnectionReport['jsonSchema'];
  conclusive: boolean;
} {
  return {
    check: {
      ok: false,
      mode: 'failed',
      ms: elapsed(started),
      error:
        'The reply ran into the output limit before the JSON was complete; raise max output tokens.',
      inconclusive: true,
    },
    conclusive: false,
  };
}

async function checkJsonSchema(
  options: ConnectionTestOptions,
  config: ModelCallConfig,
  base: Pick<ModelRequest, 'reasoningEffort' | 'maxOutputTokens'>,
): Promise<{ check: ConnectionReport['jsonSchema']; conclusive: boolean }> {
  const started = performance.now();
  const request = {
    ...base,
    system: TEST_SYSTEM,
    messages: [
      userMessage('Return a JSON object with title "Connection test", count 3 and no note.'),
    ],
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  // Native mode is sent whatever is stored or remembered, so the test can show (and undo) a
  // fallback to prompt_only. A 4xx that names the schema still falls back inside the client.
  const native = await completeStructured(
    options.client,
    { ...config, forceNativeSchema: true },
    request,
    SCHEMA_SPEC,
  );
  if (native.ok) {
    const response = native.value.response;
    const mode: JsonSchemaMode = response.schemaMode ?? 'native';
    // A mode the settings decided (omit_fields, extra_body) is configuration, not a learned limit.
    if (response.schemaBySetting === true) {
      return {
        check: { ok: true, mode, ms: elapsed(started), bySetting: true },
        conclusive: false,
      };
    }
    return { check: { ok: true, mode, ms: elapsed(started) }, conclusive: true };
  }
  if (native.error.finish === 'length') return cutAtLimit(started);
  if (native.error.code !== 'provider_bad_output' || isCancelled(native.error)) {
    return {
      check: {
        ok: false,
        mode: 'failed',
        ms: elapsed(started),
        error: native.error.message,
        inconclusive: true,
      },
      conclusive: false,
    };
  }
  // The native reply was not valid JSON for the schema: ask again with the schema in the prompt.
  const prompted = await completeStructured(
    options.client,
    { ...config, forceNativeSchema: false, jsonSchemaMode: 'prompt_only' },
    request,
    SCHEMA_SPEC,
  );
  if (prompted.ok) {
    if (prompted.value.response.schemaBySetting === true) {
      return {
        check: { ok: true, mode: 'prompt_only', ms: elapsed(started), bySetting: true },
        conclusive: false,
      };
    }
    return { check: { ok: true, mode: 'prompt_only', ms: elapsed(started) }, conclusive: true };
  }
  if (prompted.error.finish === 'length') return cutAtLimit(started);
  const conclusive = prompted.error.code === 'provider_bad_output' && !isCancelled(prompted.error);
  return {
    check: {
      ok: false,
      mode: 'failed',
      ms: elapsed(started),
      error: prompted.error.message,
      ...(conclusive ? {} : { inconclusive: true as const }),
    },
    conclusive,
  };
}

async function checkStreaming(
  options: ConnectionTestOptions,
  config: ModelCallConfig,
  base: Pick<ModelRequest, 'reasoningEffort' | 'maxOutputTokens'>,
): Promise<ConnectionReport['streaming']> {
  if (config.provider.streamFormat === 'off') {
    return { ok: true, ms: 0, skipped: true };
  }
  const started = performance.now();
  const events = options.client.stream(config, {
    ...base,
    system: TEST_SYSTEM,
    messages: [userMessage('Reply with the word OK.')],
    stream: true,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  for await (const event of events) {
    if (event.type === 'done') {
      const empty = event.response.text.trim() === '';
      return {
        ok: !empty,
        ms: elapsed(started),
        detected: event.streamFormat,
        ...(empty ? { error: 'The model sent an empty reply.' } : {}),
      };
    }
    if (event.type === 'error') {
      return {
        ok: false,
        ms: elapsed(started),
        ...(event.streamFormat === undefined ? {} : { detected: event.streamFormat }),
        error: event.error.message,
      };
    }
  }
  return { ok: false, ms: elapsed(started), error: 'The stream ended without a reply.' };
}

async function checkRouting(
  options: ConnectionTestOptions,
  config: ModelCallConfig,
  base: Pick<ModelRequest, 'reasoningEffort' | 'maxOutputTokens'>,
): Promise<NonNullable<ConnectionReport['routing']>> {
  const started = performance.now();
  const result = await options.client.complete(config, {
    ...base,
    system: ROUTING_SYSTEM,
    messages: [userMessage('Move item X-1 to Review.')],
    tools: ROUTING_TOOLS,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  if (!result.ok) {
    return { ok: false, ms: elapsed(started), warn: result.error.message };
  }
  const routed = result.value.toolCalls.some(
    (call) =>
      ITEMS_TOOLS.has(call.name) ||
      (call.name === 'request_tools' &&
        isRecord(call.arguments) &&
        Array.isArray(call.arguments.groups) &&
        call.arguments.groups.includes('items')),
  );
  return routed
    ? { ok: true, ms: elapsed(started) }
    : { ok: false, ms: elapsed(started), warn: ROUTING_WARNING };
}

function effortStatus(response: ModelResponse | undefined): ReasoningEffortStatus {
  if (response?.effort === undefined) return 'unknown';
  return response.effort === 'sent' ? 'supported' : response.effort;
}

/** The memory scope of this provider and model (and tier, when the test is for one). */
function memoryScope(
  config: ModelCallConfig,
): Parameters<ConnectionClient['clearEffortMemory']>[0] {
  return {
    baseUrl: config.provider.baseUrl,
    ...(config.provider.path === '' ? {} : { path: config.provider.path }),
    model: config.model,
    ...(config.tier === undefined ? {} : { tier: config.tier }),
  };
}

/**
 * A reply that is not a model API's JSON at all (a login page, a proxy error page, a wrong base
 * URL) is `provider_bad_output` without `finish: 'length'`. Nothing can be concluded about the
 * model from it, so it ends the test; a reply that was cut at the output limit is the model's own
 * doing and the other checks still run.
 */
function notAModelApi(error: ModelError): boolean {
  return error.code === 'provider_bad_output' && error.finish !== 'length';
}

export const NOT_A_MODEL_API =
  'The server did not answer like a model API. Check the base URL and the request format.';

/** The plain call's message when the provider is throttling or failing (HTTP 408, 429, 5xx). */
export function providerBusyMessage(status: number): string {
  return `The provider is busy or failing (HTTP ${status}); try again later.`;
}

const NOT_RUN_AFTER_PLAIN = 'Not run: the plain call failed.';
const NOT_RUN_CANCELLED = 'Not run: the test was stopped (cancelled or out of time).';

/** The caller's signal and a time budget as one signal, and which of them ended it. */
function withBudget(
  signal: AbortSignal | undefined,
  budgetMs: number | undefined,
): { signal: AbortSignal; finish: (report: ConnectionReport) => ConnectionReport } {
  const budget = AbortSignal.timeout(boundedTimeoutMs(budgetMs, DEFAULT_TEST_BUDGET_MS));
  return {
    signal: signal === undefined ? budget : AbortSignal.any([signal, budget]),
    finish: (report) => {
      if (report.cancelled === true && signal?.aborted !== true && budget.aborted) {
        const timedOut: ConnectionReport = { ...report, timedOut: true };
        delete timedOut.cancelled;
        return timedOut;
      }
      return report;
    },
  };
}

/**
 * Runs Test connection for one provider and model (or one tier's mapping, when `config.tier` is
 * set). Never throws for a provider failure: every outcome is in the report. If the plain call
 * fails with an authentication, timeout or network error, with a busy or failing provider (408,
 * 429, 5xx), or the server does not answer like a model API (a reply that is not a model's JSON at
 * all, so `provider_bad_output` without `finish: 'length'`), the other checks are `skipped` and
 * nothing is concluded (they would fail the same way, slowly). Any other failure, including a reply
 * cut at the output limit, still lets them run. The whole test is bounded by `timeBudgetMs`.
 */
export async function runConnectionTest(
  config: ModelCallConfig,
  options: ConnectionTestOptions,
): Promise<ConnectionReport> {
  const budget = withBudget(options.signal, options.timeBudgetMs);
  return budget.finish(await runChecks(config, { ...options, signal: budget.signal }));
}

async function runChecks(
  config: ModelCallConfig,
  options: ConnectionTestOptions,
): Promise<ConnectionReport> {
  const effort = options.reasoningEffort ?? 'low';
  const base = {
    reasoningEffort: effort,
    maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
  };
  const report: ConnectionReport = {
    plain: skippedCheck(NOT_RUN_CANCELLED),
    toolCall: { ...skippedCheck(NOT_RUN_CANCELLED), passed: 0, of: TOOL_TRIALS },
    jsonSchema: { ...skippedCheck(NOT_RUN_CANCELLED), mode: 'failed' },
    streaming: { ok: false, ms: 0, skipped: true, error: NOT_RUN_CANCELLED },
    reasoningEffort: { effort, status: 'unknown' },
    warnings: [],
    capabilities: {},
    tierUpdate: config.tier === undefined ? {} : { tier: config.tier },
  };
  const cancelledNow = (): boolean => options.signal?.aborted === true;

  if (cancelledNow()) return { ...report, cancelled: true };
  // The effort field is retested: forget what this process learned and ignore the stored flag, so
  // a tier flagged unsupported can be shown to work again (or be flagged again by this very test).
  const scope = memoryScope(config);
  options.client.clearEffortMemory(scope);
  const testConfig: ModelCallConfig = { ...config, reasoningEffortSupported: null };
  const plain = await checkPlain(options, testConfig, base);
  report.plain = plain.check;
  report.reasoningEffort.status = effortStatus(plain.response);
  if (report.reasoningEffort.status === 'supported')
    report.tierUpdate.reasoningEffortSupported = true;
  if (report.reasoningEffort.status === 'unsupported') {
    report.tierUpdate.reasoningEffortSupported = false;
  }
  if (cancelledNow() || (plain.error !== undefined && isCancelled(plain.error))) {
    return { ...report, ...notRun(NOT_RUN_CANCELLED), cancelled: true };
  }
  if (plain.error !== undefined && (endsTest(plain.error) || notAModelApi(plain.error))) {
    if (notAModelApi(plain.error)) report.plain.error = NOT_A_MODEL_API;
    else if (isTransientStatus(plain.error.status)) {
      report.plain.error = providerBusyMessage(plain.error.status ?? 0);
    }
    return { ...report, ...notRun(NOT_RUN_AFTER_PLAIN) };
  }

  const tool = await checkToolCall(options, testConfig, base);
  report.toolCall = tool.check;
  if (tool.conclusive) report.capabilities.toolCallsReliable = tool.check.passed === TOOL_TRIALS;
  if (tool.check.warn === 'unreliable') report.warnings.push(TOOL_CALLS_UNRELIABLE_WARNING);
  if (cancelledNow())
    return { ...report, ...notRun(NOT_RUN_CANCELLED, 'jsonSchema'), cancelled: true };

  const schema = await checkJsonSchema(options, testConfig, base);
  report.jsonSchema = schema.check;
  if (schema.conclusive) {
    report.capabilities.jsonSchemaMode = schema.check.mode;
    if (schema.check.mode !== 'failed') report.tierUpdate.jsonSchemaMode = schema.check.mode;
  }
  // Native worked: what this process remembered about an earlier fallback is stale (a fallback in
  // this test has just been remembered again, and stays).
  if (schema.check.mode === 'native') options.client.clearSchemaMemory(scope);
  if (cancelledNow())
    return { ...report, ...notRun(NOT_RUN_CANCELLED, 'streaming'), cancelled: true };

  report.streaming = await checkStreaming(options, testConfig, base);
  if (report.streaming.detected !== undefined) {
    report.capabilities.streaming = report.streaming.detected;
  }
  if (cancelledNow()) return { ...report, cancelled: true };

  if (options.probe !== undefined) {
    const probe = await probeContext(
      {
        client: options.client,
        config: testConfig,
        contextWindow: options.probe.contextWindow,
        reasoningEffort: 'none',
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.probe.timeBudgetMs === undefined
          ? {}
          : { timeBudgetMs: options.probe.timeBudgetMs }),
      },
      options.probe.size,
    );
    report.contextProbe = probe;
    if (probe.warn !== undefined) report.warnings.push(probe.warn);
    Object.assign(report.tierUpdate, tierUpdateFromProbe(probe));
    if (probe.cancelled === true) return { ...report, cancelled: true };
  }

  if (options.routing === true) {
    report.routing = await checkRouting(options, testConfig, base);
    if (report.routing.warn !== undefined) report.warnings.push(report.routing.warn);
  }
  if (cancelledNow()) report.cancelled = true;
  return report;
}

/**
 * What a context probe says about a tier, as `tierUpdate` fields: `detectedContext` is a number to
 * store, `null` to clear, and absent (an empty object) to leave as it is. For P3-11's probe-only
 * action ("Probe context size"), which has no connection report to read it from.
 */
export function tierUpdateFromProbe(
  report: ContextProbeReport,
): Pick<TierCapabilityUpdate, 'detectedContext'> {
  return report.detectedContext === undefined ? {} : { detectedContext: report.detectedContext };
}

/** Marks the checks after the plain call (or from `from` on) as not run. */
function notRun(
  reason: string,
  from: 'toolCall' | 'jsonSchema' | 'streaming' = 'toolCall',
): Partial<ConnectionReport> {
  const out: Partial<ConnectionReport> = {};
  if (from === 'toolCall') out.toolCall = { ...skippedCheck(reason), passed: 0, of: TOOL_TRIALS };
  if (from === 'toolCall' || from === 'jsonSchema') {
    out.jsonSchema = { ...skippedCheck(reason), mode: 'failed' };
  }
  out.streaming = { ok: false, ms: 0, skipped: true, error: reason };
  return out;
}

/** One tier of a mapping to test. */
export interface TierTestEntry {
  tier: ModelTier;
  /** Identifies the provider row; two tiers on the same provider and model share a test. */
  providerId: string;
  config: ModelCallConfig;
  reasoningEffort: ReasoningEffort;
  maxOutputTokens: number;
  contextWindow: number;
}

export interface TierTestResult {
  tier: ModelTier;
  report: ConnectionReport;
  /** The tiers of this tier's group (same provider and model, tested once; this one included),
   * when there are two or more. Absent when the tier was tested alone. */
  sharedWith?: ModelTier[];
}

export interface TierTestOptions extends Omit<
  ConnectionTestOptions,
  'reasoningEffort' | 'maxOutputTokens' | 'probe'
> {
  /** Run the context probe, with each tier's `context_window`. */
  probe?: boolean | { timeBudgetMs?: number };
}

/**
 * Tests a tier mapping. Tiers are grouped by provider id and model, and each group is tested once
 * (with its first tier's settings); every tier of the group gets its own copy of that report with
 * its own `tierUpdate`. Only what belongs to the model is carried to the other tiers of a group:
 * the schema mode, tool reliability and the stream format, the context probe and `detectedContext`
 * for a tier with the same `context_window` as the tested one (the others get no probe result), and
 * a parameter-level "effort supported" (the provider took the field). An "unsupported" or
 * "value rejected" result may be about the effort value that was sent, so it applies to the tested
 * tier and to tiers with the same effort; the other tiers keep their stored flag (their
 * `reasoningEffort` is `unknown`). Results come in the order of `entries`. The whole mapping is
 * bounded by `timeBudgetMs`; groups not reached after a cancel or the budget get a skipped report
 * marked `cancelled` or `timedOut`, with no conclusions.
 */
export async function runTierTests(
  entries: readonly TierTestEntry[],
  options: TierTestOptions,
): Promise<TierTestResult[]> {
  const budget = withBudget(options.signal, options.timeBudgetMs);
  const run = async (entry: TierTestEntry): Promise<ConnectionReport> =>
    budget.finish(
      await runChecks(
        { ...entry.config, tier: entry.tier },
        {
          client: options.client,
          reasoningEffort: entry.reasoningEffort,
          maxOutputTokens: entry.maxOutputTokens,
          signal: budget.signal,
          ...(options.routing === undefined ? {} : { routing: options.routing }),
          ...(options.probe === undefined || options.probe === false
            ? {}
            : {
                probe: {
                  contextWindow: entry.contextWindow,
                  ...(typeof options.probe === 'object' && options.probe.timeBudgetMs !== undefined
                    ? { timeBudgetMs: options.probe.timeBudgetMs }
                    : {}),
                },
              }),
        },
      ),
    );
  const groups = new Map<string, TierTestEntry[]>();
  for (const entry of entries) {
    const key = `${entry.providerId}\u0000${entry.config.model}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [entry]);
    else group.push(entry);
  }
  const byTier = new Map<ModelTier, TierTestResult>();
  for (const group of groups.values()) {
    const [head] = group;
    if (head === undefined) continue;
    const report = await run(head);
    const tiers = group.map((e) => e.tier);
    for (const entry of group) {
      byTier.set(entry.tier, {
        tier: entry.tier,
        report: tierCopy(report, head, entry),
        ...(group.length > 1 ? { sharedWith: [...tiers] } : {}),
      });
    }
  }
  return entries.flatMap((e) => {
    const result = byTier.get(e.tier);
    return result === undefined ? [] : [result];
  });
}

/** The tested tier's report as it applies to `entry` (see `runTierTests`), as an independent copy. */
function tierCopy(
  report: ConnectionReport,
  head: TierTestEntry,
  entry: TierTestEntry,
): ConnectionReport {
  const copy = structuredClone(report);
  if (entry === head) return copy;
  copy.tierUpdate.tier = entry.tier;
  if (entry.contextWindow !== head.contextWindow) {
    delete copy.tierUpdate.detectedContext;
    const probeWarning = copy.contextProbe?.warn;
    delete copy.contextProbe;
    if (probeWarning !== undefined) copy.warnings = copy.warnings.filter((w) => w !== probeWarning);
  }
  const status = report.reasoningEffort.status;
  // Provider-level outcomes hold for any effort; the others may be about the value that was sent.
  const carries =
    entry.reasoningEffort === head.reasoningEffort ||
    status === 'supported' ||
    status === 'by_setting';
  if (!carries) delete copy.tierUpdate.reasoningEffortSupported;
  copy.reasoningEffort = { effort: entry.reasoningEffort, status: carries ? status : 'unknown' };
  return copy;
}
