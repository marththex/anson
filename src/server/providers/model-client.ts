/**
 * `ModelClient` (design 9.1, 9.2): `complete(config, req)` and `stream(config, req)` for any
 * provider row, built on the HTTP layer (`client.ts`: retries, timeouts, redaction) and one
 * `FormatAdapter` per request format. It decrypts the credentials at call time, shapes the request
 * (`request.ts`), applies two body-field fallbacks (D4-L2: a 4xx that names the effort field is
 * retried once without it, and the tier is recorded as not supporting it; REQ-PROV-13: a 4xx that
 * names the response schema is retried once with the schema in the prompt, and the tier is
 * recorded as `prompt_only`), retries a reply that used its whole output limit before writing a
 * word (REQ-PROV-11#3), and owns the process's one
 * `ProviderTransport`: `createModelRuntime` makes it at startup, `close()` ends it at shutdown.
 *
 * Nothing here logs. A cancel (the caller's signal or a shutdown) comes back as a `ModelError` with
 * `cancelled: true`; map errors with `failureKind` so it is never reported as a provider failure.
 */
import { err, ok, type Result } from '../../shared/index.js';
import { chatCompletionsAdapter } from './chat-completions.js';
import {
  MAX_TIMEOUT_MS,
  createProviderHttpClient,
  registerRequestSecrets,
  type ProviderHttpClient,
  type ProviderHttpDeps,
  type ProviderRequest,
  type ProviderStream,
  type RetryPolicy,
} from './client.js';
import { modelError, type ModelError } from './errors.js';
import { createProviderTransport, type NetworkConfig, type ProviderTransport } from './http.js';
import {
  applyBodyOverrides,
  buildHeaders,
  buildUrl,
  credentialSecrets,
  decryptCredentials,
  tokenLimitFieldFor,
} from './request.js';
import { responsesAdapter } from './responses.js';
import {
  SCHEMA_CONTENT_CUES,
  SCHEMA_PARAMETER_CUES,
  assertSchemaName,
  schemaPromptBlock,
} from './schema.js';
import type {
  Credentials,
  FormatAdapter,
  ModelCallConfig,
  ModelRequest,
  ModelResponse,
  ModelResult,
  ModelStreamEvent,
  ModelTier,
  ModelUsage,
  JsonSchemaMode,
  EffortOutcome,
} from './types.js';

export interface ModelClient {
  /**
   * Never rejects for a provider failure (those are `Result` errors). It does throw, before any
   * request, for a bug of the caller: a `responseSchema.name` that providers refuse (see
   * `assertSchemaName`).
   */
  complete(config: ModelCallConfig, request: ModelRequest): Promise<ModelResult>;
  /**
   * Events end with one `done` or one `error`. A provider whose `stream_format` is `off`, or whose
   * format has no stream reader, is answered with a whole reply sent as events (`streamFormat: 'none'`).
   * Like `complete`, it throws for an invalid `responseSchema.name` (a caller bug) before any request.
   */
  stream(config: ModelCallConfig, request: ModelRequest): AsyncIterable<ModelStreamEvent>;
  /**
   * Stops taking calls, aborts those in flight (they end as cancelled) and waits for them to
   * finish. Safe to call twice. Does not close the transport (`ModelRuntime.close` does).
   */
  shutdown(): Promise<void>;
  /**
   * Forgets what this process learned about rejected effort fields (see D4-L2): everything, or the
   * entries of one provider URL (and optionally path, model, tier). The memory otherwise wins over
   * a stored `reasoningEffortSupported: true` until restart, so the provider and tier admin
   * services (P3-11) call this on every provider or tier update and on every re-enable.
   */
  clearEffortMemory(scope?: EffortMemoryScope): void;
  /**
   * The same for what was learned about rejected response schemas (`prompt_only`): P3-11 calls it
   * when a provider or tier is updated or re-enabled, and when `json_schema_mode` is retested.
   */
  clearSchemaMemory(scope?: EffortMemoryScope): void;
}

/** Which remembered effort outcomes `clearEffortMemory` drops; omitted fields match everything. */
export interface EffortMemoryScope {
  baseUrl: string;
  path?: string;
  model?: string;
  tier?: ModelTier;
}

/** A remembered outcome's address, normalised: see `normalizeBaseUrl` and `normalizePath`. */
interface EffortScope {
  baseUrl: string;
  path: string;
  /** The format's default path, to resolve an empty path in a scope the same way as the row's. */
  defaultPath: string;
  model: string;
  tier: string;
}

/** Scheme and host in lower case, default port dropped, no trailing slash: the URL actually called. */
function normalizeBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return baseUrl.trim().replace(/\/+$/, '').toLowerCase();
  }
}

/** An empty path is the format's default, and a path always starts with a slash (as `buildUrl` has it). */
function normalizePath(path: string, defaultPath: string): string {
  const chosen = path === '' ? defaultPath : path;
  return chosen.startsWith('/') ? chosen : `/${chosen}`;
}

/**
 * What the rejected call used. A handler that records the fallback on the tier row checks it
 * against the current mapping, so a call that began before an Admin changed the tier's model or the
 * provider's address flags nothing on the new setup.
 */
export interface UnsupportedCall {
  model: string;
  baseUrl: string;
  path: string;
}

/**
 * The port for D4-L2: called once, before the retry, with the tier whose provider rejected
 * `reasoning_effort`. P3-11's tier service implements it with `UPDATE model_tiers SET
 * reasoning_effort_supported = false`. A throw or rejection is ignored (the retry matters more).
 */
export type ReasoningEffortUnsupportedHandler = (
  tier: ModelTier,
  call: UnsupportedCall,
) => void | Promise<void>;

/**
 * The port for the schema fallback: called once, before the retry, with the tier whose provider
 * rejected the native response schema. P3-11's tier service implements it with `UPDATE model_tiers
 * SET json_schema_mode = 'prompt_only'`. A throw or rejection is ignored (the retry matters more).
 */
export type JsonSchemaUnsupportedHandler = (
  tier: ModelTier,
  call: UnsupportedCall,
) => void | Promise<void>;

export interface ModelClientDeps {
  transport: ProviderTransport;
  /** The 32-byte key of `secrets.json`; read at each call, never kept. */
  keys: { readonly encryptionKey: Uint8Array };
  onReasoningEffortUnsupported?: ReasoningEffortUnsupportedHandler;
  onJsonSchemaUnsupported?: JsonSchemaUnsupportedHandler;
  /** Replaces the HTTP layer (tests). */
  http?: ProviderHttpClient;
  /** Sleep, jitter, clock and observer of the HTTP layer (tests, logging of attempt metadata). */
  httpDeps?: Omit<ProviderHttpDeps, 'transport'>;
  /** Longest `shutdown()` waits for calls to end after aborting them. Default 5000. */
  shutdownTimeoutMs?: number;
  /** Default: Chat Completions and Responses. */
  adapters?: readonly FormatAdapter[];
  /** Longest wait for a Chat stream's usage chunk after its finish chunk (default 2000; tests lower it). */
  streamTailGraceMs?: number;
  /** Longest drain of a stream body after its reply ended early (default 250; tests lower it). */
  streamDrainMs?: number;
}

const SHUTDOWN_DRAIN_MS = 5000;
const CLOSED_MESSAGE = 'The model client is closed (the server is shutting down)';

/** A 4xx other than these says "your request is wrong"; these are auth, timeout and throttling. */
const NOT_A_FIELD_REJECTION: ReadonlySet<number> = new Set([401, 403, 408, 429]);

/**
 * Wording that says the parameter itself is unknown, whatever else the message holds (pydantic's
 * "Extra inputs are not permitted [type=extra_forbidden, input_value='low']" has a value in it).
 */
const STRONG_PARAMETER_CUES: readonly string[] = [
  'extra_forbidden',
  'extra inputs',
  'unrecognized',
  'unknown parameter',
  'unknown_parameter',
  'unexpected keyword',
  'unsupported_parameter',
];
/** Weaker wording: only counts when nothing says the message is about the value we sent. */
const WEAK_PARAMETER_CUES: readonly string[] = [
  'unsupported parameter',
  'unknown field',
  'unexpected',
  'not a valid parameter',
  'not permitted',
  'additional properties',
  'not supported',
];
/** Present in a message about a value ("Invalid value", "Unsupported value"). */
const VALUE_CUE = 'value';

/** The sent effort as a quoted or bare token, as the error text may show it. */
function effortValueTokens(effort: string): string[] {
  return [`'${effort}'`, `"${effort}"`, `\`${effort}\``, ` ${effort} `];
}

type EffortRejection = 'none' | 'value' | 'parameter';

/**
 * Did this error reject the effort field (D4-L2)? Only a 4xx other than 401, 403, 408 and 429
 * whose error fields (including a gateway's `metadata.raw`) name the field. Then, in order:
 * (1) a strong cue means `parameter` (the field itself is unknown), even with a value in the
 * text; (2) the effort we sent as a token, or the word "value", means `value` (the provider
 * disliked what we sent: retry without the field once, but do not record the tier); (3) a weak
 * cue means `parameter`; (4) otherwise `value`, the cautious reading.
 */
function effortRejection(
  error: ModelError,
  adapter: FormatAdapter,
  effort: string,
): EffortRejection {
  if (error.cancelled === true) return 'none';
  const status = error.status;
  if (status === undefined || status < 400 || status > 499 || NOT_A_FIELD_REJECTION.has(status)) {
    return 'none';
  }
  const found = error.mentions ?? [];
  if (!adapter.effort.mentions.some((word) => found.includes(word.toLowerCase()))) return 'none';
  if (STRONG_PARAMETER_CUES.some((cue) => found.includes(cue))) return 'parameter';
  if (found.includes(VALUE_CUE) || effortValueTokens(effort).some((t) => found.includes(t))) {
    return 'value';
  }
  return WEAK_PARAMETER_CUES.some((cue) => found.includes(cue)) ? 'parameter' : 'value';
}

/**
 * Did this error reject the native response schema (REQ-PROV-13#2)? A 4xx other than 401, 403,
 * 408 and 429 whose error fields name the schema field (`response_format`, `json_schema`,
 * `text.format`, ... see `SCHEMA_MENTIONS`). Then, in order: (1) wording that says the field is
 * unknown or unsupported (`SCHEMA_PARAMETER_CUES`) means `parameter`: retry in prompt mode and
 * record the tier; (2) wording that says this schema was refused (`SCHEMA_CONTENT_CUES`: "Invalid
 * schema for response_format", its name, a keyword) means `value`: retry in prompt mode, but do
 * not record the tier or remember anything, because another schema may work; (3) otherwise
 * `parameter`, since a provider that names the field and gives no reason does not take it.
 */
function schemaRejection(error: ModelError, adapter: FormatAdapter): EffortRejection {
  if (error.cancelled === true) return 'none';
  const status = error.status;
  if (status === undefined || status < 400 || status > 499 || NOT_A_FIELD_REJECTION.has(status)) {
    return 'none';
  }
  const found = error.mentions ?? [];
  if (!adapter.schema.mentions.some((word) => found.includes(word.toLowerCase()))) return 'none';
  if (SCHEMA_PARAMETER_CUES.some((cue) => found.includes(cue))) return 'parameter';
  if (SCHEMA_CONTENT_CUES.some((cue) => found.includes(cue))) return 'value';
  return 'parameter';
}

/** The request as the prompt-only mode sends it: no `responseSchema`, the schema after the system prompt. */
function promptOnlyRequest(request: ModelRequest): ModelRequest {
  const { responseSchema, ...rest } = request;
  if (responseSchema === undefined) return request;
  return {
    ...rest,
    system: `${request.system}\n\n${schemaPromptBlock(responseSchema.name, responseSchema.schema)}`,
  };
}

/** A reply that spent its whole output limit before writing anything (REQ-PROV-11#3). */
function isEmptyLength(response: ModelResponse): boolean {
  return (
    response.finish === 'length' && response.text.trim() === '' && response.toolCalls.length === 0
  );
}

const LENGTH_MESSAGE =
  'The model used its whole output limit without writing a reply (finish: length), even with the limit doubled.';

/** The error of a length retry that ended without a reply, with everything it spent. */
function lengthError(discarded: ModelUsage[]): ModelError {
  return modelError('provider_bad_output', LENGTH_MESSAGE, {
    discardedUsage: discarded,
    finish: 'length',
  });
}

function cancelledError(): ModelError {
  return modelError('provider_error', 'The request was cancelled', { cancelled: true });
}

/** The error with the usage of the replies thrown away before it. */
function withDiscarded(error: ModelError, discarded: ModelUsage[]): ModelError {
  const all = [...discarded, ...(error.discardedUsage ?? [])];
  return all.length === 0 ? error : { ...error, discardedUsage: all };
}

/**
 * The retry with the doubled limit got a 4xx (the limit is above the model's cap or the context
 * window): the call's outcome is the cut reply, not that 4xx.
 */
function isLimitRejection(error: ModelError): boolean {
  const status = error.status;
  return (
    error.cancelled !== true &&
    status !== undefined &&
    status >= 400 &&
    status <= 499 &&
    !NOT_A_FIELD_REJECTION.has(status)
  );
}

function doubled(request: ModelRequest): ModelRequest {
  return { ...request, maxOutputTokens: request.maxOutputTokens * 2 };
}

interface Prepared {
  adapter: FormatAdapter;
  credentials: Credentials;
}

interface BuiltRequest {
  request: ProviderRequest;
  effortSent: boolean;
  schemaSent: boolean;
  /** How the schema travels in this request; undefined when the call has no schema. */
  schemaMode: JsonSchemaMode | undefined;
}

/** What `exec` is told about the request it sends. */
interface SendInfo {
  schemaMode: JsonSchemaMode | undefined;
  effort: EffortOutcome;
  /** The schema went into the prompt because of `omit_fields` or `extra_body`. */
  schemaBySetting: boolean;
}

/** `response` with how its schema travelled (when it had one) and what became of the effort field. */
function stamped(response: ModelResponse, info: SendInfo): ModelResponse {
  const withEffort: ModelResponse = { ...response, effort: info.effort };
  if (info.schemaMode === undefined) return withEffort;
  const withMode: ModelResponse = { ...withEffort, schemaMode: info.schemaMode };
  return info.schemaBySetting ? { ...withMode, schemaBySetting: true } : withMode;
}

export function createModelClient(deps: ModelClientDeps): ModelClient {
  const http =
    deps.http ?? createProviderHttpClient({ ...deps.httpDeps, transport: deps.transport });
  const adapters = new Map<string, FormatAdapter>(
    (deps.adapters ?? [chatCompletionsAdapter, responsesAdapter]).map((a) => [a.format, a]),
  );
  const shutdownController = new AbortController();
  // Process-lifetime memory of D4-L2 outcomes, so parallel and later calls do not repeat the 400
  // or the bookkeeping before `model_tiers` is reloaded: the field is unsupported for this
  // (provider, model, tier), or only this effort value was rejected.
  const effortUnsupported = new Map<string, EffortScope>();
  const effortValueRejected = new Map<string, EffortScope>();
  // The same for the schema field: this (provider, model, tier) takes the schema in the prompt only.
  const schemaPromptOnly = new Map<string, EffortScope>();
  const scopeOf = (config: ModelCallConfig, defaultPath: string): EffortScope => ({
    baseUrl: normalizeBaseUrl(config.provider.baseUrl),
    path: normalizePath(config.provider.path, defaultPath),
    defaultPath,
    model: config.model,
    tier: config.tier ?? '',
  });
  const memoKey = (scope: EffortScope): string =>
    `${scope.baseUrl}${scope.path}|${scope.model}|${scope.tier}`;
  function clearMemos(memos: Map<string, EffortScope>[], scope?: EffortMemoryScope): void {
    for (const memo of memos) {
      for (const [key, entry] of memo) {
        if (
          scope === undefined ||
          (entry.baseUrl === normalizeBaseUrl(scope.baseUrl) &&
            (scope.path === undefined ||
              entry.path === normalizePath(scope.path, entry.defaultPath)) &&
            (scope.model === undefined || entry.model === scope.model) &&
            (scope.tier === undefined || entry.tier === scope.tier))
        ) {
          memo.delete(key);
        }
      }
    }
  }
  const clearEffortMemory = (scope?: EffortMemoryScope): void =>
    clearMemos([effortUnsupported, effortValueRejected], scope);
  const clearSchemaMemory = (scope?: EffortMemoryScope): void =>
    clearMemos([schemaPromptOnly], scope);
  let closed = false;
  let inFlight = 0;
  let idle: (() => void)[] = [];

  function begin(): () => void {
    inFlight++;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      inFlight--;
      if (inFlight === 0) {
        const waiting = idle;
        idle = [];
        for (const resolve of waiting) resolve();
      }
    };
  }

  function signalFor(request: ModelRequest): AbortSignal {
    return request.signal === undefined
      ? shutdownController.signal
      : AbortSignal.any([request.signal, shutdownController.signal]);
  }

  function prepare(config: ModelCallConfig): Result<Prepared, ModelError> {
    const adapter = adapters.get(config.provider.apiFormat);
    if (adapter === undefined) {
      return err(
        modelError(
          'provider_error',
          `The "${config.provider.apiFormat}" request format is not available.`,
        ),
      );
    }
    const timeout = config.provider.timeoutMs;
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
      return err(
        modelError(
          'provider_error',
          'The provider timeout setting is not valid (use 1 to 3,600,000 milliseconds).',
        ),
      );
    }
    const credentials = decryptCredentials(config.provider, deps.keys.encryptionKey);
    if (!credentials.ok) return credentials;
    return ok({ adapter, credentials: credentials.value });
  }

  /** Builds the HTTP request: URL, headers, then the body in the three steps of design 9.3. */
  function buildRequest(
    prepared: Prepared,
    config: ModelCallConfig,
    request: ModelRequest,
    wantStream: boolean,
    sendReasoningEffort: boolean,
    sendSchema: boolean,
  ): Result<BuiltRequest, ModelError> {
    const { adapter, credentials } = prepared;
    const provider = config.provider;
    const built = adapter.buildBody(sendSchema ? request : promptOnlyRequest(request), {
      model: config.model,
      stream: wantStream,
      sendReasoningEffort,
      tokenLimitField: tokenLimitFieldFor(provider.omitFields, provider.extraBody),
      reasoningPassbackField: provider.reasoningPassbackField,
      omitFields: provider.omitFields,
      extraBody: provider.extraBody,
    });
    if (!built.ok) return built;
    const body = applyBodyOverrides(built.value, provider.extraBody, provider.omitFields);
    // The field counts as ours only if the built body had it and no setting replaced or removed it.
    const key = adapter.effort.bodyKey;
    const effortSent =
      sendReasoningEffort &&
      key in built.value &&
      !(provider.omitFields.includes(key) || key in provider.extraBody);
    const schemaKey = adapter.schema.bodyKey;
    const schemaSent =
      sendSchema &&
      request.responseSchema !== undefined &&
      schemaKey in built.value &&
      !(provider.omitFields.includes(schemaKey) || schemaKey in provider.extraBody);
    const httpRequest: ProviderRequest = {
      url: buildUrl(provider.baseUrl, provider.path, adapter.defaultPath),
      method: 'POST',
      headers: buildHeaders({
        accept: wantStream ? 'stream' : 'json',
        authHeader: provider.authHeader,
        authScheme: provider.authScheme,
        secret: credentials.secret,
        extraHeaders: credentials.extraHeaders,
      }),
      body: JSON.stringify(body),
      secrets: credentialSecrets(credentials),
      signal: signalFor(request),
    };
    const mentions: string[] = [];
    if (effortSent) {
      mentions.push(
        ...adapter.effort.mentions,
        ...STRONG_PARAMETER_CUES,
        ...WEAK_PARAMETER_CUES,
        VALUE_CUE,
        ...effortValueTokens(request.reasoningEffort),
      );
    }
    if (schemaSent) {
      mentions.push(...adapter.schema.mentions, ...SCHEMA_PARAMETER_CUES, ...SCHEMA_CONTENT_CUES);
    }
    if (mentions.length > 0) httpRequest.bodyMentions = mentions;
    const schemaMode: JsonSchemaMode | undefined =
      request.responseSchema === undefined ? undefined : sendSchema ? 'native' : 'prompt_only';
    return ok({ request: httpRequest, effortSent, schemaSent, schemaMode });
  }

  async function recordUnsupported(
    handler: ((tier: ModelTier, call: UnsupportedCall) => void | Promise<void>) | undefined,
    config: ModelCallConfig,
  ): Promise<void> {
    const tier = config.tier;
    if (tier === undefined || handler === undefined) return;
    try {
      await handler(tier, {
        model: config.model,
        baseUrl: config.provider.baseUrl,
        path: config.provider.path,
      });
    } catch {
      // The retry matters more than the bookkeeping. The in-process memory is already set, so a failed
      // handler is not called again until restart (one extra 400 then); the DB flag stays unset.
    }
  }

  /**
   * Runs `exec`, and again without a body field the provider rejected with a 4xx that names it:
   * the effort field (D4-L2, REQ-PROV-04#3) and the native response schema (REQ-PROV-13#2, the
   * schema then goes into the prompt). Each field is dropped at most once, so a call makes at most
   * three requests (one, then one without whichever field the first 400 named, then one without
   * the other if the second 400 names it). The fields and their wording come from the adapter, so
   * every format gets both fallbacks.
   */
  async function withFallbacks<T>(
    config: ModelCallConfig,
    request: ModelRequest,
    wantStream: boolean,
    exec: (
      http: ProviderRequest,
      policy: RetryPolicy,
      adapter: FormatAdapter,
      info: SendInfo,
    ) => Promise<Result<T, ModelError>>,
  ): Promise<Result<T, ModelError>> {
    if (closed) return err(modelError('provider_error', CLOSED_MESSAGE));
    if (request.responseSchema !== undefined) assertSchemaName(request.responseSchema.name);
    const prepared = prepare(config);
    if (!prepared.ok) return prepared;
    const policy: RetryPolicy = {
      maxRetries: config.provider.maxRetries,
      timeoutMs: config.provider.timeoutMs,
    };
    const scope = scopeOf(config, prepared.value.adapter.defaultPath);
    const key = memoKey(scope);
    const valueKey = `${key}|${request.reasoningEffort}`;
    let sendReasoningEffort =
      config.reasoningEffortSupported !== false &&
      !effortUnsupported.has(key) &&
      !effortValueRejected.has(valueKey);
    // Why the field is not sent, once it is not (reported on the reply, design 9.7).
    let effortLeftOut: 'unsupported' | 'value_rejected' =
      config.reasoningEffortSupported === false || effortUnsupported.has(key)
        ? 'unsupported'
        : 'value_rejected';
    // Settings that decide the schema field (`omit_fields`, an `extra_body` that replaces it) leave
    // no native field to send, so the schema goes into the prompt from the start. That is
    // configuration, not something learned: nothing is remembered or recorded.
    const schemaKey = prepared.value.adapter.schema.bodyKey;
    const settingsDecide =
      config.provider.omitFields.includes(schemaKey) || schemaKey in config.provider.extraBody;
    let sendSchema =
      !settingsDecide &&
      (config.forceNativeSchema === true ||
        (config.jsonSchemaMode !== 'prompt_only' && !schemaPromptOnly.has(key)));
    for (;;) {
      const built = buildRequest(
        prepared.value,
        config,
        request,
        wantStream,
        sendReasoningEffort,
        sendSchema,
      );
      if (!built.ok) return built;
      const result = await exec(built.value.request, policy, prepared.value.adapter, {
        schemaMode: built.value.schemaMode,
        schemaBySetting: settingsDecide,
        effort: built.value.effortSent
          ? 'sent'
          : sendReasoningEffort
            ? 'by_setting'
            : effortLeftOut,
      });
      if (result.ok) return result;
      const rejection = built.value.effortSent
        ? effortRejection(result.error, prepared.value.adapter, request.reasoningEffort)
        : 'none';
      const schemaOutcome = built.value.schemaSent
        ? schemaRejection(result.error, prepared.value.adapter)
        : 'none';
      if (rejection === 'none' && schemaOutcome === 'none') return result;
      if (rejection !== 'none') {
        sendReasoningEffort = false;
        effortLeftOut = rejection === 'value' ? 'value_rejected' : 'unsupported';
        if (rejection === 'value') {
          effortValueRejected.set(valueKey, scope);
        } else if (!effortUnsupported.has(key)) {
          // Added before the await: parallel calls that fail the same way record the tier once.
          effortUnsupported.set(key, scope);
          await recordUnsupported(deps.onReasoningEffortUnsupported, config);
        }
      }
      if (schemaOutcome !== 'none') {
        sendSchema = false;
        // A refused schema ('value') is retried in the prompt and forgotten: another may work.
        if (schemaOutcome === 'parameter' && !schemaPromptOnly.has(key)) {
          schemaPromptOnly.set(key, scope);
          await recordUnsupported(deps.onJsonSchemaUnsupported, config);
        }
      }
    }
  }

  /** One whole-reply call with the field fallbacks. */
  function completeOnce(config: ModelCallConfig, request: ModelRequest): Promise<ModelResult> {
    return withFallbacks<ModelResponse>(
      config,
      request,
      false,
      async (httpRequest, policy, adapter, info) => {
        const reply = await http.send(httpRequest, policy);
        if (!reply.ok) return reply;
        // `send` has released the request's secrets by now; parse inside a new window so an error
        // body that echoes the key (a 200 with an {error} object) is masked.
        const unregister = registerRequestSecrets(httpRequest);
        try {
          const parsed = adapter.parseReply(reply.value.text);
          return parsed.ok ? ok(stamped(parsed.value, info)) : parsed;
        } finally {
          unregister();
        }
      },
    );
  }

  /**
   * A reply with `finish: length`, no text and no tool call (a reasoning model spent its output
   * tokens thinking) is asked for once more with the limit doubled, then reported as
   * `provider_bad_output` (REQ-PROV-11#3). The second call goes through the same fallbacks, so what
   * the first one learned (effort, schema mode) is already in the memory. The usage of the cut
   * reply is kept in `discardedUsage` of the result or the error, never added to `usage`. A cancel
   * or shutdown between the two calls ends the call as cancelled; a 4xx to the doubled limit (above
   * the model's cap) is reported as the cut reply it follows.
   */
  async function complete(config: ModelCallConfig, request: ModelRequest): Promise<ModelResult> {
    const end = begin();
    try {
      const first = await completeOnce(config, request);
      if (!first.ok || config.lengthRetry === false || !isEmptyLength(first.value)) return first;
      const spent = [first.value.usage];
      if (signalFor(request).aborted) return err(withDiscarded(cancelledError(), spent));
      const second = await completeOnce(config, doubled(request));
      if (!second.ok) {
        return err(
          isLimitRejection(second.error) ? lengthError(spent) : withDiscarded(second.error, spent),
        );
      }
      if (isEmptyLength(second.value)) return err(lengthError([...spent, second.value.usage]));
      return ok({
        ...second.value,
        discardedUsage: [...spent, ...(second.value.discardedUsage ?? [])],
      });
    } finally {
      end();
    }
  }

  /** A whole reply as the event sequence of a stream. */
  function* eventsOf(result: ModelResult): Generator<ModelStreamEvent> {
    if (!result.ok) {
      yield { type: 'error', error: result.error };
      return;
    }
    const response = result.value;
    if (response.text !== '') yield { type: 'text', delta: response.text };
    for (const call of response.toolCalls) yield { type: 'tool_call', call };
    yield { type: 'done', response, streamFormat: 'none' };
  }

  /** One streamed call with the field fallbacks. */
  async function* streamOnce(
    config: ModelCallConfig,
    request: ModelRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const adapter = adapters.get(config.provider.apiFormat);
    if (adapter?.readStream === undefined || config.provider.streamFormat === 'off') {
      yield* eventsOf(await complete(config, request));
      return;
    }
    const readStream = adapter.readStream;
    const streamFormat = config.provider.streamFormat;
    const opened = await withFallbacks<{
      source: ProviderStream;
      sent: ProviderRequest;
      info: SendInfo;
    }>(config, request, true, async (sent, policy, _adapter, info) => {
      const source = await http.stream(sent, policy);
      return source.ok ? ok({ source: source.value, sent, info }) : source;
    });
    if (!opened.ok) {
      yield { type: 'error', error: opened.error };
      return;
    }
    const { source, sent, info } = opened.value;
    // The stream releases its own secrets when it ends; this window covers the whole iteration,
    // so an error the reader builds from an in-stream event or buffered text is masked too.
    const unregister = registerRequestSecrets(sent);
    try {
      for await (const event of readStream({
        stream: source,
        request: sent,
        streamFormat,
        signal: signalFor(request),
        ...(deps.streamTailGraceMs === undefined ? {} : { tailGraceMs: deps.streamTailGraceMs }),
        ...(deps.streamDrainMs === undefined ? {} : { drainMs: deps.streamDrainMs }),
      })) {
        yield event.type === 'done' ? { ...event, response: stamped(event.response, info) } : event;
      }
    } finally {
      unregister();
      await source.cancel();
    }
  }

  /**
   * The stream counterpart of the length retry. Text that is only whitespace is held back until
   * real text, a tool call or the end arrives, so a cut reply that sent nothing but whitespace
   * (a reasoning model right after its thinking) can be repeated with the doubled limit without
   * the consumer seeing anything twice. Otherwise the events pass through at once.
   */
  async function* stream(
    config: ModelCallConfig,
    request: ModelRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const end = begin();
    try {
      let current = request;
      const spent: ModelUsage[] = [];
      for (let attempt = 0; ; attempt++) {
        let again = false;
        let held: ModelStreamEvent[] = [];
        let released = false;
        for await (const event of streamOnce(config, current)) {
          if (!released && event.type === 'text') {
            held.push(event);
            if (event.delta.trim() === '') continue;
            released = true;
            yield* held;
            held = [];
            continue;
          }
          if (
            !released &&
            event.type === 'done' &&
            config.lengthRetry !== false &&
            isEmptyLength(event.response)
          ) {
            if (attempt === 0) {
              spent.push(event.response.usage);
              again = true;
              break;
            }
            yield {
              type: 'error',
              error: lengthError([...spent, event.response.usage]),
              streamFormat: event.streamFormat,
            };
            return;
          }
          released = true;
          yield* held;
          held = [];
          if (attempt > 0 && event.type === 'done') {
            yield {
              ...event,
              response: {
                ...event.response,
                discardedUsage: [...spent, ...(event.response.discardedUsage ?? [])],
              },
            };
          } else if (attempt > 0 && event.type === 'error') {
            yield {
              ...event,
              error: isLimitRejection(event.error)
                ? lengthError(spent)
                : withDiscarded(event.error, spent),
            };
          } else {
            yield event;
          }
        }
        if (!again) {
          // The stream ended with only held whitespace and no terminal event: nothing to add.
          return;
        }
        if (signalFor(request).aborted) {
          yield { type: 'error', error: withDiscarded(cancelledError(), spent) };
          return;
        }
        current = doubled(request);
      }
    } finally {
      end();
    }
  }

  async function shutdown(): Promise<void> {
    closed = true;
    shutdownController.abort();
    if (inFlight === 0) return;
    // A consumer that abandoned a stream without return() would hold this open for ever.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deps.shutdownTimeoutMs ?? SHUTDOWN_DRAIN_MS);
    });
    await Promise.race([new Promise<void>((resolve) => idle.push(resolve)), timedOut]);
    clearTimeout(timer);
  }

  return { complete, stream, shutdown, clearEffortMemory, clearSchemaMemory };
}

/** The process's model client and the transport it uses. */
export interface ModelRuntime {
  client: ModelClient;
  /** Aborts calls in flight, waits for them, then closes the connection pools. Idempotent. */
  close(): Promise<void>;
}

export interface ModelRuntimeOptions {
  network: NetworkConfig;
  keys: ModelClientDeps['keys'];
  onReasoningEffortUnsupported?: ReasoningEffortUnsupportedHandler;
  onJsonSchemaUnsupported?: JsonSchemaUnsupportedHandler;
  httpDeps?: ModelClientDeps['httpDeps'];
  adapters?: ModelClientDeps['adapters'];
  streamTailGraceMs?: number;
  streamDrainMs?: number;
  shutdownTimeoutMs?: number;
  /** Reads CA bundle files (tests). */
  readFile?: (path: string) => string;
}

/**
 * Startup: builds the one `ProviderTransport` of the process (proxy and CA settings are read
 * now; changing them needs a restart) and the client on it. Fails with a `provider_error` that
 * names the bad setting (CA file, proxy URL) so startup can stop with a clear message.
 */
export function createModelRuntime(options: ModelRuntimeOptions): Result<ModelRuntime, ModelError> {
  const transport = createProviderTransport(options.network, options.readFile);
  if (!transport.ok) return transport;
  const deps: ModelClientDeps = { transport: transport.value, keys: options.keys };
  if (options.onReasoningEffortUnsupported !== undefined) {
    deps.onReasoningEffortUnsupported = options.onReasoningEffortUnsupported;
  }
  if (options.onJsonSchemaUnsupported !== undefined) {
    deps.onJsonSchemaUnsupported = options.onJsonSchemaUnsupported;
  }
  if (options.httpDeps !== undefined) deps.httpDeps = options.httpDeps;
  if (options.adapters !== undefined) deps.adapters = options.adapters;
  if (options.streamTailGraceMs !== undefined) deps.streamTailGraceMs = options.streamTailGraceMs;
  if (options.streamDrainMs !== undefined) deps.streamDrainMs = options.streamDrainMs;
  if (options.shutdownTimeoutMs !== undefined) deps.shutdownTimeoutMs = options.shutdownTimeoutMs;
  const client = createModelClient(deps);
  let closing: Promise<void> | undefined;
  return ok({
    client,
    close: () => {
      closing ??= (async () => {
        await client.shutdown();
        await transport.value.close();
      })();
      return closing;
    },
  });
}
