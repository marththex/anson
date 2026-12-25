/**
 * Script types and helpers for the fake model server (`fake-llm.ts`).
 *
 * A script pairs a matcher (what the request looks like) with a reply (what the server does).
 * The server walks the scripts in order and uses the first one whose matcher accepts the request
 * and that still has uses left. A request that no script accepts gets a loud 500 that names it.
 */

export type FakeLlmFormat = 'chat_completions' | 'responses' | 'ollama_chat';

/** One request as the server saw it. `requests` on the running server holds these in arrival order. */
export interface RecordedRequest {
  /** 0-based arrival order across all paths. */
  index: number;
  method: string;
  path: string;
  format: FakeLlmFormat;
  /** Lower-cased header names. */
  headers: Record<string, string | string[] | undefined>;
  /** The parsed JSON body (the raw string when the body was not valid JSON). */
  body: unknown;
  rawBody: string;
  /** True when the request asks for streaming (`stream: true`; for `/api/chat` anything but `false`). */
  stream: boolean;
  model: string | undefined;
  /** Text of the last user message ('' if none). */
  lastUser: string;
  /** Tool outputs that come after the last user message, in order. */
  toolResults: string[];
  /** Every prompt text in the request, joined with newlines: system/instructions, messages, tool
   * calls and results, tool definitions and the JSON schema. This is what `countTokens` counts. */
  promptText: string;
  /** Tokens in `promptText` by the server's counter (default chars/4, rounded up). */
  promptTokens: number;
  /** The prompt token count the reply reports (differs from `promptTokens` after Ollama truncation). */
  reportedPromptTokens: number;
  /** True when `window` was set and the prompt exceeded it (the Ollama mimic). */
  truncated: boolean;
  /** Names of the tools the request offers. */
  toolNames: string[];
  /** The JSON schema the request asks the output to follow, if any. */
  responseSchema: unknown;
  /** Whether the request asked for `reasoning.encrypted_content` (Responses `include`). */
  includesEncryptedReasoning: boolean;
  /** Name of the script that answered, or undefined when none matched. */
  scriptName: string | undefined;
  matched: boolean;
}

export interface FakeLlmToolCall {
  /** Default `call_<request index>_<n>`. */
  id?: string;
  name: string;
  /** An object is serialized to JSON; a string is sent verbatim (use it for invalid JSON). */
  arguments: unknown;
}

export interface FakeLlmReasoning {
  /** Default `rs_<request index>_<n>`. */
  id?: string;
  /** Reasoning text: Chat Completions `reasoning_content`, Responses summary text. */
  text?: string;
  /** Opaque payload on Responses reasoning items; default `enc_<id>`. Sent only when the request
   * included `reasoning.encrypted_content`. */
  encryptedContent?: string;
}

export interface FakeLlmUsage {
  /** Default: the reported prompt count (real count, or the Ollama-truncated one). */
  promptTokens?: number;
  /** Default: the counter applied to the reply text and tool-call arguments (at least 1). */
  completionTokens?: number;
  /** Cached prompt tokens. A subset of the prompt tokens: clamped to `promptTokens`. Default 0. */
  cachedTokens?: number;
}

export interface FakeLlmError {
  status: number;
  /** `error.type` in the default body. Default by status (see `errorReply`). */
  type?: string;
  /** `error.code` in the default body. Default by status: 429 rate_limit_exceeded, 401 invalid_api_key,
   * 404 model_not_found, 5xx server_error, other 4xx null. */
  code?: string | null;
  /** Seconds (number) or an HTTP date (string) for the `Retry-After` header. */
  retryAfter?: number | string;
  /** Error message in the default `{error:{message,type,code}}` body. */
  message?: string;
  /** Replaces the whole response body (an object is sent as JSON, a string verbatim). */
  body?: unknown;
}

/** Hostile stream framing, for testing parsers (design 9.4). All off by default. SSE and NDJSON only. */
export interface FakeLlmFraming {
  /** Write each frame in pieces of this many characters (a number), or in pieces of random size 1 to 16
   * from a fixed seed (`'random-seeded'`: the same split on every run). Pieces are separate writes
   * about 1 ms apart, so they can arrive in separate reads. */
  splitWrites?: number | 'random-seeded';
  /** End lines with CRLF instead of LF. */
  crlf?: boolean;
  /** SSE: send a `: keep-alive` comment block before every frame. */
  comments?: boolean;
  /** SSE: spread each JSON payload over several `data:` lines (the JSON is pretty-printed, so the
   * lines joined with newlines still parse). */
  multilineData?: boolean;
}

export interface FakeLlmStreamError {
  /** Frames sent before the error (default 1). */
  afterFrames?: number;
  message?: string;
  code?: string;
}

export type FakeLlmStreamMode = 'sse' | 'ndjson' | 'json';

export interface FakeLlmReply {
  text?: string;
  /** Structured output: sent as the reply text, serialized with `JSON.stringify`. */
  json?: unknown;
  toolCalls?: FakeLlmToolCall[];
  reasoning?: FakeLlmReasoning[];
  /** Chat Completions field name for reasoning text. Default `reasoning_content`. */
  reasoningField?: 'reasoning_content' | 'reasoning';
  /** Default: `tool_calls` when there are tool calls, else `stop`. */
  finish?: 'stop' | 'tool_calls' | 'length' | 'filtered';
  usage?: FakeLlmUsage;
  /** Wire format. Default: `sse` (`ndjson` on `/api/chat`) when the request asks to stream, else `json`. `json` replies in
   * one JSON object even when the request asked for a stream (some servers ignore `stream`);
   * `ndjson` streams one JSON event per line (Ollama style). */
  mode?: FakeLlmStreamMode;
  /** Text and argument deltas are cut into pieces of this many characters. Default 4. */
  chunkSize?: number;
  /** Chat Completions SSE: `incremental` (default) sends the tool call as an opening delta (id, name, empty
   * arguments) plus argument pieces; `single` sends it whole in one delta (Ollama and vLLM style). */
  toolCallStyle?: 'incremental' | 'single';
  framing?: FakeLlmFraming;
  /** Break the stream with an error event after some frames: Chat `{error}` chunk, Responses `error` plus
   * `response.failed` events, Ollama `{error}` line. The stream then ends normally. The error always
   * replaces the normal end: `afterFrames` is clamped so no finish chunk (Chat: with `include_usage`, the
   * usage chunk too), `[DONE]`, `response.completed` or `done` line is sent. In `json` mode the whole
   * reply is the failure instead (HTTP 200 with a failed Responses object, or an error object on Chat
   * Completions); `afterFrames` is ignored there. */
  streamError?: FakeLlmStreamError;
  /** Respond with an HTTP error instead of a model reply. */
  error?: FakeLlmError;
  /** Wait this long before sending anything (a slow reply, to trigger client timeouts). */
  delayMs?: number;
  /** Wait this long between stream frames. */
  chunkDelayMs?: number;
  /** Never answer: the connection stays open until the client or `stop()` closes it. */
  hang?: boolean;
  /** Streams only: send the headers and then nothing but keep-alive comments (SSE `: keep-alive`,
   * NDJSON blank lines) every this many ms, until the client or `stop()` closes the connection.
   * Provider idle timers never fire on such a reply (P3-08 B-L4). */
  heartbeatMs?: number;
  /** Send no usage at all (chat body, stream usage chunk, Responses usage), as some servers do. */
  omitUsage?: boolean;
  /** Streams only: after the last frame keep the connection open (no `end`) until the client or
   * `stop()` closes it. */
  holdOpen?: boolean;
  /** Kill the connection after this many stream frames (0 = before any). For `json` replies it
   * sends the headers and half the body, then kills the connection. */
  disconnectAfter?: number;
}

export type FakeLlmReplyFactory = (request: RecordedRequest, useCount: number) => FakeLlmReply;

/** Declarative matcher. Every given field must match. A string tests for a substring. */
export interface FakeLlmMatch {
  format?: FakeLlmFormat | FakeLlmFormat[];
  stream?: boolean;
  /** Tested against the last user message. */
  lastUser?: RegExp | string;
  /** Matches when any tool output after the last user message matches. */
  toolResult?: RegExp | string;
  /** True: the request has tool outputs after the last user message; false: it has none. */
  hasToolResults?: boolean;
  /** Tested against `promptText`. */
  prompt?: RegExp | string;
  /** The request offers a tool with this name. */
  tool?: string;
  /** The request asks for schema-constrained output. */
  responseSchema?: boolean;
  model?: RegExp | string;
  where?: (request: RecordedRequest) => boolean;
}

export interface FakeLlmScript {
  /** Shows up in `RecordedRequest.scriptName` and in error messages. */
  name?: string;
  /** Omitted: matches every request. A function gets the recorded request. */
  match?: FakeLlmMatch | ((request: RecordedRequest) => boolean);
  /** A reply, a list of replies used in turn for successive matches (the last one repeats), or a
   * function of the request and how many times this script has already answered. */
  reply: FakeLlmReply | FakeLlmReply[] | FakeLlmReplyFactory;
  /** The script stops matching after this many uses. Default: unlimited. */
  times?: number;
}

function textMatches(pattern: RegExp | string, value: string): boolean {
  if (typeof pattern === 'string') return value.includes(pattern);
  pattern.lastIndex = 0;
  return pattern.test(value);
}

export function matchesRequest(match: FakeLlmScript['match'], request: RecordedRequest): boolean {
  if (match === undefined) return true;
  if (typeof match === 'function') return match(request);
  if (match.format !== undefined) {
    const formats = Array.isArray(match.format) ? match.format : [match.format];
    if (!formats.includes(request.format)) return false;
  }
  if (match.stream !== undefined && match.stream !== request.stream) return false;
  if (match.lastUser !== undefined && !textMatches(match.lastUser, request.lastUser)) return false;
  if (
    match.toolResult !== undefined &&
    !request.toolResults.some((r) => textMatches(match.toolResult as RegExp | string, r))
  ) {
    return false;
  }
  if (
    match.hasToolResults !== undefined &&
    match.hasToolResults !== request.toolResults.length > 0
  ) {
    return false;
  }
  if (match.prompt !== undefined && !textMatches(match.prompt, request.promptText)) return false;
  if (match.tool !== undefined && !request.toolNames.includes(match.tool)) return false;
  if (match.responseSchema !== undefined) {
    if (match.responseSchema !== (request.responseSchema !== undefined)) return false;
  }
  if (match.model !== undefined && !textMatches(match.model, request.model ?? '')) return false;
  if (match.where !== undefined && !match.where(request)) return false;
  return true;
}

// Small builders so tests read as a story.

export function textReply(text: string, extra: Omit<FakeLlmReply, 'text'> = {}): FakeLlmReply {
  return { ...extra, text };
}

export function toolCallReply(
  name: string,
  args: unknown,
  extra: Omit<FakeLlmReply, 'toolCalls'> = {},
): FakeLlmReply {
  return { ...extra, toolCalls: [{ name, arguments: args }] };
}

export function jsonReply(value: unknown, extra: Omit<FakeLlmReply, 'json'> = {}): FakeLlmReply {
  return { ...extra, json: value };
}

const DEFAULT_ERROR_CODES: Record<number, [string, string | null]> = {
  400: ['invalid_request_error', null],
  401: ['invalid_request_error', 'invalid_api_key'],
  404: ['invalid_request_error', 'model_not_found'],
  429: ['rate_limit_error', 'rate_limit_exceeded'],
};

/** The default `[type, code]` of the error body for a status. */
export function defaultErrorType(status: number): [string, string | null] {
  const known = DEFAULT_ERROR_CODES[status];
  if (known) return known;
  if (status >= 500) return ['server_error', 'server_error'];
  return ['invalid_request_error', null];
}

export function errorReply(
  status: number,
  options: Omit<FakeLlmError, 'status'> = {},
): FakeLlmReply {
  return { error: { status, ...options } };
}

/** The 400 a server sends when the prompt does not fit (design 9.5: `provider_context_overflow`). */
export function contextOverflowReply(limit = 4096, requested = limit + 1000): FakeLlmReply {
  return errorReply(400, {
    code: 'context_length_exceeded',
    message: `This model's maximum context length is ${limit} tokens. However, your messages resulted in ${requested} tokens. Please reduce the length of the messages.`,
  });
}

/** 429 with a `Retry-After` header (seconds by default). */
export function rateLimitedReply(retryAfter: number | string = 1): FakeLlmReply {
  return errorReply(429, { retryAfter, message: 'Rate limit exceeded' });
}
