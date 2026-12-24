/**
 * The Responses adapter (design 9.2, 9.3): canonical request to a Responses body and a complete
 * reply back to `ModelResponse`. Reasoning items are kept exactly as received (with their
 * `encrypted_content`) and placed back into `input` before the assistant output they came with, so
 * a tool loop never loses its chain of thought (REQ-PROV-06). Every call is stand-alone: the body
 * never carries `previous_response_id` or a conversation id (REQ-PROV-05), and `store` is `false`.
 * Streaming replies are read by `stream.ts` with the reducer below (`readStream`): the final
 * `ModelResponse` is built from the response object of the terminal event by
 * `parseResponsesObject`, so reasoning items keep their `encrypted_content` untouched and the
 * rules are those of a whole reply. For this format `usage.input` is `input_tokens` unchanged:
 * `cached_tokens` is a subset of it and informational only (D4-L1).
 */
import { randomBytes } from 'node:crypto';
import { err, ok, type Result } from '../../shared/index.js';
import {
  errorInSuccessfulReply,
  hasErrorPayload,
  modelError,
  WORD_END,
  type ModelError,
} from './errors.js';
import {
  readFramedStream,
  truncatedStreamError,
  type ReducerStep,
  type StreamReducer,
} from './stream.js';
import { SCHEMA_MENTIONS } from './schema.js';
import { MAX_TOOL_CALLS_PER_REPLY, argumentsText, parseToolArguments } from './tool-args.js';
import type {
  BodyOptions,
  CanonicalMessage,
  CanonicalToolCall,
  FinishReason,
  FormatAdapter,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ModelUsage,
  StreamReaderInput,
} from './types.js';

export const RESPONSES_PATH = '/responses';

/** The API refuses a `max_output_tokens` below 16; a smaller limit (a probe's 1) is raised to it. */
export const MIN_OUTPUT_TOKENS = 16;

/**
 * Wording that names the effort field (and the reasoning `include` that goes with it) in a 4xx.
 * Kept to phrases that name the request field: a pass-back error such as "Item 'rs_1' of type
 * 'reasoning' was provided without its required following item" or "Invalid
 * 'input[2].encrypted_content'" is about the input, and retrying without the effort would not fix
 * it but would wrongly remember the tier as unable to take the field (D4-L2).
 */
export const EFFORT_MENTIONS: readonly string[] = [
  'reasoning.effort',
  'reasoning_effort',
  'reasoning.encrypted_content',
  'encrypted content is not supported',
  `parameter: 'reasoning'`,
  'parameter: "reasoning"',
  `parameter: reasoning${WORD_END}`,
  `parameter 'reasoning'`,
  'parameter "reasoning"',
  `argument supplied: reasoning${WORD_END}`,
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

// ---------------------------------------------------------------------------------------------
// Body
// ---------------------------------------------------------------------------------------------

/**
 * Reasoning items that can be sent back. With `store:false` the server keeps nothing, so an item
 * without its `encrypted_content` (a provider that does not return it, or a call made with effort
 * `none`) would point at state that does not exist and be refused; such items, and items from
 * another format (Chat Completions reasoning text), are left out. The items that qualify are sent
 * as received, object for object.
 */
function passbackItems(items: unknown): unknown[] {
  // History is rebuilt from stored JSON: anything that is not a list holds nothing to send.
  if (!Array.isArray(items)) return [];
  return items.filter(
    (item) =>
      isRecord(item) &&
      item.type === 'reasoning' &&
      typeof item.encrypted_content === 'string' &&
      item.encrypted_content !== '',
  );
}

/**
 * One canonical message as input items. An assistant turn is its reasoning items, its text, and
 * then one `function_call` per call: the order of the `output` it came from, which the API needs
 * (a reasoning item must be followed by the item it led to).
 */
function inputItems(message: CanonicalMessage): unknown[] {
  switch (message.role) {
    case 'user':
      return [{ role: 'user', content: message.content }];
    case 'tool':
      return [{ type: 'function_call_output', call_id: message.callId, output: message.content }];
    case 'assistant': {
      const items: unknown[] = [];
      if (message.text !== '') items.push({ role: 'assistant', content: message.text });
      for (const call of message.toolCalls ?? []) {
        items.push({
          type: 'function_call',
          call_id: call.id,
          name: call.name,
          arguments: argumentsText(call),
        });
      }
      // A reasoning item must be followed by the item it led to: a turn with no text and no call
      // (a reply cut off while still reasoning) sends none, or the API refuses the request.
      return items.length === 0 ? items : [...passbackItems(message.reasoning), ...items];
    }
  }
}

/**
 * Will the model reason once `omit_fields` and `extra_body` are applied? `include` is only sent
 * then: a provider that removes `reasoning` (omit) or replaces it with an object that has no effort
 * or effort `none` (extra_body) gets no encrypted-reasoning request it may refuse.
 */
function reasoningStaysOn(request: ModelRequest, options: BodyOptions): boolean {
  if (request.reasoningEffort === 'none') return false;
  if (options.omitFields?.includes('reasoning') === true) return false;
  const extra = options.extraBody?.reasoning;
  if (extra === undefined) return true;
  return isRecord(extra) && extra.effort !== undefined && extra.effort !== 'none';
}

/**
 * Step 1 of design 9.3 for Responses: `model`, `instructions` (the system prompt), `input`, `tools`,
 * `text.format`, `reasoning.effort`, `max_output_tokens`, `store:false`, `include` (encrypted
 * reasoning, when reasoning is on), `prompt_cache_key` (this format only; the caller builds it) and
 * `stream`. The messages become the input in their order, so the blocks that must come first (the
 * team-notes and volatile blocks, role `user`) are the first user messages of the request.
 */
export function buildResponsesBody(
  request: ModelRequest,
  options: BodyOptions,
): Result<Record<string, unknown>, ModelError> {
  if (request.system.trim() === '') {
    return err(modelError('provider_error', 'The request has no system instructions.'));
  }
  const body: Record<string, unknown> = {
    model: options.model,
    instructions: request.system,
    input: request.messages.flatMap(inputItems),
  };
  const tools = request.tools ?? [];
  if (tools.length > 0) {
    // `strict: false` says so explicitly: this API treats a function tool as strict unless told
    // otherwise, and tool schemas here are not converted to the strict subset.
    body.tools = tools.map((tool) => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: false,
    }));
  }
  if (request.responseSchema !== undefined) {
    body.text = {
      format: {
        type: 'json_schema',
        name: request.responseSchema.name,
        schema: request.responseSchema.schema,
        strict: true,
      },
    };
  }
  body.max_output_tokens = Math.max(MIN_OUTPUT_TOKENS, request.maxOutputTokens);
  body.store = false;
  // `extra_body` is merged over the body one level deep, so a `reasoning` object in it (for example
  // `{"summary":"auto"}`) replaces this whole object, effort included (design 9.3: settings win).
  if (options.sendReasoningEffort) {
    body.reasoning = { effort: request.reasoningEffort };
    // Encrypted reasoning only makes sense when the model reasons. After the effort fallback (the
    // provider rejected the field, so the model is not a reasoning model) it is left out too.
    if (reasoningStaysOn(request, options)) body.include = ['reasoning.encrypted_content'];
  }
  if (request.cacheKey !== undefined && request.cacheKey !== '') {
    body.prompt_cache_key = request.cacheKey;
  }
  if (options.stream) body.stream = true;
  return ok(body);
}

// ---------------------------------------------------------------------------------------------
// Reply
// ---------------------------------------------------------------------------------------------

/** Usage as reported; a reply with none (or none usable) is marked `estimated` and the caller supplies numbers. */
export function responsesUsage(usage: unknown): ModelUsage {
  if (!isRecord(usage)) return { input: 0, output: 0, cached: 0, estimated: true };
  const input = asCount(usage.input_tokens);
  const output = asCount(usage.output_tokens) ?? 0;
  // A prompt count of 0 is not a real count (every request has instructions): estimate instead.
  if (input === undefined || input === 0) return { input: 0, output, cached: 0, estimated: true };
  const details = usage.input_tokens_details;
  const cached = isRecord(details) ? (asCount(details.cached_tokens) ?? 0) : 0;
  return { input, output, cached: Math.min(cached, input), estimated: false };
}

/**
 * `status` and `incomplete_details.reason` to the canonical finish reason. A cut-off reply is
 * `length` for `max_output_tokens`, `filtered` for `content_filter`, and `error` for anything else.
 * A finished or unknown status follows the content: `tool_calls` only when there is a call to run.
 */
export function mapResponsesFinish(
  status: unknown,
  incompleteReason: unknown,
  hasToolCalls: boolean,
): FinishReason {
  if (status === 'incomplete') {
    if (incompleteReason === 'max_output_tokens') return 'length';
    if (incompleteReason === 'content_filter') return 'filtered';
    return 'error';
  }
  return hasToolCalls ? 'tool_calls' : 'stop';
}

interface ReplyContent {
  text: string;
  refused: boolean;
}

/** Joins the `output_text` parts of a message item; a refusal part counts as a refusal, not as text. */
function messageContent(item: Record<string, unknown>): ReplyContent {
  const content = item.content;
  if (typeof content === 'string') return { text: content, refused: false };
  if (!Array.isArray(content)) return { text: '', refused: false };
  let text = '';
  let refused = false;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === 'refusal') refused = true;
    else if (typeof part.text === 'string') text += part.text;
  }
  return { text, refused };
}

/** A complete 2xx reply body to the canonical response. Never copies the body into an error. */
export function parseResponsesReply(text: string): Result<ModelResponse, ModelError> {
  if (text.trim() === '') {
    return err(modelError('provider_bad_output', 'The provider sent an empty reply'));
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return err(modelError('provider_bad_output', 'The provider reply is not valid JSON'));
  }
  return parseResponsesObject(json, text);
}

/**
 * A response object (the body of a whole reply, or the `response` of a final stream event) to the
 * canonical response. `raw` is the text it came from, read only for an error in a 200 (the
 * provider's error fields, classified and redacted); callers must hold the request's secrets
 * registered with `redact`. Never copies either into an error.
 */
export function parseResponsesObject(
  json: unknown,
  raw: string,
): Result<ModelResponse, ModelError> {
  if (!isRecord(json)) {
    return err(
      modelError('provider_bad_output', 'The provider reply is not in the expected shape'),
    );
  }
  // A 200 that carries an error object, or a response that says it failed.
  if (json.status === 'failed' || hasErrorPayload(json.error)) {
    return err(errorInSuccessfulReply(raw));
  }
  if (json.status === 'cancelled') {
    return err(modelError('provider_error', 'The provider cancelled the response'));
  }
  if (json.status === 'queued' || json.status === 'in_progress') {
    return err(modelError('provider_bad_output', 'The provider reply is not finished'));
  }
  if (!Array.isArray(json.output)) {
    return err(
      modelError('provider_bad_output', 'The provider reply has no output in the expected shape'),
    );
  }
  if (json.output.length > MAX_TOOL_CALLS_PER_REPLY) {
    return err(modelError('provider_bad_output', 'The provider reply has too many output items'));
  }
  let replyText = '';
  let refusal = false;
  const reasoning: unknown[] = [];
  const toolCalls: CanonicalToolCall[] = [];
  // Servers that send no call id get one that is unique across replies (a run keys results by id).
  const nonce = randomBytes(4).toString('hex');
  for (const item of json.output as unknown[]) {
    if (!isRecord(item)) continue;
    if (item.type === 'message') {
      const content = messageContent(item);
      replyText += content.text;
      refusal ||= content.refused;
    } else if (item.type === 'function_call') {
      const callId =
        typeof item.call_id === 'string' && item.call_id !== ''
          ? item.call_id
          : typeof item.id === 'string' && item.id !== ''
            ? item.id
            : `call_${nonce}_${toolCalls.length}`;
      toolCalls.push({
        id: callId,
        name: typeof item.name === 'string' ? item.name : '',
        arguments: parseToolArguments(item.arguments),
      });
    } else if (item.type === 'reasoning') {
      // Kept exactly as received: the next call of the loop sends it back.
      reasoning.push(item);
    }
  }
  const details = isRecord(json.incomplete_details) ? json.incomplete_details : {};
  const refused = refusal && toolCalls.length === 0 && replyText === '';
  const finish = refused
    ? 'filtered'
    : mapResponsesFinish(json.status, details.reason, toolCalls.length > 0);
  return ok({
    text: replyText,
    toolCalls,
    reasoning,
    usage: responsesUsage(json.usage),
    finish,
  });
}

/** The error of a `response.failed` event or a failed response: its `error` object, classified and redacted. */
function failedResponseError(response: unknown): ModelError {
  const error = isRecord(response) ? response.error : undefined;
  return errorInSuccessfulReply(JSON.stringify({ error: hasErrorPayload(error) ? error : null }));
}

/** An output item announced by `response.output_item.added`, with the argument deltas buffered for it. */
interface OpenItem {
  index: number;
  item: Record<string, unknown>;
  args: string;
}

/**
 * The state machine of a Responses stream (one typed event at a time; the type comes from the
 * payload, or from the SSE `event:` name when the payload has none). Text deltas are shown at
 * once; argument deltas are buffered. The final response is the `response` object of
 * `response.completed` or `response.incomplete`, read by `parseResponsesObject` (design 9.4: no
 * re-stringify). Servers that send that object with an empty `output` get it rebuilt from the
 * `response.output_item.done` items, and a stream that ends with no terminal event but with every
 * announced item done counts as completed (a payload that is complete). An `error` event or a
 * failed response is a failure. `response.completed` and `response.incomplete` end the stream at
 * once (`end`): nothing after them is read.
 */
export function createResponsesReducer(): StreamReducer {
  let finalResponse: Record<string, unknown> | undefined;
  let finalRaw = '';
  const open = new Map<string, OpenItem>();
  const done = new Map<number, unknown>();
  let sawEvent = false;
  let announced = 0;
  let streamedText = '';

  /** More distinct items than `MAX_TOOL_CALLS_PER_REPLY` (the same cap as Chat tool calls). */
  const tooManyItems = (): boolean => open.size + done.size > MAX_TOOL_CALLS_PER_REPLY;
  const tooManyItemsError = (): ModelError =>
    modelError('provider_bad_output', 'The provider stream has too many output items');
  let lastKey: string | undefined;
  let anonymous = 0;
  /**
   * Events name an item by `item_id`, or carry the item itself (`added`, `done`), else by
   * `output_index`. With none of these an announced item gets a counter key and later events
   * (deltas, done) belong to the item announced last.
   */
  const keyOf = (payload: Record<string, unknown>, announcing = false): string => {
    const item = isRecord(payload.item) ? payload.item : undefined;
    const id = typeof payload.item_id === 'string' ? payload.item_id : item?.id;
    let key: string;
    if (typeof id === 'string' && id !== '') key = id;
    else if (typeof payload.output_index === 'number') key = `#${payload.output_index}`;
    else if (announcing || lastKey === undefined) key = `anon${anonymous++}`;
    else key = lastKey;
    if (announcing) lastKey = key;
    return key;
  };

  /** The output items seen done (or finished from their deltas), in order. */
  function collectedItems(): unknown[] {
    const items = new Map(done);
    for (const entry of open.values()) {
      if (items.has(entry.index) || entry.item.type !== 'function_call') continue;
      items.set(entry.index, { ...entry.item, arguments: entry.args || entry.item.arguments });
    }
    const ordered = [...items.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item);
    // Text that came as deltas but never as a finished message item: keep it before the calls.
    const hasMessage = ordered.some((item) => isRecord(item) && item.type === 'message');
    if (streamedText !== '' && !hasMessage) {
      const at = ordered.findIndex((item) => isRecord(item) && item.type === 'function_call');
      const message = { type: 'message', content: [{ type: 'output_text', text: streamedText }] };
      ordered.splice(at === -1 ? ordered.length : at, 0, message);
    }
    return ordered;
  }

  return {
    accept(payload, raw, name): ReducerStep {
      const type = typeof payload.type === 'string' ? payload.type : (name ?? '');
      sawEvent = true;
      switch (type) {
        case 'response.output_text.delta':
          if (typeof payload.delta !== 'string') return {};
          streamedText += payload.delta;
          return { delta: payload.delta };
        case 'response.output_item.added': {
          if (!isRecord(payload.item)) return {};
          const index = typeof payload.output_index === 'number' ? payload.output_index : announced;
          announced++;
          open.set(keyOf(payload, true), { index, item: payload.item, args: '' });
          return tooManyItems() ? { error: tooManyItemsError() } : {};
        }
        case 'response.function_call_arguments.delta': {
          const entry = open.get(keyOf(payload));
          if (entry !== undefined && typeof payload.delta === 'string') entry.args += payload.delta;
          return {};
        }
        case 'response.function_call_arguments.done': {
          const entry = open.get(keyOf(payload));
          if (entry !== undefined && typeof payload.arguments === 'string') {
            entry.args = payload.arguments;
          }
          return {};
        }
        case 'response.output_item.done': {
          if (!isRecord(payload.item)) return {};
          const key = keyOf(payload);
          const entry = open.get(key);
          const index =
            typeof payload.output_index === 'number'
              ? payload.output_index
              : (entry?.index ?? done.size);
          done.set(index, payload.item);
          open.delete(key);
          return tooManyItems() ? { error: tooManyItemsError() } : {};
        }
        case 'response.completed':
        case 'response.incomplete': {
          if (!isRecord(payload.response)) return {};
          if (hasErrorPayload(payload.response.error)) {
            return { error: failedResponseError(payload.response) };
          }
          finalResponse = payload.response;
          finalRaw = raw;
          // The last event of a Responses stream: a provider may keep the connection open after it.
          return { end: true };
        }
        case 'response.failed':
          return { error: failedResponseError(payload.response) };
        case 'error':
          return { error: errorInSuccessfulReply(raw) };
        default:
          // A server that sends a whole response object (no `type`), or a bare `{error}` chunk.
          if (type === '' && Array.isArray(payload.output)) {
            finalResponse = payload;
            finalRaw = raw;
            return { end: true };
          } else if (hasErrorPayload(payload.error)) {
            return { error: errorInSuccessfulReply(raw) };
          }
          return {};
      }
    },

    finish(): Result<ModelResponse, ModelError> {
      if (finalResponse !== undefined) {
        const output = finalResponse.output;
        const rebuilt = collectedItems();
        const response =
          Array.isArray(output) && output.length > 0
            ? finalResponse
            : { ...finalResponse, output: rebuilt };
        return parseResponsesObject(response, finalRaw);
      }
      if (!sawEvent) {
        return err(modelError('provider_bad_output', 'The provider stream has no content'));
      }
      if (open.size > 0 || done.size === 0) return err(truncatedStreamError());
      return parseResponsesObject({ status: 'completed', output: collectedItems() }, '');
    },
  };
}

/** Reads a Responses reply stream (SSE or NDJSON of the same events) as events. */
export function readResponsesStream(input: StreamReaderInput): AsyncIterable<ModelStreamEvent> {
  return readFramedStream(input, {
    parseReply: parseResponsesReply,
    createReducer: createResponsesReducer,
  });
}

export const responsesAdapter: FormatAdapter = {
  format: 'responses',
  defaultPath: RESPONSES_PATH,
  effort: { bodyKey: 'reasoning', mentions: EFFORT_MENTIONS },
  schema: { bodyKey: 'text', mentions: [...SCHEMA_MENTIONS, 'text.format'] },
  buildBody: buildResponsesBody,
  parseReply: parseResponsesReply,
  readStream: readResponsesStream,
};
