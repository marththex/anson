/**
 * Canonical model interface and provider settings (design 9.1, 9.2, 9.3). Both request formats
 * (Chat Completions and Responses) map to and from these types; the agent loop, chat
 * and Test connection see nothing else. No vendor name appears here.
 */
import type { Result } from '../../shared/index.js';
import type { ProviderRequest, ProviderStream } from './client.js';
import type { ModelError } from './errors.js';

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export const MODEL_TIERS = ['triage', 'writer', 'planner'] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export type ApiFormat = 'chat_completions' | 'responses';
export type StreamFormat = 'auto' | 'sse' | 'ndjson' | 'off';

export type JsonSchema = Record<string, unknown>;

/** `model_tiers.json_schema_mode`: how the tier's provider takes a response schema. */
export type JsonSchemaMode = 'native' | 'prompt_only';

export interface CanonicalToolCall {
  id: string;
  name: string;
  /** Parsed JSON, or the raw string when the model sent text that is not valid JSON. */
  arguments: unknown;
}

export interface UserMessage {
  role: 'user';
  content: string;
}

export interface AssistantMessage {
  role: 'assistant';
  text: string;
  toolCalls?: CanonicalToolCall[];
  /** Opaque items from an earlier `ModelResponse.reasoning`, kept in their original position. */
  reasoning?: unknown[];
}

export interface ToolMessage {
  role: 'tool';
  callId: string;
  content: string;
}

export type CanonicalMessage = UserMessage | AssistantMessage | ToolMessage;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface ModelRequest {
  /** Always non-empty. */
  system: string;
  messages: CanonicalMessage[];
  tools?: ToolDefinition[];
  /**
   * Structured output. `schema` must already be strict (`toStrictSchema`). It is sent natively
   * (`response_format` or `text.format`, `strict: true`) unless the tier is known to need
   * `prompt_only`; the client then, or after a 400 that names the schema, drops the field and
   * appends the schema to the system prompt instead (design 9.3). `structured.ts` parses and
   * validates the reply either way.
   */
  responseSchema?: { name: string; schema: JsonSchema };
  reasoningEffort: ReasoningEffort;
  maxOutputTokens: number;
  /** `prompt_cache_key`: used by the Responses format only (design 9.3). */
  cacheKey?: string;
  /** Not read by the client: the method called decides. `complete()` never streams; `stream()`
   * asks for a stream unless the provider's `stream_format` is `off`. */
  stream?: boolean;
  signal?: AbortSignal;
}

export type FinishReason = 'stop' | 'tool_calls' | 'length' | 'filtered' | 'error';

export interface ModelUsage {
  /** Total prompt tokens exactly as the provider reported them (D4-L1): cached ones are included
   * and never added again. */
  input: number;
  output: number;
  /** Cached prompt tokens the provider reported. Informational only: it changes no other number. */
  cached: number;
  /** True when the provider reported no usage; the numbers are then 0 and the caller estimates. */
  estimated: boolean;
}

export interface ModelResponse {
  text: string;
  toolCalls: CanonicalToolCall[];
  /** Opaque items to pass back with the assistant message. */
  reasoning: unknown[];
  usage: ModelUsage;
  finish: FinishReason;
  /**
   * Usage of the replies of this call that were thrown away: the first cut reply of a length retry
   * (REQ-PROV-11#3). Absent when there are none. `usage` is only the reply returned, so the overflow
   * rules and the calibration read the right numbers; budgets add `discardedUsage` (P3-20).
   */
  discardedUsage?: ModelUsage[];
  /** How a requested `responseSchema` travelled: absent when the request had none. */
  schemaMode?: JsonSchemaMode;
  /** How the reasoning-effort field of the request that produced this reply was handled. */
  effort?: EffortOutcome;
  /** True when `omit_fields` or `extra_body` decided the schema field, so the schema went into the
   * prompt as configuration, not because the provider was found unable to take it. */
  schemaBySetting?: true;
}

/**
 * What happened to the reasoning-effort field in the request that produced a reply: `sent` (the
 * provider took it), `unsupported` (the tier is known or was just found not to take it, so it was
 * left out), `value_rejected` (the provider disliked only the effort value sent; the field was left
 * out for this call and the tier is not recorded) or `by_setting` (`omit_fields` or `extra_body`
 * decided the field). Test connection reports it (design 9.7).
 */
export type EffortOutcome = 'sent' | 'unsupported' | 'value_rejected' | 'by_setting';

/**
 * The stream format the provider actually used: `sse` or `ndjson`, or `none` when it answered with
 * one whole JSON reply (it ignored `stream: true`, or `stream_format` is `off`). Test connection
 * (design 9.7) reports it as `streaming.detected`.
 */
export type DetectedStreamFormat = 'sse' | 'ndjson' | 'none';

/**
 * Events of `ModelClient.stream`. The sequence ends with exactly one `done` or one `error`. A
 * tool call is sent once, complete (argument deltas are buffered by the parser, `stream.ts`).
 * `text` events only append and add up to `response.text`; if a provider's final text is not an
 * extension of what it streamed (it trimmed or normalised it), `done.response.text` is the
 * authoritative text and replaces what was shown.
 * `streamFormat` is the format detected for the reply. It is absent from an `error` raised before
 * the format was known (a failed request, a timeout before the first byte, an empty or unreadable
 * body): P3-10 records nothing for those, and `none` always means one whole JSON reply.
 */
export type ModelStreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_call'; call: CanonicalToolCall }
  | { type: 'done'; response: ModelResponse; streamFormat: DetectedStreamFormat }
  | {
      type: 'error';
      error: ModelError;
      /**
       * The text events sent before the failure, for the UI of the user who made the request. It is
       * model output and can echo the prompt: never log it at default levels (like
       * `ModelError.bodyPrefix`), and never show it to anyone else.
       */
      partialText?: string;
      streamFormat?: DetectedStreamFormat;
    };

/** What `ModelClient.complete` returns. */
export type ModelResult = Result<ModelResponse, ModelError>;

/**
 * A provider row in the shape the client uses. Credentials stay encrypted (`bytea` as the driver
 * returns it, or the ASCII `v1:...` text) until a call needs them; `config.ts` of P3-11 maps the
 * database row to this.
 */
export interface ProviderSettings {
  apiFormat: ApiFormat;
  baseUrl: string;
  /** Appended to `baseUrl`; empty means the format's default path. */
  path: string;
  authHeader: string;
  /** Empty means the raw key is sent without a scheme. */
  authScheme: string;
  secretEnc: Uint8Array | string | null;
  /** Encrypted JSON object of header name to value. */
  extraHeadersEnc: Uint8Array | string | null;
  extraBody: Record<string, unknown>;
  omitFields: readonly string[];
  streamFormat: StreamFormat;
  timeoutMs: number;
  maxRetries: number;
  /** For example `reasoning`; empty or null means earlier reasoning text is not sent back. */
  reasoningPassbackField: string | null;
}

/** Everything one call needs besides the request: the provider row and the tier's model. */
export interface ModelCallConfig {
  provider: ProviderSettings;
  model: string;
  /** Needed to record `reasoning_effort_supported = false` for this tier (D4-L2). */
  tier?: ModelTier;
  /** `model_tiers.reasoning_effort_supported`: false means the field is not sent at all. */
  reasoningEffortSupported?: boolean | null;
  /** `model_tiers.json_schema_mode`: `prompt_only` means the schema is never sent natively. */
  jsonSchemaMode?: JsonSchemaMode | null;
  /**
   * Send the schema natively whatever `jsonSchemaMode` and this process's memory say (Test
   * connection retests native mode, design 9.7). A rejection still falls back to the prompt. The
   * caller records the result and calls `clearSchemaMemory`. Settings that decide the schema field
   * (`omit_fields`, `extra_body`) still win.
   */
  forceNativeSchema?: boolean;
  /**
   * False: a reply that used its whole output limit before writing anything is returned as it is
   * (`finish: 'length'`, empty text) instead of being asked for again with the limit doubled
   * (REQ-PROV-11#3). The context probe sets it, so a huge prompt is never sent twice. Default true.
   */
  lengthRetry?: boolean;
}

/** Decrypted credentials of one call. They live for the call and are never stored or logged. */
export interface Credentials {
  secret: string | undefined;
  extraHeaders: Record<string, string>;
}

export interface StreamReaderInput {
  stream: ProviderStream;
  /** The request that opened `stream` (secrets, headers). `ModelClient.stream` already holds its
   * redaction window (`registerRequestSecrets`) around the whole iteration. */
  request: ProviderRequest;
  streamFormat: Exclude<StreamFormat, 'off'>;
  signal?: AbortSignal;
  /** Longest wait for the usage chunk after a Chat finish chunk (default `DEFAULT_TAIL_GRACE_MS`, 2 s). */
  tailGraceMs?: number;
  /** Longest time spent draining the body after the reply ended early (default `DEFAULT_DRAIN_MS`, 250 ms). */
  drainMs?: number;
}

/**
 * Reads a reply stream (SSE or NDJSON, detected per `streamFormat`, see `stream.ts`) and produces
 * the events. It ends with `done` or `error`, and does not throw.
 */
export type StreamReader = (input: StreamReaderInput) => AsyncIterable<ModelStreamEvent>;

export interface BodyOptions {
  model: string;
  /** Ask for a stream (`stream: true` plus `stream_options.include_usage`). */
  stream: boolean;
  /** False when the tier is known not to support `reasoning_effort`, or after the D4-L2 retry. */
  sendReasoningEffort: boolean;
  /** Which key carries `maxOutputTokens`. */
  tokenLimitField: 'max_tokens' | 'max_completion_tokens';
  /** Name of the assistant-message field that carries earlier reasoning text; empty or null: none. */
  reasoningPassbackField: string | null;
  /** The provider's `omit_fields` and `extra_body`, for a format whose fields depend on each other
   * (Responses `include` follows the effort field). The client applies them after the build. */
  omitFields?: readonly string[];
  extraBody?: Readonly<Record<string, unknown>>;
}

/**
 * A body field a provider may reject with a 4xx, and so be retried without it (the pattern of
 * D4-L2; the schema-mode fallback of P3-09 reuses it). `buildBody` must leave the effort field out
 * when `sendReasoningEffort` is false; the schema field is left out when the request carries no
 * `responseSchema` (the client strips it for the prompt-only retry).
 */
export interface BodyFieldSpec {
  /** Top-level body key that carries the field (`reasoning_effort`, or `reasoning` when nested). */
  readonly bodyKey: string;
  /** Words that, found in the provider's error fields, name the field (lower case). */
  readonly mentions: readonly string[];
}

/** One request format: the part of the client that differs between Chat Completions and Responses. */
export interface FormatAdapter {
  readonly format: ApiFormat;
  /** Path used when the provider row has none. */
  readonly defaultPath: string;
  /** The reasoning-effort field of this format, for the D4-L2 fallback (REQ-PROV-04#3). */
  readonly effort: BodyFieldSpec;
  /** The structured-output field of this format, for the schema fallback (REQ-PROV-13#2). */
  readonly schema: BodyFieldSpec;
  /** Step 1 of design 9.3: the body for this format, before `extra_body` and `omit_fields`. */
  buildBody(
    request: ModelRequest,
    options: BodyOptions,
  ): Result<Record<string, unknown>, ModelError>;
  /** A complete (non-streaming) 2xx reply body. */
  parseReply(text: string): Result<ModelResponse, ModelError>;
  /** Streaming reader (`stream.ts` drives it with this format's reducer). */
  readStream?: StreamReader;
}
