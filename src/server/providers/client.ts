/**
 * Retries, timeouts and error mapping around `providerFetch` (design 9.5, REQ-PROV-11).
 *
 * - `send` is a whole request and reply: `AbortSignal.timeout(timeoutMs)` covers each attempt.
 * - `stream` returns once the first byte of a 2xx reply has arrived; a failure before that is
 *   retried like any other. From then on nothing is retried: the caller has bytes, and a later
 *   failure comes out of `read()` as an error. An idle timer, re-armed for each `read()`, ends a
 *   stream that goes quiet for `timeoutMs`.
 * - Retried: network errors, 408, 429 and 5xx, up to `maxRetries` times, after
 *   `min(500 * 2^n + jitter, 8000)` ms, or after `Retry-After` (capped at 30 s) when the reply
 *   has one. A timeout is not retried (REQ-PROV-11 says the run gets `provider_timeout`), nor is
 *   a failed certificate check, a 4xx other than 408 and 429, or a cancel.
 * - Errors are `ModelError`s: messages redacted, never a header, a request body or a reply body
 *   beyond the 300-character redacted prefix of a non-2xx reply. Nothing here logs.
 */
import { err, ok, type Result } from '../../shared/index.js';
import { registerSecret } from '../security/redact.js';
import {
  classifyHttpError,
  classifyNetworkFailure,
  findMentions,
  formatDuration,
  isRetryableStatus,
  modelError,
  type ModelError,
  type ModelErrorCode,
} from './errors.js';
import { providerFetch } from './http.js';
import type { ProviderResponse, ProviderTransport } from './http.js';

export const RETRY_AFTER_CAP_MS = 30_000;
export const BACKOFF_BASE_MS = 500;
export const BACKOFF_CAP_MS = 8_000;
/** Jitter added to each backoff delay is uniform in `[0, BACKOFF_JITTER_MS)`. */
export const BACKOFF_JITTER_MS = 250;
/** Error replies are read only this far; the error keeps 300 characters of it. */
const MAX_ERROR_BODY_BYTES = 64 * 1024;
/** Largest reply accepted, streaming or not (`provider_bad_output` beyond it). */
export const MAX_REPLY_BYTES = 32 * 1024 * 1024;
/** Most retries one request may ask for (the provider row allows 10). */
export const MAX_RETRIES_LIMIT = 10;
/** Shortest wait before a retry, so `Retry-After: 0` does not become a tight loop. */
export const MIN_RETRY_DELAY_MS = 100;
/** Longest per-attempt timeout accepted (the provider row's limit, one hour). */
export const MAX_TIMEOUT_MS = 3_600_000;

export interface RetryPolicy {
  /** Retries after the first attempt. */
  maxRetries: number;
  /** Non-streaming: per attempt, for the whole reply. Streaming: idle time allowed between chunks. */
  timeoutMs: number;
}

export interface ProviderRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  /** Extra values `redact` must remove while the request runs. Header values are registered
   * automatically (see `NON_SECRET_HEADERS` and `shouldRegister`), whatever the auth header is
   * called, so this is only for secrets that are not header values. */
  secrets?: readonly string[];
  /** Words to look for in an error reply body (case-insensitive); the error lists the ones found. */
  bodyMentions?: readonly string[];
  signal?: AbortSignal;
}

export interface ProviderReply {
  status: number;
  headers: ProviderResponse['headers'];
  text: string;
  attempts: number;
}

export interface ProviderStream {
  status: number;
  headers: ProviderResponse['headers'];
  attempts: number;
  /** Next chunk, `null` at the end of the stream. Errors after the first byte are final (no retry). */
  read(): Promise<Result<Uint8Array | null, ModelError>>;
  /** Stops the request and frees the connection; later reads return the end. Safe to call twice and
   * after the end. A caller that abandons a stream must call it (the secrets stay registered with
   * `redact` until then; an abort of the request signal and garbage collection also release them). */
  cancel(): Promise<void>;
}

/** One line per attempt, for logging metadata: never a URL, a header or a body. */
export interface AttemptEvent {
  /** 1-based. */
  attempt: number;
  outcome: 'success' | 'retry' | 'failure';
  status?: number;
  code?: ModelErrorCode;
  /** Wait before the next attempt (outcome `retry`). */
  delayMs?: number;
  durationMs: number;
}

export interface ProviderHttpDeps {
  transport: ProviderTransport;
  /** Waits `ms`; returns early when `signal` aborts. Default: a timer. Tests pass a recorder. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Uniform in `[0, 1)`. Default `Math.random`. */
  random?: () => number;
  now?: () => number;
  /** Largest reply in bytes. Default `MAX_REPLY_BYTES`; tests lower it. */
  maxReplyBytes?: number;
  observe?: (event: AttemptEvent) => void;
}

export interface ProviderHttpClient {
  send(request: ProviderRequest, policy: RetryPolicy): Promise<Result<ProviderReply, ModelError>>;
  stream(
    request: ProviderRequest,
    policy: RetryPolicy,
  ): Promise<Result<ProviderStream, ModelError>>;
}

/** Delay before retry number `n` (0 for the first retry): `min(500 * 2^n + jitter, 8000)` ms. */
export function backoffDelayMs(n: number, random: () => number = Math.random): number {
  const jitter = Math.floor(random() * BACKOFF_JITTER_MS);
  return Math.min(BACKOFF_BASE_MS * 2 ** n + jitter, BACKOFF_CAP_MS);
}

/** `Retry-After` as milliseconds, capped at 30 s: delta-seconds or an HTTP date. Undefined when absent or invalid. */
export function parseRetryAfterMs(
  value: string | null | undefined,
  now: number,
): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (text === '') return undefined;
  let ms: number;
  if (/^\d+(\.\d+)?$/.test(text)) {
    ms = Number(text) * 1000;
  } else {
    const at = Date.parse(text);
    if (Number.isNaN(at)) return undefined;
    ms = Math.max(0, at - now);
  }
  return Math.min(ms, RETRY_AFTER_CAP_MS);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type Attempt<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'fail'; error: ModelError; retryable: boolean; retryAfterMs?: number };

function cancelled(): ModelError {
  return modelError('provider_error', 'The request was cancelled', { cancelled: true });
}

/**
 * Header names whose values are never secret. Every other request header value is registered with
 * `redact`: the admin can name the auth header anything (design 9.3), so a name list would be
 * fail-open. Of the rest, a trivial value (a flag, a number, a date, under 8 characters) is
 * skipped unless the header is named like an auth header (`shouldRegister`).
 */
export const NON_SECRET_HEADERS: ReadonlySet<string> = new Set([
  'content-type',
  'accept',
  'accept-encoding',
  'accept-language',
  'content-length',
  'user-agent',
  'connection',
  'cache-control',
  'anthropic-version',
  'openai-beta',
]);

/** A header named like this carries a secret whatever its value looks like. */
const AUTH_LIKE_NAME = /auth|key|token|secret|signature|cookie|session|password|credential/i;

/** Values too common to be a secret: flags, short numbers, dates and anything under 8 characters.
 * A run of 12 or more digits is not trivial: a numeric key or token is plausible there. */
function isTrivialValue(value: string): boolean {
  return (
    value.length < 8 ||
    /^(?:true|false|null|none|json|yes|no)$/i.test(value) ||
    (!/^\d{12,}$/.test(value) && /^[\d.:+/\sTZ-]+$/.test(value))
  );
}

/** Registering "true" or "2023-06-01" would mangle ordinary error text; real keys are neither. */
function shouldRegister(name: string, value: string): boolean {
  return AUTH_LIKE_NAME.test(name) || !isTrivialValue(value);
}

/** Registers the request's secret values with `redact`; returns the function that unregisters them. */
export function registerRequestSecrets(request: ProviderRequest): () => void {
  const undo: (() => void)[] = [];
  for (const [name, value] of Object.entries(request.headers)) {
    if (NON_SECRET_HEADERS.has(name.toLowerCase())) continue;
    if (shouldRegister(name, value)) undo.push(registerSecret(value));
    // `Bearer sk-...`: the key alone must be masked too, wherever it appears.
    const space = value.indexOf(' ');
    const rest = space > 0 ? value.slice(space + 1).trim() : '';
    if (rest !== '' && shouldRegister(name, rest)) undo.push(registerSecret(rest));
  }
  for (const secret of request.secrets ?? []) undo.push(registerSecret(secret));
  return () => {
    for (const done of undo) done();
  };
}

/** Releases the secrets of a stream that was abandoned without `cancel()` once it is collected. */
const abandonedStreams = new FinalizationRegistry<() => void>((unregister) => unregister());

type ReadResult = { done: true; value?: undefined } | { done: false; value: Uint8Array };

/** The part of a web stream reader used here, typed (the fetch body reader is `any`-typed). */
interface ChunkReader {
  read(): Promise<ReadResult>;
  cancel(): Promise<void>;
  releaseLock(): void;
}

function chunkReader(body: ProviderResponse['body']): ChunkReader | undefined {
  return body === null ? undefined : (body.getReader() as ChunkReader);
}

async function readBounded(
  response: ProviderResponse,
  limit: number,
): Promise<{ text: string; tooLarge: boolean }> {
  const reader = chunkReader(response.body);
  if (reader === undefined) return { text: '', tooLarge: false };
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const value = chunk.value;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        return { text, tooLarge: true };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    reader.releaseLock();
  }
  return { text, tooLarge: false };
}

function isRedirect(status: number): boolean {
  return status === 0 || (status >= 300 && status < 400);
}

export function createProviderHttpClient(deps: ProviderHttpDeps): ProviderHttpClient {
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  const now = deps.now ?? Date.now;

  const maxReplyBytes = deps.maxReplyBytes ?? MAX_REPLY_BYTES;

  /** A logging hook must never break a request. */
  function observe(event: AttemptEvent): void {
    try {
      deps.observe?.(event);
    } catch {
      // Ignored on purpose.
    }
  }

  /** Runs `once` up to `maxRetries + 1` times with the retry rules. */
  async function withRetries<T>(
    request: ProviderRequest,
    policy: RetryPolicy,
    once: (attempt: number) => Promise<Attempt<T>>,
  ): Promise<Result<T, ModelError>> {
    const maxRetries = Number.isFinite(policy.maxRetries)
      ? Math.min(MAX_RETRIES_LIMIT, Math.max(0, Math.floor(policy.maxRetries)))
      : 0;
    for (let attempt = 0; ; attempt++) {
      const started = now();
      if (request.signal?.aborted === true) return err({ ...cancelled(), attempts: attempt });
      const outcome = await once(attempt);
      const durationMs = Math.max(0, now() - started);
      if (outcome.kind === 'ok') {
        observe({ attempt: attempt + 1, outcome: 'success', durationMs });
        return ok(outcome.value);
      }
      const event: AttemptEvent = {
        attempt: attempt + 1,
        outcome: 'failure',
        code: outcome.error.code,
        durationMs,
      };
      if (outcome.error.status !== undefined) event.status = outcome.error.status;
      if (!outcome.retryable || attempt >= maxRetries) {
        observe(event);
        return err({ ...outcome.error, attempts: attempt + 1 });
      }
      const delayMs =
        outcome.retryAfterMs === undefined
          ? backoffDelayMs(attempt, random)
          : Math.max(outcome.retryAfterMs, MIN_RETRY_DELAY_MS);
      observe({ ...event, outcome: 'retry', delayMs });
      await sleep(delayMs, request.signal);
    }
  }

  /** Error for a thrown failure, given which signals fired. */
  function failureFor(
    thrown: unknown,
    request: ProviderRequest,
    timedOut: () => boolean,
    timeoutMs: number,
  ): Attempt<never> {
    if (request.signal?.aborted === true)
      return { kind: 'fail', error: cancelled(), retryable: false };
    if (timedOut()) {
      return {
        kind: 'fail',
        retryable: false,
        error: modelError(
          'provider_timeout',
          `The provider did not answer within ${formatDuration(timeoutMs)} (the provider's timeout setting).`,
        ),
      };
    }
    const failure = classifyNetworkFailure(thrown);
    return { kind: 'fail', error: failure.error, retryable: failure.retryable };
  }

  /** The failure for a non-2xx reply (the body is read, bounded, for the prefix). */
  async function failureForStatus(
    response: ProviderResponse,
    request: ProviderRequest,
  ): Promise<Attempt<never>> {
    const status = response.status;
    if (isRedirect(status)) {
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: 'fail',
        retryable: false,
        error: modelError(
          'provider_error',
          'The provider answered with a redirect, which is not followed. Use the final URL as the base URL.',
          status === 0 ? {} : { status },
        ),
      };
    }
    const { text } = await readBounded(response, MAX_ERROR_BODY_BYTES);
    const mentions = findMentions(text, request.bodyMentions);
    const error = classifyHttpError(status, text, { mentions });
    // A 5xx that says the prompt does not fit will say so again: no retry.
    const retryable = isRetryableStatus(status) && error.code !== 'provider_context_overflow';
    const retryAfterMs = retryable
      ? parseRetryAfterMs(response.headers.get('retry-after'), now())
      : undefined;
    return retryAfterMs === undefined
      ? { kind: 'fail', error, retryable }
      : { kind: 'fail', error, retryable, retryAfterMs };
  }

  async function send(
    request: ProviderRequest,
    policy: RetryPolicy,
  ): Promise<Result<ProviderReply, ModelError>> {
    const unregister = registerRequestSecrets(request);
    try {
      return await withRetries<ProviderReply>(request, policy, async (attempt) => {
        const timeout = AbortSignal.timeout(policy.timeoutMs);
        const signal =
          request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);
        try {
          const response = await providerFetch(deps.transport, request.url, {
            method: request.method ?? 'POST',
            headers: request.headers,
            ...(request.body === undefined ? {} : { body: request.body }),
            signal,
          });
          if (!response.ok) return await failureForStatus(response, request);
          const { text, tooLarge } = await readBounded(response, maxReplyBytes);
          if (tooLarge) {
            return {
              kind: 'fail',
              retryable: false,
              error: modelError('provider_bad_output', 'The provider reply is too large'),
            };
          }
          return {
            kind: 'ok',
            value: {
              status: response.status,
              headers: response.headers,
              text,
              attempts: attempt + 1,
            },
          };
        } catch (thrown) {
          return failureFor(thrown, request, () => timeout.aborted, policy.timeoutMs);
        }
      });
    } finally {
      unregister();
    }
  }

  async function stream(
    request: ProviderRequest,
    policy: RetryPolicy,
  ): Promise<Result<ProviderStream, ModelError>> {
    const unregister = registerRequestSecrets(request);
    let handedOver = false;
    try {
      const result = await withRetries<ProviderStream>(request, policy, async (attempt) => {
        const controller = new AbortController();
        const signal =
          request.signal === undefined
            ? controller.signal
            : AbortSignal.any([request.signal, controller.signal]);
        let idle = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const disarm = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
        };
        const arm = (): void => {
          disarm();
          timer = setTimeout(() => {
            idle = true;
            controller.abort();
          }, policy.timeoutMs);
        };
        const fail = (thrown: unknown): Attempt<never> => {
          disarm();
          controller.abort();
          return failureFor(thrown, request, () => idle, policy.timeoutMs);
        };

        arm();
        let response: ProviderResponse;
        try {
          response = await providerFetch(deps.transport, request.url, {
            method: request.method ?? 'POST',
            headers: request.headers,
            ...(request.body === undefined ? {} : { body: request.body }),
            signal,
          });
        } catch (thrown) {
          return fail(thrown);
        }
        if (!response.ok) {
          try {
            const failure = await failureForStatus(response, request);
            disarm();
            return failure;
          } catch (thrown) {
            return fail(thrown);
          }
        }
        const reader = chunkReader(response.body);
        let first: ReadResult;
        try {
          first = reader === undefined ? { done: true } : await reader.read();
        } catch (thrown) {
          return fail(thrown);
        }
        disarm();
        if (!first.done && first.value.byteLength > maxReplyBytes) {
          await reader?.cancel().catch(() => undefined);
          controller.abort();
          return {
            kind: 'fail',
            retryable: false,
            error: modelError('provider_bad_output', 'The provider reply is too large'),
          };
        }

        let pending: Uint8Array | undefined = first.done ? undefined : first.value;
        let finished = first.done;
        let received = first.done ? 0 : first.value.byteLength;
        let cancelledByCaller = false;
        const finish = (): void => {
          finished = true;
          disarm();
          request.signal?.removeEventListener('abort', unregister);
          unregister();
        };
        // Secrets are released when the caller's signal aborts, even if nobody reads again.
        request.signal?.addEventListener('abort', unregister, { once: true });
        const value: ProviderStream = {
          status: response.status,
          headers: response.headers,
          attempts: attempt + 1,
          async read() {
            if (pending !== undefined) {
              const chunk = pending;
              pending = undefined;
              return ok(chunk);
            }
            if (finished || reader === undefined) {
              finish();
              return ok(null);
            }
            arm();
            try {
              const next = await reader.read();
              disarm();
              if (next.done) {
                finish();
                return ok(null);
              }
              received += next.value.byteLength;
              if (received > maxReplyBytes) {
                finish();
                controller.abort();
                await reader.cancel().catch(() => undefined);
                return err(modelError('provider_bad_output', 'The provider reply is too large'));
              }
              return ok(next.value);
            } catch (thrown) {
              // cancel() aborted the read that was waiting: that is the end, not a failure.
              if (cancelledByCaller) return ok(null);
              const failure = failureFor(thrown, request, () => idle, policy.timeoutMs);
              finish();
              controller.abort();
              return err(failure.kind === 'fail' ? failure.error : cancelled());
            }
          },
          async cancel() {
            cancelledByCaller = true;
            pending = undefined;
            finish();
            controller.abort();
            await reader?.cancel().catch(() => undefined);
          },
        };
        if (first.done) finish();
        else abandonedStreams.register(value, unregister);
        return { kind: 'ok', value };
      });
      handedOver = result.ok;
      return result;
    } finally {
      if (!handedOver) unregister();
    }
  }

  return { send, stream };
}
