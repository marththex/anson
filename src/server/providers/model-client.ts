/**
 * `ModelClient` (design 9.1, 9.2): `complete(config, req)` and `stream(config, req)` for any
 * provider row, built on the HTTP layer (`client.ts`: retries, timeouts, redaction) and one
 * `FormatAdapter` per request format. It decrypts the credentials at call time, shapes the request
 * (`request.ts`), applies the D4-L2 fallback (a 4xx that names the effort field is retried once
 * without it, and the tier is recorded as not supporting it), and owns the process's one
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
import type {
  Credentials,
  FormatAdapter,
  ModelCallConfig,
  ModelRequest,
  ModelResponse,
  ModelResult,
  ModelStreamEvent,
  ModelTier,
} from './types.js';

export interface ModelClient {
  complete(config: ModelCallConfig, request: ModelRequest): Promise<ModelResult>;
  /**
   * Events end with one `done` or one `error`. A provider whose `stream_format` is `off`, or whose
   * format has no stream reader, is answered with a whole reply sent as events (`streamFormat: 'none'`).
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
 * The port for D4-L2: called once, before the retry, with the tier whose provider rejected
 * `reasoning_effort`. P3-11's tier service implements it with `UPDATE model_tiers SET
 * reasoning_effort_supported = false`. A throw or rejection is ignored (the retry matters more).
 */
export type ReasoningEffortUnsupportedHandler = (tier: ModelTier) => void | Promise<void>;

export interface ModelClientDeps {
  transport: ProviderTransport;
  /** The 32-byte key of `secrets.json`; read at each call, never kept. */
  keys: { readonly encryptionKey: Uint8Array };
  onReasoningEffortUnsupported?: ReasoningEffortUnsupportedHandler;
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

interface Prepared {
  adapter: FormatAdapter;
  credentials: Credentials;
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
  const scopeOf = (config: ModelCallConfig, defaultPath: string): EffortScope => ({
    baseUrl: normalizeBaseUrl(config.provider.baseUrl),
    path: normalizePath(config.provider.path, defaultPath),
    defaultPath,
    model: config.model,
    tier: config.tier ?? '',
  });
  const memoKey = (scope: EffortScope): string =>
    `${scope.baseUrl}${scope.path}|${scope.model}|${scope.tier}`;
  function clearEffortMemory(scope?: EffortMemoryScope): void {
    for (const memo of [effortUnsupported, effortValueRejected]) {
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
  ): Result<{ request: ProviderRequest; effortSent: boolean }, ModelError> {
    const { adapter, credentials } = prepared;
    const provider = config.provider;
    const built = adapter.buildBody(request, {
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
    if (effortSent) {
      httpRequest.bodyMentions = [
        ...adapter.effort.mentions,
        ...STRONG_PARAMETER_CUES,
        ...WEAK_PARAMETER_CUES,
        VALUE_CUE,
        ...effortValueTokens(request.reasoningEffort),
      ];
    }
    return ok({ request: httpRequest, effortSent });
  }

  async function recordUnsupported(tier: ModelTier | undefined): Promise<void> {
    if (tier === undefined || deps.onReasoningEffortUnsupported === undefined) return;
    try {
      await deps.onReasoningEffortUnsupported(tier);
    } catch {
      // The retry matters more than the bookkeeping. The in-process memory is already set, so a failed
      // handler is not called again until restart (one extra 400 then); the DB flag stays unset.
    }
  }

  /**
   * Runs `exec` once, and a second time without the effort field when the first answer is a 4xx
   * that names it (D4-L2, REQ-PROV-04#3). The field and its wording come from the adapter, so
   * every format gets the fallback; P3-09's schema-mode fallback follows the same loop.
   */
  async function withEffortFallback<T>(
    config: ModelCallConfig,
    request: ModelRequest,
    wantStream: boolean,
    exec: (
      http: ProviderRequest,
      policy: RetryPolicy,
      adapter: FormatAdapter,
    ) => Promise<Result<T, ModelError>>,
  ): Promise<Result<T, ModelError>> {
    if (closed) return err(modelError('provider_error', CLOSED_MESSAGE));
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
    for (let round = 0; ; round++) {
      const built = buildRequest(prepared.value, config, request, wantStream, sendReasoningEffort);
      if (!built.ok) return built;
      const result = await exec(built.value.request, policy, prepared.value.adapter);
      if (result.ok || round > 0 || !built.value.effortSent) return result;
      const rejection = effortRejection(
        result.error,
        prepared.value.adapter,
        request.reasoningEffort,
      );
      if (rejection === 'none') return result;
      sendReasoningEffort = false;
      if (rejection === 'value') {
        effortValueRejected.set(valueKey, scope);
      } else if (!effortUnsupported.has(key)) {
        // Added before the await: parallel calls that fail the same way record the tier once.
        effortUnsupported.set(key, scope);
        await recordUnsupported(config.tier);
      }
    }
  }

  async function complete(config: ModelCallConfig, request: ModelRequest): Promise<ModelResult> {
    const end = begin();
    try {
      return await withEffortFallback<ModelResponse>(
        config,
        request,
        false,
        async (httpRequest, policy, adapter) => {
          const reply = await http.send(httpRequest, policy);
          if (!reply.ok) return reply;
          // `send` has released the request's secrets by now; parse inside a new window so an error
          // body that echoes the key (a 200 with an {error} object) is masked.
          const unregister = registerRequestSecrets(httpRequest);
          try {
            return adapter.parseReply(reply.value.text);
          } finally {
            unregister();
          }
        },
      );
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

  async function* stream(
    config: ModelCallConfig,
    request: ModelRequest,
  ): AsyncGenerator<ModelStreamEvent> {
    const end = begin();
    try {
      const adapter = adapters.get(config.provider.apiFormat);
      if (adapter?.readStream === undefined || config.provider.streamFormat === 'off') {
        yield* eventsOf(await complete(config, request));
        return;
      }
      const readStream = adapter.readStream;
      const streamFormat = config.provider.streamFormat;
      const opened = await withEffortFallback<{ source: ProviderStream; sent: ProviderRequest }>(
        config,
        request,
        true,
        async (sent, policy) => {
          const source = await http.stream(sent, policy);
          return source.ok ? ok({ source: source.value, sent }) : source;
        },
      );
      if (!opened.ok) {
        yield { type: 'error', error: opened.error };
        return;
      }
      const { source, sent } = opened.value;
      // The stream releases its own secrets when it ends; this window covers the whole iteration,
      // so an error the reader builds from an in-stream event or buffered text is masked too.
      const unregister = registerRequestSecrets(sent);
      try {
        yield* readStream({
          stream: source,
          request: sent,
          streamFormat,
          signal: signalFor(request),
          ...(deps.streamTailGraceMs === undefined ? {} : { tailGraceMs: deps.streamTailGraceMs }),
          ...(deps.streamDrainMs === undefined ? {} : { drainMs: deps.streamDrainMs }),
        });
      } finally {
        unregister();
        await source.cancel();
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

  return { complete, stream, shutdown, clearEffortMemory };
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
