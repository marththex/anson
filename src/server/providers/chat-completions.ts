/**
 * The Chat Completions adapter (design 9.2, 9.3): canonical request to body (`request.ts`) and a
 * complete reply back to `ModelResponse`. Streaming replies are read by the parser of P3-08,
 * which plugs in as `readStream`. For this format `usage.input` is `prompt_tokens` unchanged:
 * `cached_tokens` is a subset of it and informational only (D4-L1).
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { err, ok, type Result } from '../../shared/index.js';
import { classifyHttpError, modelError, providerErrorText, type ModelError } from './errors.js';
import { buildChatCompletionsBody } from './request.js';
import type {
  CanonicalToolCall,
  FinishReason,
  FormatAdapter,
  ModelResponse,
  ModelUsage,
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

/** `"{...}"` parses; text that is not JSON stays as the raw string; no arguments at all is `{}`. */
export function parseToolArguments(raw: unknown): unknown {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === 'string') {
    if (raw.trim() === '') return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  // An object (some servers) is kept; anything else (a number, an array) becomes its JSON text.
  return isRecord(raw) ? raw : JSON.stringify(raw);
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

const AUTH_WORDING =
  /invalid[_ ]api[_ ]key|incorrect api key|authentication[_ ]error|unauthori[sz]ed/i;

/**
 * A 200 whose body is an error object: the provider failed, the status just did not say so. The
 * body goes through the HTTP error classifier (as a 400, or 401 for key wording) so context
 * overflow and credential problems keep their codes; the message is fixed and the prefix is
 * redacted. Callers must run this while the request's secrets are registered with `redact`.
 */
function errorInSuccessfulReply(body: string): ModelError {
  // Only the provider's error fields (a few KiB) are looked at, never the whole body.
  const text = providerErrorText(body);
  const classified = classifyHttpError(AUTH_WORDING.test(text) ? 401 : 400, text);
  const error = modelError(classified.code, 'The provider reported an error in a successful reply');
  if (classified.bodyPrefix !== undefined) error.bodyPrefix = classified.bodyPrefix;
  return error;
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
  if (isRecord(json) && json.error) return err(errorInSuccessfulReply(text));
  const parsed = replySchema.safeParse(json);
  const choice = parsed.success ? parsed.data.choices[0] : undefined;
  if (!parsed.success || choice === undefined) {
    return err(
      modelError('provider_bad_output', 'The provider reply has no choices in the expected shape'),
    );
  }
  const message: Record<string, unknown> = choice.message;
  const rawCalls = Array.isArray(message.tool_calls) ? (message.tool_calls as unknown[]) : [];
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

export const chatCompletionsAdapter: FormatAdapter = {
  format: 'chat_completions',
  defaultPath: CHAT_COMPLETIONS_PATH,
  effort: { bodyKey: 'reasoning_effort', mentions: ['reasoning_effort'] },
  buildBody: buildChatCompletionsBody,
  parseReply: parseChatCompletionsReply,
};
