/**
 * Provider error codes and classification (design 9.5). Every message and body prefix passes
 * through `redact`; no header, request body or response body is ever copied into an error except
 * the redacted prefix (at most 300 characters) of a non-2xx reply, which design 9.5 asks for.
 */
import { redact } from '../security/redact.js';

export const MODEL_ERROR_CODES = [
  'provider_timeout',
  'provider_error',
  'provider_auth',
  'provider_context_overflow',
  'provider_bad_output',
] as const;

export type ModelErrorCode = (typeof MODEL_ERROR_CODES)[number];

/** Longest redacted prefix of an error reply body that an error carries. */
export const MAX_BODY_PREFIX = 300;

/** Longest message a `ModelError` carries (the body prefix is separate). */
export const MAX_MESSAGE_LENGTH = 400;

export interface ModelError {
  code: ModelErrorCode;
  /** Redacted, safe to log and to show. */
  message: string;
  /** HTTP status of the reply that caused the error, when there was one. */
  status?: number;
  /** Redacted start of the reply body of a non-2xx status, at most `MAX_BODY_PREFIX` characters. */
  bodyPrefix?: string;
  /** Attempts made (1 plus retries used) when the error is final. */
  attempts?: number;
  /** True when the caller's own abort signal ended the request (not a provider failure). */
  cancelled?: boolean;
  /** The requested `bodyMentions` that occur in the reply body (lower-case). Lets an adapter react
   * to "this field is not supported" without ever seeing the body. */
  mentions?: string[];
}

export interface ModelErrorExtra {
  status?: number;
  bodyPrefix?: string;
  attempts?: number;
  cancelled?: boolean;
  mentions?: string[];
}

/** Builds an error whose message and prefix are redacted and bounded. */
export function modelError(
  code: ModelErrorCode,
  message: string,
  extra: ModelErrorExtra = {},
): ModelError {
  const error: ModelError = { code, message: redact(message).slice(0, MAX_MESSAGE_LENGTH) };
  if (extra.status !== undefined) error.status = extra.status;
  if (extra.bodyPrefix !== undefined) error.bodyPrefix = boundedPrefix(extra.bodyPrefix);
  if (extra.attempts !== undefined) error.attempts = extra.attempts;
  if (extra.cancelled === true) error.cancelled = true;
  if (extra.mentions !== undefined && extra.mentions.length > 0) error.mentions = extra.mentions;
  return error;
}

/**
 * Redacts the whole text first and cuts afterwards, so a secret that straddles the cut is
 * masked, not left as a readable half.
 */
export function boundedPrefix(text: string): string {
  return redact(text).slice(0, MAX_BODY_PREFIX);
}

/** 408, 429 and every 5xx are worth another attempt (REQ-PROV-11). */
export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

/**
 * Wording servers use when the prompt does not fit the context window: the OpenAI-style code
 * `context_length_exceeded`, llama.cpp / vLLM / Ollama "exceeds the available context size",
 * "maximum context length", "prompt is too long", "too many tokens" and similar.
 */
const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[_ ]length[_ ]exceeded/i,
  /maximum context length/i,
  /exceeds? (?:the )?(?:available |maximum |model'?s? )?context (?:length|size|window)/i,
  /(?:prompt|input|request|messages?) (?:is |are )?too (?:long|large)/i,
  /too many (?:input )?tokens/i,
  /reduce the length of the (?:messages|prompt|input)/i,
  /context window (?:is )?(?:exceeded|full)/i,
  /input length .{0,40}exceed/i,
  // Gemini (OpenAI-compatible): "The input token count (N) exceeds the maximum number of tokens allowed".
  /exceeds? the maximum number of (?:input )?tokens/i,
  // LM Studio: "Context size has been exceeded", "... when context overflows ...".
  /context (?:size|length) has been exceeded/i,
  /context overflows?/i,
  // Ollama runner: "prompt too long; exceeded max context length".
  /exceeded max(?:imum)? context length/i,
];

/**
 * Throttling wording: "too many tokens per minute", "Request too large ... on tokens per min
 * (TPM)", quota messages. A body that says this is a limit that clears with time, not a prompt
 * that is too big, so it is never an overflow (and the retry rules keep applying).
 */
const RATE_LIMIT_WORDING =
  /per[ -]?min(?:ute)?\b|per[ -](?:second|hour|day)\b|\b(?:tpm|rpm|tpd|rpd)\b|rate[ _-]?limit|quota|too many requests|(?:in|within) the (?:current|last) (?:window|minute)/i;

/**
 * True when an error reply's body says the prompt did not fit. The wording is specific, so the
 * status matters little: some servers answer 500 (older Ollama and llama.cpp runners) and others
 * 400, 413 or 422. Never for a 408 or 429 (throttling and timeouts retry), never for a body that
 * speaks of rate limits, and never for a success status.
 */
export function looksLikeContextOverflow(status: number, body: string): boolean {
  if (status < 400 || status === 408 || status === 429) return false;
  if (RATE_LIMIT_WORDING.test(body)) return false;
  return OVERFLOW_PATTERNS.some((p) => p.test(body));
}

/** Error for a prompt that did not fit, for the client's detection and the truncation rules. */
export function contextOverflowError(message: string, extra: ModelErrorExtra = {}): ModelError {
  return modelError('provider_context_overflow', message, extra);
}

/** Maps a non-2xx reply to an error. `body` is the (bounded) reply text; only a prefix is kept. */
export function classifyHttpError(
  status: number,
  body: string,
  options: { attempts?: number; mentions?: string[] } = {},
): ModelError {
  const extra: ModelErrorExtra = { status, bodyPrefix: body };
  if (options.attempts !== undefined) extra.attempts = options.attempts;
  if (options.mentions !== undefined) extra.mentions = options.mentions;
  if (status === 401 || status === 403) {
    return modelError('provider_auth', `Provider rejected the credentials (HTTP ${status})`, extra);
  }
  if (looksLikeContextOverflow(status, body)) {
    return contextOverflowError(
      `Prompt does not fit the model's context window (HTTP ${status})`,
      extra,
    );
  }
  return modelError('provider_error', `Provider returned HTTP ${status}`, extra);
}

/** `120000` as `120 s`, `1500` as `1.5 s`, `400` as `400 ms`. */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  const s = Math.round(ms / 100) / 10;
  return `${s} s`;
}

/** Lower-case entries of `needles` that occur in `body` (case-insensitive). */
export function findMentions(body: string, needles: readonly string[] | undefined): string[] {
  if (needles === undefined || needles.length === 0) return [];
  const lower = body.toLowerCase();
  return needles.map((n) => n.toLowerCase()).filter((n) => lower.includes(n));
}

/** Certificate problems: retrying cannot fix them, and the fix is configuration (`ANSON_CA_BUNDLE`). */
const TLS_VERIFY_CODE =
  /^(?:CERT_|UNABLE_TO_(?:VERIFY|GET)_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_|HOSTNAME_MISMATCH)/;

/** Other TLS failures (`ERR_SSL_WRONG_VERSION_NUMBER`: an https URL to a plain-HTTP port): not retried either. */
const TLS_HANDSHAKE_CODE = /^(?:ERR_SSL_|ERR_TLS_|EPROTO$)/;

/** undici's own header and body timers (switched off on our agent; kept as a safety net). */
const UNDICI_TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

function errorCode(value: unknown): string | undefined {
  if (typeof value === 'object' && value !== null && 'code' in value) {
    const code = value.code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

/** Walks `cause` links (undici wraps the socket error in `TypeError: fetch failed`). */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  for (let i = 0; i < 6 && current !== undefined && current !== null; i++) {
    chain.push(current);
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : undefined;
  }
  return chain;
}

export interface NetworkFailure {
  error: ModelError;
  /** False for failures a retry cannot fix (certificate verification, an invalid URL). */
  retryable: boolean;
}

/** Maps a thrown fetch or body-read failure that was not a timeout or a cancel. */
export function classifyNetworkFailure(thrown: unknown): NetworkFailure {
  const chain = causeChain(thrown);
  const codes = chain.map(errorCode).filter((c): c is string => c !== undefined);
  const tls = codes.find((c) => TLS_VERIFY_CODE.test(c));
  if (tls !== undefined) {
    return {
      retryable: false,
      error: modelError(
        'provider_error',
        `TLS certificate of the provider (or proxy) is not trusted (${tls}). Set ANSON_CA_BUNDLE to a PEM file with its CA certificate.`,
      ),
    };
  }
  const proxyRefusal = chain
    .map((c) =>
      c instanceof Error ? /proxy response \((\d{3})\)/i.exec(c.message)?.[1] : undefined,
    )
    .find((s) => s !== undefined);
  if (proxyRefusal !== undefined) {
    return {
      retryable: false,
      error: modelError(
        'provider_error',
        proxyRefusal === '407'
          ? 'The proxy requires authentication (HTTP 407): check the credentials in HTTPS_PROXY (http://user:password@host:port).'
          : `The proxy refused the connection (HTTP ${proxyRefusal}): check HTTPS_PROXY, HTTP_PROXY and NO_PROXY.`,
      ),
    };
  }
  if (codes.some((c) => c === 'UND_ERR_DESTROYED' || c === 'UND_ERR_CLOSED')) {
    return {
      retryable: false,
      error: modelError(
        'provider_error',
        'The HTTP client is closed (the server is shutting down)',
      ),
    };
  }
  if (chain.some((c) => c instanceof Error && c.message === 'bad port')) {
    return {
      retryable: false,
      error: modelError(
        'provider_error',
        'This port is blocked by the HTTP client; use a different port for the provider.',
      ),
    };
  }
  const handshake = codes.find((c) => TLS_HANDSHAKE_CODE.test(c));
  if (handshake !== undefined) {
    return {
      retryable: false,
      error: modelError(
        'provider_error',
        `TLS handshake with the provider (or proxy) failed (${handshake}). Check that the URL scheme (http or https) matches the server.`,
      ),
    };
  }
  const undiciTimeout = codes.find((c) => UNDICI_TIMEOUT_CODES.has(c));
  if (undiciTimeout !== undefined) {
    return {
      retryable: false,
      error: modelError(
        'provider_timeout',
        `The provider did not answer in time (${undiciTimeout})`,
      ),
    };
  }
  const invalidUrl =
    codes.includes('ERR_INVALID_URL') ||
    chain.some((c) => c instanceof TypeError && /failed to parse url|invalid url/i.test(c.message));
  if (invalidUrl) {
    return {
      retryable: false,
      error: modelError('provider_error', 'The provider URL is not valid'),
    };
  }
  // fetch throws a bare TypeError (no cause, no code) for a header value it cannot send.
  const first = chain[0];
  if (
    first instanceof TypeError &&
    codes.length === 0 &&
    first.cause === undefined &&
    !/^(?:fetch failed|terminated)/i.test(first.message)
  ) {
    return {
      retryable: false,
      error: modelError(
        'provider_error',
        'The request could not be built (check the API key and header values for invalid characters)',
      ),
    };
  }
  const detail = codes[0] ?? 'network error';
  const inner = chain.find((c, i) => i > 0 && c instanceof Error) as Error | undefined;
  const hint = inner !== undefined ? `: ${inner.message}` : '';
  return {
    retryable: true,
    error: modelError('provider_error', `Could not reach the provider (${detail}${hint})`),
  };
}
