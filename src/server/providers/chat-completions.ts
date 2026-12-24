/**
 * The Chat Completions adapter (design 9.2, 9.3): canonical request to body (`request.ts`) and a
 * complete reply back to `ModelResponse`. Streaming replies are read by `stream.ts` with the
 * reducer below (`readStream`): text deltas are shown at once, tool-call argument deltas are
 * buffered per call and sent complete at the end, reasoning text is kept for the final response.
 * For this format `usage.input` is `prompt_tokens` unchanged: `cached_tokens` is a subset of it
 * and informational only (D4-L1), in a stream as in a whole reply.
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { err, ok, type Result } from '../../shared/index.js';
import { errorInSuccessfulReply, hasErrorPayload, modelError, type ModelError } from './errors.js';
import { buildChatCompletionsBody } from './request.js';
import { SCHEMA_MENTIONS } from './schema.js';
import {
  readFramedStream,
  truncatedStreamError,
  type ReducerStep,
  type StreamReducer,
} from './stream.js';
import { MAX_TOOL_CALLS_PER_REPLY, parseToolArguments } from './tool-args.js';
import type {
  CanonicalToolCall,
  FinishReason,
  FormatAdapter,
  ModelResponse,
  ModelStreamEvent,
  ModelUsage,
  StreamReaderInput,
} from './types.js';

export const CHAT_COMPLETIONS_PATH = '/chat/completions';

/** Fields where servers return reasoning text on a message, in the order they are tried. */
export const REASONING_FIELDS = ['reasoning_content', 'reasoning'] as const;

/** The reply is read leniently: an odd field is ignored, not a reason to discard a good reply. */
const replySchema = z.object({
  choices: z.array(
    z.object({
      message: z.looseObject({}),
      finish_reason: z.unknown().optional(),
    }),
  ),
  usage: z.unknown().optional(),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
    .join('');
}

/**
 * Provider `finish_reason` to the canonical one. Unknown or missing values follow the content, and
 * `tool_calls` with no call to run is a plain `stop` (the agent loop must never wait for a call).
 */
export function mapFinishReason(reason: unknown, hasToolCalls: boolean): FinishReason {
  switch (reason) {
    case 'tool_calls':
    case 'function_call':
    case 'stop':
      return hasToolCalls ? 'tool_calls' : 'stop';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'filtered';
    case 'error':
      return 'error';
    default:
      return hasToolCalls ? 'tool_calls' : 'stop';
  }
}

/** Usage as reported; a reply with none (or none usable) is marked `estimated` and the caller supplies numbers. */
export function chatUsage(usage: unknown): ModelUsage {
  if (!isRecord(usage)) return { input: 0, output: 0, cached: 0, estimated: true };
  const input = asCount(usage.prompt_tokens);
  const output = asCount(usage.completion_tokens) ?? 0;
  // A prompt count of 0 is not a real count (every request has a system prompt): estimate instead.
  if (input === undefined || input === 0) return { input: 0, output, cached: 0, estimated: true };
  const details = usage.prompt_tokens_details;
  const cached = isRecord(details) ? (asCount(details.cached_tokens) ?? 0) : 0;
  return { input, output, cached: Math.min(cached, input), estimated: false };
}

function reasoningItems(message: Record<string, unknown>): unknown[] {
  for (const field of REASONING_FIELDS) {
    const value = message[field];
    if (typeof value === 'string' && value !== '') return [{ type: 'reasoning_text', text: value }];
  }
  return [];
}

/** A complete 2xx reply body to the canonical response. Never copies the body into an error. */
export function parseChatCompletionsReply(text: string): Result<ModelResponse, ModelError> {
  if (text.trim() === '') {
    return err(modelError('provider_bad_output', 'The provider sent an empty reply'));
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err(modelError('provider_bad_output', 'The provider reply is not valid JSON'));
  }
  if (isRecord(json) && hasErrorPayload(json.error)) return err(errorInSuccessfulReply(text));
  const parsed = replySchema.safeParse(json);
  const choice = parsed.success ? parsed.data.choices[0] : undefined;
  if (!parsed.success || choice === undefined) {
    return err(
      modelError('provider_bad_output', 'The provider reply has no choices in the expected shape'),
    );
  }
  const message: Record<string, unknown> = choice.message;
  const rawCalls = Array.isArray(message.tool_calls) ? (message.tool_calls as unknown[]) : [];
  if (rawCalls.length > MAX_TOOL_CALLS_PER_REPLY) {
    return err(modelError('provider_bad_output', 'The provider reply has too many tool calls'));
  }
  // Servers that send no id get one that is unique across replies (a run keys results by id).
  const nonce = randomBytes(4).toString('hex');
  const toolCalls: CanonicalToolCall[] = rawCalls.map((raw, index) => {
    const call = isRecord(raw) ? raw : {};
    const fn = isRecord(call.function) ? call.function : {};
    return {
      id: typeof call.id === 'string' && call.id !== '' ? call.id : `call_${nonce}_${index}`,
      name: typeof fn.name === 'string' ? fn.name : '',
      arguments: parseToolArguments(fn.arguments),
    };
  });
  const refused =
    typeof message.refusal === 'string' && message.refusal !== '' && toolCalls.length === 0;
  const finish = refused ? 'filtered' : mapFinishReason(choice.finish_reason, toolCalls.length > 0);
  return ok({
    text: contentText(message.content),
    toolCalls,
    reasoning: reasoningItems(message),
    usage: chatUsage(parsed.data.usage),
    finish,
  });
}

/** A tool call being assembled from deltas. */
interface PendingCall {
  id: string;
  name: string;
  args: string;
  /** Some servers send the arguments as an object instead of text. */
  argsObject?: unknown;
}

/**
 * The state machine of a Chat Completions stream (one JSON chunk at a time). A chunk with an
 * `error` field fails the stream, even after the finish chunk, until the reply ends. The reply is
 * complete when it has a `finish_reason` or `[DONE]`. It ends (`end`) as soon as the finish chunk
 * and the usage have both arrived; a finish chunk with no usage yet waits for it, `[DONE]` or an
 * error for the driver's grace period (`awaitingTail`). A call is keyed by its `index` (or its `id`
 * when the server sends no index: a map lookup, so matching is linear); a new `id` on a known index
 * is a new call (some servers reuse 0). More than `MAX_TOOL_CALLS_PER_REPLY` calls fail the stream.
 */
export function createChatCompletionsReducer(): StreamReducer {
  let text = '';
  let reasoning = '';
  let reasoningField: string | undefined;
  let refusal = '';
  const calls: PendingCall[] = [];
  const byIndex = new Map<number, PendingCall>();
  const byId = new Map<string, PendingCall>();
  let finishReason: unknown;
  let sawFinish = false;
  let usage: unknown;

  /** Adds the delta to its call; an error when the reply would have too many calls. */
  function addToolCall(entry: unknown): ModelError | undefined {
    if (!isRecord(entry)) return undefined;
    const fn = isRecord(entry.function) ? entry.function : {};
    const id = typeof entry.id === 'string' && entry.id !== '' ? entry.id : undefined;
    const index = typeof entry.index === 'number' ? entry.index : undefined;
    const name = typeof fn.name === 'string' ? fn.name : '';
    const last = calls.at(-1);
    let call: PendingCall | undefined;
    if (index !== undefined) call = byIndex.get(index);
    else if (id !== undefined) call = byId.get(id);
    else if (last !== undefined && !(name !== '' && last.name !== '')) call = last;
    if (call !== undefined && id !== undefined && call.id !== '' && call.id !== id)
      call = undefined;
    if (call === undefined) {
      if (calls.length >= MAX_TOOL_CALLS_PER_REPLY) {
        return modelError('provider_bad_output', 'The provider stream has too many tool calls');
      }
      call = { id: '', name: '', args: '' };
      calls.push(call);
    }
    if (index !== undefined) byIndex.set(index, call);
    if (id !== undefined && call.id === '') call.id = id;
    if (id !== undefined) byId.set(id, call);
    // The name arrives whole in the first delta; the first one is kept, later ones (repeated, or a
    // second call that reuses the index and has no id) are never joined to it.
    if (name !== '' && call.name === '') call.name = name;
    if (typeof fn.arguments === 'string') call.args += fn.arguments;
    else if (isRecord(fn.arguments)) call.argsObject = fn.arguments;
    return undefined;
  }

  /** The finish chunk and the usage have both arrived: nothing more is needed (design 9.4). */
  const complete = (step: ReducerStep): ReducerStep =>
    sawFinish && usage !== undefined ? { ...step, end: true } : step;

  return {
    accept(payload, raw): ReducerStep {
      if (hasErrorPayload(payload.error)) return { error: errorInSuccessfulReply(raw) };
      if (isRecord(payload.usage)) usage = payload.usage;
      const choices: unknown[] = Array.isArray(payload.choices) ? payload.choices : [];
      const choice = choices.find((c) => isRecord(c) && (c.index === undefined || c.index === 0));
      if (!isRecord(choice)) return complete({});
      if (typeof choice.finish_reason === 'string' && choice.finish_reason !== '') {
        // OpenRouter and others end a failed reply with `finish_reason: "error"` (usually with an
        // `error` object too, handled above): a failure, never a `done`.
        if (choice.finish_reason === 'error') {
          return {
            error: modelError('provider_error', 'The provider ended the reply with an error'),
          };
        }
        finishReason = choice.finish_reason;
        sawFinish = true;
      }
      // A server that ignores `stream` and sends a whole message in one chunk is read the same way.
      const delta = isRecord(choice.delta)
        ? choice.delta
        : isRecord(choice.message)
          ? choice.message
          : {};
      for (const field of REASONING_FIELDS) {
        const piece = delta[field];
        if (typeof piece === 'string' && piece !== '' && (reasoningField ?? field) === field) {
          reasoningField = field;
          reasoning += piece;
        }
      }
      if (typeof delta.refusal === 'string') refusal += delta.refusal;
      if (Array.isArray(delta.tool_calls)) {
        for (const entry of delta.tool_calls as unknown[]) {
          const error = addToolCall(entry);
          if (error !== undefined) return { error };
        }
      }
      const piece = contentText(delta.content);
      if (piece === '') return complete({});
      text += piece;
      return complete({ delta: piece });
    },

    awaitingTail: () => sawFinish && usage === undefined,

    finish(marker): Result<ModelResponse, ModelError> {
      if (text === '' && reasoning === '' && refusal === '' && calls.length === 0 && !sawFinish) {
        return err(modelError('provider_bad_output', 'The provider stream has no content'));
      }
      if (!sawFinish && !marker) return err(truncatedStreamError());
      const nonce = randomBytes(4).toString('hex');
      const toolCalls: CanonicalToolCall[] = calls.map((call, index) => ({
        id: call.id !== '' ? call.id : `call_${nonce}_${index}`,
        name: call.name,
        arguments: parseToolArguments(
          call.args === '' && call.argsObject !== undefined ? call.argsObject : call.args,
        ),
      }));
      const refused = refusal !== '' && toolCalls.length === 0;
      return ok({
        text,
        toolCalls,
        reasoning: reasoning === '' ? [] : [{ type: 'reasoning_text', text: reasoning }],
        usage: chatUsage(usage),
        finish: refused ? 'filtered' : mapFinishReason(finishReason, toolCalls.length > 0),
      });
    },
  };
}

/** Reads a Chat Completions reply stream (SSE or NDJSON) as events. */
export function readChatCompletionsStream(
  input: StreamReaderInput,
): AsyncIterable<ModelStreamEvent> {
  return readFramedStream(input, {
    parseReply: parseChatCompletionsReply,
    createReducer: createChatCompletionsReducer,
  });
}

export const chatCompletionsAdapter: FormatAdapter = {
  format: 'chat_completions',
  defaultPath: CHAT_COMPLETIONS_PATH,
  effort: { bodyKey: 'reasoning_effort', mentions: ['reasoning_effort'] },
  schema: { bodyKey: 'response_format', mentions: SCHEMA_MENTIONS },
  buildBody: buildChatCompletionsBody,
  parseReply: parseChatCompletionsReply,
  readStream: readChatCompletionsStream,
};
