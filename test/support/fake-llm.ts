/**
 * Fake model server for tests (P3-02). Test infrastructure only: it never contacts a real provider.
 *
 * Formats (paths with or without a `/v1` prefix):
 * - `POST /v1/chat/completions`  Chat Completions: JSON, SSE (`data:` chunks and `[DONE]`) or NDJSON.
 * - `POST /v1/responses`         Responses: JSON, SSE with typed events, or NDJSON of the same events.
 *   Reasoning items carry `encrypted_content` when the request includes `reasoning.encrypted_content`.
 * - `POST /api/chat`             Ollama native chat (NDJSON by default, `stream: false` for JSON).
 *
 * Usage:
 * ```ts
 * const fake = await startFakeLlm({ scripts: [{ match: { lastUser: /hello/ }, reply: { text: 'hi' } }] });
 * // point a provider at fake.baseUrl (`http://127.0.0.1:PORT/v1`)
 * expect(fake.requests[0].body).toMatchObject({ model: 'm' });
 * await fake.stop();
 * ```
 *
 * Token counting: `countTokens(text)` defaults to `ceil(chars / 4)` over `RecordedRequest.promptText`.
 * It is deliberately simple and unrelated to the estimator of P3-03; pass your own counter to change it.
 *
 * Ollama mimic: with `window` set, a prompt of more than `window` tokens is silently "truncated"
 * (the reply is produced as usual) and the reply reports `prompt_tokens = floor(window / 2) + 2`
 * (D4-M1: 8,194 for 16,384; 4,098 for 8,192; 2,050 for 4,096). A prompt within the window reports
 * the real count.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import { defaultErrorType, matchesRequest } from './fake-llm-scripts.js';
import type {
  FakeLlmFormat,
  FakeLlmFraming,
  FakeLlmStreamError,
  FakeLlmReply,
  FakeLlmReasoning,
  FakeLlmScript,
  FakeLlmStreamMode,
  RecordedRequest,
} from './fake-llm-scripts.js';

export * from './fake-llm-scripts.js';

export interface FakeLlmOptions {
  /** Port to bind on 127.0.0.1. Default 0: a free port. */
  port?: number;
  scripts?: FakeLlmScript[];
  /** Ollama mimic: the context window in tokens. Default: no truncation. */
  window?: number;
  /** Token counter for prompts and replies. Default `defaultCountTokens` (chars / 4, rounded up). */
  countTokens?: (text: string) => number;
  /** Model name echoed in replies when the request has none. Default `fake-model`. */
  model?: string;
  /** Ids listed by `GET /v1/models`. Default: the `model` option. */
  models?: string[];
  /** Largest request body accepted, in bytes; a bigger one gets 413. Default 10 MB. */
  maxBodyBytes?: number;
  /** Remote control for e2e specs that run in another process (P3-38): serves `PUT /__fake/scripts`
   * (body `{scripts}`, JSON only: matchers take substrings, never RegExp or functions), `POST /__fake/reset`,
   * `POST /__fake/send-slot` (a shared chat-message budget) and `GET /__fake/requests` on the same loopback port. Default false. */
  control?: boolean;
  /** Debug hook: called with the byte length of every stream-frame write (pieces, when `framing.splitWrites` is set). */
  onWrite?: (bytes: number) => void;
}

export interface FakeLlm {
  /** The origin, `http://127.0.0.1:PORT`, WITHOUT `/v1`. Use `baseUrl` as a provider base URL. */
  url: string;
  /** `url` + `/v1`: the base URL to configure as an OpenAI-compatible provider. (The e2e READY key
   * `fakeLlmUrl` carries this value.) */
  baseUrl: string;
  port: number;
  /** Every request received, in order. The array is live: it grows as requests arrive. */
  readonly requests: RecordedRequest[];
  /** The requests no script matched (they also appear in `requests` with `matched: false`). A test that
   * expects one empties the array (`unmatched.length = 0`) so that `assertNoUnmatched()` passes. */
  readonly unmatched: RecordedRequest[];
  /** Throws an Error listing every unmatched request. Call it in `afterEach` so a missing script fails
   * the test even when the client swallowed the error reply. */
  assertNoUnmatched(): void;
  /** Replaces all scripts and resets their use counts. Scripts are tried in array order: first match wins. */
  setScripts(scripts: FakeLlmScript[]): void;
  /** Appends a script (the last one tried, so it cannot override an earlier catch-all), or puts it first
   * with `{ first: true }`. */
  addScript(script: FakeLlmScript, options?: { first?: boolean }): void;
  /** Changes the Ollama-mimic window (undefined turns truncation off). */
  setWindow(window: number | undefined): void;
  /** Clears the recorded requests and the unmatched list, and restarts the scripts' use counts. Scripts and
   * the window are kept. Request indexes restart at 0, so generated ids (`call_0_0`, `chatcmpl_fake_0`)
   * repeat after a reset. */
  reset(): void;
  /** Closes the server, destroys open sockets, cancels pending delays. Safe to call twice. */
  stop(): Promise<void>;
}

export function defaultCountTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** The prompt tokens reported when the prompt exceeds the window (D4-M1). */
export function ollamaReportedPromptTokens(window: number): number {
  return Math.floor(window / 2) + 2;
}

interface Frame {
  /** SSE `event:` name. */
  event?: string;
  data: unknown;
}

const DONE = '[DONE]';

interface ResolvedToolCall {
  id: string;
  name: string;
  args: string;
}

interface ResolvedReasoning {
  id: string;
  text: string;
  encrypted: string | undefined;
}

interface Resolved {
  id: string;
  model: string;
  created: number;
  text: string;
  toolCalls: ResolvedToolCall[];
  reasoning: ResolvedReasoning[];
  reasoningField: 'reasoning_content' | 'reasoning';
  finish: 'stop' | 'tool_calls' | 'length' | 'filtered';
  prompt: number;
  completion: number;
  cached: number;
  reasoningTokens: number;
  chunkSize: number;
  includeUsage: boolean;
  omitUsage: boolean;
  toolCallStyle: 'incremental' | 'single';
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (isRecord(p) && typeof p.text === 'string' ? p.text : ''))
      .filter((t) => t !== '')
      .join('\n');
  }
  return '';
}

interface Entry {
  kind: 'user' | 'tool' | 'other';
  text: string;
}

function chatEntries(messages: unknown): Entry[] {
  const entries: Entry[] = [];
  if (!Array.isArray(messages)) return entries;
  for (const m of messages) {
    if (!isRecord(m)) continue;
    const text = contentText(m.content);
    if (m.role === 'user') entries.push({ kind: 'user', text });
    else if (m.role === 'tool') entries.push({ kind: 'tool', text });
    else entries.push({ kind: 'other', text });
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const fn = isRecord(tc) && isRecord(tc.function) ? tc.function : undefined;
        if (fn) {
          const args =
            typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments);
          entries.push({ kind: 'other', text: `${String(fn.name)} ${args}` });
        }
      }
    }
  }
  return entries;
}

function responsesEntries(body: Record<string, unknown>): Entry[] {
  const entries: Entry[] = [];
  if (typeof body.instructions === 'string') {
    entries.push({ kind: 'other', text: body.instructions });
  }
  const input = body.input;
  if (typeof input === 'string') {
    entries.push({ kind: 'user', text: input });
    return entries;
  }
  if (!Array.isArray(input)) return entries;
  for (const item of input) {
    if (!isRecord(item)) continue;
    if (item.type === 'function_call_output') {
      const out = typeof item.output === 'string' ? item.output : JSON.stringify(item.output);
      entries.push({ kind: 'tool', text: out });
    } else if (item.type === 'function_call') {
      entries.push({ kind: 'other', text: `${String(item.name)} ${String(item.arguments)}` });
    } else if (item.type === 'reasoning') {
      continue;
    } else {
      const text = contentText(item.content);
      entries.push({ kind: item.role === 'user' ? 'user' : 'other', text });
    }
  }
  return entries;
}

interface Analysis {
  stream: boolean;
  model: string | undefined;
  lastUser: string;
  toolResults: string[];
  promptText: string;
  toolNames: string[];
  responseSchema: unknown;
  includesEncryptedReasoning: boolean;
}

function analyze(format: FakeLlmFormat, parsed: unknown): Analysis {
  const body = isRecord(parsed) ? parsed : {};
  const entries = format === 'responses' ? responsesEntries(body) : chatEntries(body.messages);
  let lastUserIdx = -1;
  entries.forEach((e, i) => {
    if (e.kind === 'user') lastUserIdx = i;
  });
  const toolResults = entries
    .slice(lastUserIdx + 1)
    .filter((e) => e.kind === 'tool')
    .map((e) => e.text);
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const toolNames: string[] = [];
  for (const t of tools) {
    if (!isRecord(t)) continue;
    const name = isRecord(t.function) ? t.function.name : t.name;
    if (typeof name === 'string') toolNames.push(name);
  }
  let responseSchema: unknown;
  if (format === 'responses') {
    const text = isRecord(body.text) ? body.text : undefined;
    const fmt = text && isRecord(text.format) ? text.format : undefined;
    if (fmt && fmt.type === 'json_schema') responseSchema = fmt.schema;
  } else if (format === 'chat_completions') {
    const rf = isRecord(body.response_format) ? body.response_format : undefined;
    if (rf && rf.type === 'json_schema' && isRecord(rf.json_schema)) {
      responseSchema = rf.json_schema.schema;
    }
  } else if (isRecord(body.format)) {
    responseSchema = body.format;
  }
  const parts = entries.map((e) => e.text).filter((t) => t !== '');
  if (tools.length > 0) parts.push(JSON.stringify(tools));
  if (responseSchema !== undefined) parts.push(JSON.stringify(responseSchema));
  const stream = format === 'ollama_chat' ? body.stream !== false : body.stream === true;
  return {
    stream,
    model: typeof body.model === 'string' ? body.model : undefined,
    lastUser: lastUserIdx >= 0 ? (entries[lastUserIdx]?.text ?? '') : '',
    toolResults,
    promptText: parts.join('\n'),
    toolNames,
    responseSchema,
    includesEncryptedReasoning:
      Array.isArray(body.include) && body.include.includes('reasoning.encrypted_content'),
  };
}

function formatForPath(pathname: string): FakeLlmFormat | undefined {
  const p = pathname.replace(/^\/v1(?=\/)/, '');
  if (p === '/chat/completions') return 'chat_completions';
  if (p === '/responses') return 'responses';
  if (p === '/api/chat') return 'ollama_chat';
  return undefined;
}

function chunkString(text: string, size: number): string[] {
  const n = Math.max(1, Math.floor(size));
  const out: string[] = [];
  for (let i = 0; i < text.length; i += n) out.push(text.slice(i, i + n));
  return out;
}

function serializeToolArgs(args: unknown): string {
  return typeof args === 'string' ? args : JSON.stringify(args ?? {});
}

function stringifyReplyText(reply: FakeLlmReply): string {
  if (reply.json !== undefined) return JSON.stringify(reply.json);
  return reply.text ?? '';
}

// ---- frame builders -------------------------------------------------------------------------

function chatUsage(r: Resolved): Record<string, unknown> {
  return {
    prompt_tokens: r.prompt,
    completion_tokens: r.completion,
    total_tokens: r.prompt + r.completion,
    prompt_tokens_details: { cached_tokens: r.cached },
    completion_tokens_details: { reasoning_tokens: r.reasoningTokens },
  };
}

function chatFinish(r: Resolved): string {
  return r.finish === 'filtered' ? 'content_filter' : r.finish;
}

function reasoningText(r: Resolved): string {
  return r.reasoning
    .map((x) => x.text)
    .filter((t) => t !== '')
    .join('\n');
}

function chatBody(r: Resolved): unknown {
  const message: Record<string, unknown> = { role: 'assistant', content: r.text };
  const thinking = reasoningText(r);
  if (thinking !== '') message[r.reasoningField] = thinking;
  if (r.toolCalls.length > 0) {
    message.content = r.text === '' ? null : r.text;
    message.tool_calls = r.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: tc.args },
    }));
  }
  return {
    id: r.id,
    object: 'chat.completion',
    created: r.created,
    model: r.model,
    choices: [{ index: 0, message, finish_reason: chatFinish(r) }],
    ...(r.omitUsage ? {} : { usage: chatUsage(r) }),
  };
}

function chatFrames(r: Resolved): Frame[] {
  const base = { id: r.id, object: 'chat.completion.chunk', created: r.created, model: r.model };
  // With include_usage, real servers put `usage: null` on every chunk but the last.
  const nullUsage = r.includeUsage ? { usage: null } : {};
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): Frame => ({
    data: { ...base, choices: [{ index: 0, delta, finish_reason: finish }], ...nullUsage },
  });
  const frames: Frame[] = [chunk({ role: 'assistant', content: '' })];
  for (const rs of r.reasoning) {
    for (const piece of chunkString(rs.text, r.chunkSize)) {
      frames.push(chunk({ [r.reasoningField]: piece }));
    }
  }
  for (const piece of chunkString(r.text, r.chunkSize)) frames.push(chunk({ content: piece }));
  r.toolCalls.forEach((tc, index) => {
    if (r.toolCallStyle === 'single') {
      frames.push(
        chunk({
          tool_calls: [
            { index, id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args } },
          ],
        }),
      );
      return;
    }
    frames.push(
      chunk({
        tool_calls: [
          { index, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } },
        ],
      }),
    );
    for (const piece of chunkString(tc.args, r.chunkSize)) {
      frames.push(chunk({ tool_calls: [{ index, function: { arguments: piece } }] }));
    }
  });
  frames.push(chunk({}, chatFinish(r)));
  if (r.includeUsage && !r.omitUsage)
    frames.push({ data: { ...base, choices: [], usage: chatUsage(r) } });
  return frames;
}

function responsesUsage(r: Resolved): Record<string, unknown> {
  return {
    input_tokens: r.prompt,
    output_tokens: r.completion,
    total_tokens: r.prompt + r.completion,
    input_tokens_details: { cached_tokens: r.cached },
    output_tokens_details: { reasoning_tokens: r.reasoningTokens },
  };
}

/** Output items. A message item exists when there is text, or when the reply has no tool calls and is
 * either empty or finished normally (a reasoning-only reply cut short by length or the filter has no
 * empty message item, as on the real API; one that finished with stop has one). */
function responsesItems(r: Resolved, includeEncrypted: boolean): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = r.reasoning.map((rs) => ({
    type: 'reasoning',
    id: rs.id,
    summary: rs.text === '' ? [] : [{ type: 'summary_text', text: rs.text }],
    ...(includeEncrypted ? { encrypted_content: rs.encrypted } : {}),
  }));
  const cutShort = r.finish === 'length' || r.finish === 'filtered';
  if (r.text !== '' || (r.toolCalls.length === 0 && (r.reasoning.length === 0 || !cutShort))) {
    items.push({
      type: 'message',
      id: `msg_${r.id}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: r.text, annotations: [] }],
    });
  }
  for (const tc of r.toolCalls) {
    items.push({
      type: 'function_call',
      id: `fc_${tc.id}`,
      call_id: tc.id,
      name: tc.name,
      arguments: tc.args,
      status: 'completed',
    });
  }
  return items;
}

type ResponsesStatus = 'in_progress' | 'completed' | 'incomplete' | 'failed';

function finalStatus(r: Resolved): 'completed' | 'incomplete' {
  return r.finish === 'length' || r.finish === 'filtered' ? 'incomplete' : 'completed';
}

function responsesEnvelope(
  r: Resolved,
  output: unknown[],
  status: ResponsesStatus,
  error?: { code: string; message: string },
): Record<string, unknown> {
  const reason = r.finish === 'filtered' ? 'content_filter' : 'max_output_tokens';
  return {
    id: r.id,
    object: 'response',
    created_at: r.created,
    status,
    model: r.model,
    output,
    error: error ?? null,
    incomplete_details: status === 'incomplete' ? { reason } : null,
    ...(status === 'in_progress' || status === 'failed' || r.omitUsage
      ? {}
      : { usage: responsesUsage(r) }),
  };
}

function responsesBody(r: Resolved, includeEncrypted: boolean): unknown {
  return responsesEnvelope(r, responsesItems(r, includeEncrypted), finalStatus(r));
}

function responsesFrames(r: Resolved, includeEncrypted: boolean): Frame[] {
  const frames: Frame[] = [];
  let seq = 0;
  const push = (type: string, data: Record<string, unknown>): void => {
    frames.push({ event: type, data: { type, ...data, sequence_number: seq++ } });
  };
  push('response.created', { response: responsesEnvelope(r, [], 'in_progress') });
  push('response.in_progress', { response: responsesEnvelope(r, [], 'in_progress') });
  const items = responsesItems(r, includeEncrypted);
  items.forEach((item, output_index) => {
    if (item.type === 'reasoning') {
      const rs = r.reasoning[output_index];
      if (!rs) return;
      // `encrypted_content` is only on output_item.done and the final response, never on `added`.
      push('response.output_item.added', {
        output_index,
        item: { type: 'reasoning', id: rs.id, summary: [] },
      });
      if (rs.text !== '') {
        push('response.reasoning_summary_part.added', {
          output_index,
          item_id: rs.id,
          summary_index: 0,
          part: { type: 'summary_text', text: '' },
        });
        for (const delta of chunkString(rs.text, r.chunkSize)) {
          push('response.reasoning_summary_text.delta', {
            output_index,
            item_id: rs.id,
            summary_index: 0,
            delta,
          });
        }
        push('response.reasoning_summary_text.done', {
          output_index,
          item_id: rs.id,
          summary_index: 0,
          text: rs.text,
        });
      }
      push('response.output_item.done', { output_index, item });
    } else if (item.type === 'message') {
      const itemId = String(item.id);
      push('response.output_item.added', {
        output_index,
        item: { ...item, status: 'in_progress', content: [] },
      });
      const part = { type: 'output_text', text: '', annotations: [] };
      push('response.content_part.added', {
        output_index,
        item_id: itemId,
        content_index: 0,
        part,
      });
      for (const delta of chunkString(r.text, r.chunkSize)) {
        push('response.output_text.delta', {
          output_index,
          item_id: itemId,
          content_index: 0,
          delta,
        });
      }
      push('response.output_text.done', {
        output_index,
        item_id: itemId,
        content_index: 0,
        text: r.text,
      });
      push('response.content_part.done', {
        output_index,
        item_id: itemId,
        content_index: 0,
        part: { ...part, text: r.text },
      });
      push('response.output_item.done', { output_index, item });
    } else {
      const itemId = String(item.id);
      const args = String(item.arguments);
      push('response.output_item.added', {
        output_index,
        item: { ...item, status: 'in_progress', arguments: '' },
      });
      for (const delta of chunkString(args, r.chunkSize)) {
        push('response.function_call_arguments.delta', { output_index, item_id: itemId, delta });
      }
      push('response.function_call_arguments.done', {
        output_index,
        item_id: itemId,
        name: item.name,
        arguments: args,
      });
      push('response.output_item.done', { output_index, item });
    }
  });
  const final = finalStatus(r);
  push(final === 'completed' ? 'response.completed' : 'response.incomplete', {
    response: responsesEnvelope(r, items, final),
  });
  return frames;
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function ollamaMessage(r: Resolved, content: string, withTools: boolean): Record<string, unknown> {
  const message: Record<string, unknown> = { role: 'assistant', content };
  const thinking = reasoningText(r);
  if (thinking !== '' && withTools) message.thinking = thinking;
  if (withTools && r.toolCalls.length > 0) {
    message.tool_calls = r.toolCalls.map((tc) => ({
      function: { name: tc.name, arguments: safeParse(tc.args) },
    }));
  }
  return message;
}

function ollamaDone(r: Resolved): Record<string, unknown> {
  return {
    model: r.model,
    created_at: new Date(r.created * 1000).toISOString(),
    done: true,
    done_reason: r.finish === 'length' ? 'length' : 'stop',
    prompt_eval_count: r.prompt,
    eval_count: r.completion,
  };
}

function ollamaBody(r: Resolved): unknown {
  return { ...ollamaDone(r), message: ollamaMessage(r, r.text, true) };
}

/** Like real Ollama: thinking pieces first, then content pieces, then tool calls, then the done line. */
function ollamaFrames(r: Resolved): Frame[] {
  const at = new Date(r.created * 1000).toISOString();
  const frames: Frame[] = [];
  const line = (message: Record<string, unknown>): void => {
    frames.push({ data: { model: r.model, created_at: at, message, done: false } });
  };
  for (const piece of chunkString(reasoningText(r), r.chunkSize)) {
    line({ role: 'assistant', content: '', thinking: piece });
  }
  for (const piece of chunkString(r.text, r.chunkSize)) {
    line({ role: 'assistant', content: piece });
  }
  if (r.toolCalls.length > 0) {
    line({
      role: 'assistant',
      content: '',
      tool_calls: r.toolCalls.map((tc) => ({
        function: { name: tc.name, arguments: safeParse(tc.args) },
      })),
    });
  }
  frames.push({ data: { ...ollamaDone(r), message: { role: 'assistant', content: '' } } });
  return frames;
}

/** The frames that break a stream (`reply.streamError`). */
function errorFrames(format: FakeLlmFormat, r: Resolved, e: FakeLlmStreamError): Frame[] {
  const message = e.message ?? 'fake-llm stream error';
  const code = e.code ?? 'server_error';
  if (format === 'responses') {
    return [
      { event: 'error', data: { type: 'error', code, message, param: null, sequence_number: 900 } },
      {
        event: 'response.failed',
        data: {
          type: 'response.failed',
          response: responsesEnvelope(r, [], 'failed', { code, message }),
          sequence_number: 901,
        },
      },
    ];
  }
  if (format === 'ollama_chat') return [{ data: { error: message } }];
  return [{ data: { error: { message, type: 'server_error', code } } }];
}

function serializeFrame(frame: Frame, mode: 'sse' | 'ndjson', framing: FakeLlmFraming): string {
  const eol = framing.crlf ? '\r\n' : '\n';
  if (mode === 'ndjson') return `${JSON.stringify(frame.data)}${eol}`;
  let out = framing.comments ? `: keep-alive${eol}${eol}` : '';
  if (frame.event) out += `event: ${frame.event}${eol}`;
  const payload =
    frame.data === DONE
      ? DONE
      : framing.multilineData
        ? JSON.stringify(frame.data, null, 1)
        : JSON.stringify(frame.data);
  for (const line of payload.split('\n')) out += `data: ${line}${eol}`;
  return `${out}${eol}`;
}

/** Cuts a serialized frame into separate writes (`framing.splitWrites`), by BYTES of its UTF-8 encoding, so
 * a cut can fall inside a multi-byte character, as on a real network. */
function splitPieces(text: string, framing: FakeLlmFraming, rng: () => number): Buffer[] {
  const bytes = Buffer.from(text, 'utf8');
  const { splitWrites } = framing;
  if (splitWrites === undefined) return [bytes];
  const pieces: Buffer[] = [];
  let at = 0;
  while (at < bytes.length) {
    const size =
      splitWrites === 'random-seeded' ? 1 + Math.floor(rng() * 16) : Math.max(1, splitWrites);
    pieces.push(bytes.subarray(at, at + size));
    at += size;
  }
  return pieces;
}

/** Small seeded PRNG (mulberry32): the same split on every run. */
function seededRng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---- server ---------------------------------------------------------------------------------

interface ScriptState {
  script: FakeLlmScript;
  uses: number;
}

/** Reads the body; past `limit` bytes it stops storing and reports `tooLarge` (the rest is drained). */
function readBody(
  req: IncomingMessage,
  limit: number,
): Promise<{ text: string; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(c);
      }
    });
    req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), tooLarge }));
    req.on('error', reject);
  });
}

function pickReply(state: ScriptState, request: RecordedRequest): FakeLlmReply {
  const { reply } = state.script;
  const n = state.uses;
  state.uses += 1;
  if (typeof reply === 'function') return reply(request, n);
  if (Array.isArray(reply)) return reply[Math.min(n, reply.length - 1)] ?? {};
  return reply;
}

function describeRequest(r: RecordedRequest): string {
  const last = r.lastUser.length > 80 ? `${r.lastUser.slice(0, 80)}...` : r.lastUser;
  return (
    `fake-llm: no script matched request #${r.index} ${r.method} ${r.path} ` +
    `(format ${r.format}, stream ${String(r.stream)}, model ${r.model ?? 'none'}, ` +
    `tools [${r.toolNames.join(', ')}], tool results ${r.toolResults.length}, ` +
    `last user message ${JSON.stringify(last)})`
  );
}

export async function startFakeLlm(options: FakeLlmOptions = {}): Promise<FakeLlm> {
  const countTokens = options.countTokens ?? defaultCountTokens;
  const defaultModel = options.model ?? 'fake-model';
  const modelIds = options.models ?? [defaultModel];
  const maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
  let window = options.window;
  let states: ScriptState[] = (options.scripts ?? []).map((script) => ({ script, uses: 0 }));
  const requests: RecordedRequest[] = [];
  const unmatched: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  const stopper = new AbortController();
  let stopped: Promise<void> | undefined;

  function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    return new Promise((resolve) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve(false);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve(true);
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /** Yields to the event loop (no timer, so it is fast on Windows). False when the request ended. */
  function nextTick(signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => setImmediate(() => resolve(!signal.aborted)));
  }

  function writeChunk(res: ServerResponse, text: string | Buffer): Promise<void> {
    return new Promise((resolve) => {
      if (res.destroyed) {
        resolve();
        return;
      }
      res.write(text, () => resolve());
    });
  }

  function sendJson(
    res: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json',
      'Content-Length': Buffer.byteLength(text),
      ...headers,
    });
    res.end(text);
  }

  function resolveReply(reply: FakeLlmReply, record: RecordedRequest): Resolved {
    const text = stringifyReplyText(reply);
    const toolCalls = (reply.toolCalls ?? []).map((tc, i) => ({
      id: tc.id ?? `call_${record.index}_${i}`,
      name: tc.name,
      args: serializeToolArgs(tc.arguments),
    }));
    const reasoning = (reply.reasoning ?? []).map((rs: FakeLlmReasoning, i) => {
      const id = rs.id ?? `rs_${record.index}_${i}`;
      return { id, text: rs.text ?? '', encrypted: rs.encryptedContent ?? `enc_${id}` };
    });
    const prompt = reply.usage?.promptTokens ?? record.reportedPromptTokens;
    const outputText = text + toolCalls.map((t) => t.args).join('');
    const completion = reply.usage?.completionTokens ?? Math.max(1, countTokens(outputText));
    const cached = Math.min(Math.max(0, reply.usage?.cachedTokens ?? 0), prompt);
    const body = isRecord(record.body) ? record.body : {};
    const streamOptions = isRecord(body.stream_options) ? body.stream_options : {};
    return {
      id: `${record.format === 'responses' ? 'resp' : 'chatcmpl'}_fake_${record.index}`,
      model: record.model ?? defaultModel,
      created: 1_700_000_000 + record.index,
      text,
      toolCalls,
      reasoning,
      reasoningField: reply.reasoningField ?? 'reasoning_content',
      finish: reply.finish ?? (toolCalls.length > 0 ? 'tool_calls' : 'stop'),
      prompt,
      completion,
      cached,
      reasoningTokens: reasoning.reduce((n, x) => n + countTokens(x.text), 0),
      chunkSize: reply.chunkSize ?? 4,
      includeUsage: streamOptions.include_usage === true,
      omitUsage: reply.omitUsage === true,
      toolCallStyle: reply.toolCallStyle ?? 'incremental',
    };
  }

  async function respond(
    res: ServerResponse,
    record: RecordedRequest,
    reply: FakeLlmReply,
    signal: AbortSignal,
  ): Promise<void> {
    if (reply.hang) {
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return;
    }
    if (reply.delayMs !== undefined && !(await sleep(reply.delayMs, signal))) return;
    if (reply.error) {
      const e = reply.error;
      const headers: Record<string, string> = {};
      if (e.retryAfter !== undefined) headers['Retry-After'] = String(e.retryAfter);
      const [defaultType, defaultCode] = defaultErrorType(e.status);
      const body = e.body ?? {
        error: {
          message: e.message ?? `fake-llm error ${e.status}`,
          type: e.type ?? defaultType,
          code: e.code === undefined ? defaultCode : e.code,
        },
      };
      sendJson(res, e.status, body, headers);
      return;
    }
    const resolved = resolveReply(reply, record);
    const streamMode = record.format === 'ollama_chat' ? 'ndjson' : 'sse';
    const mode: FakeLlmStreamMode = reply.mode ?? (record.stream ? streamMode : 'json');
    if (mode === 'json') {
      let body: unknown;
      if (reply.streamError) {
        // A whole reply that says it failed: HTTP 200 with a failed Responses object or an error object.
        const code = reply.streamError.code ?? 'server_error';
        const message = reply.streamError.message ?? 'fake-llm stream error';
        body =
          record.format === 'responses'
            ? responsesEnvelope(resolved, [], 'failed', { code, message })
            : { error: { message, type: 'server_error', code } };
      } else if (record.format === 'responses') {
        body = responsesBody(resolved, record.includesEncryptedReasoning);
      } else if (record.format === 'ollama_chat') {
        body = ollamaBody(resolved);
      } else {
        body = chatBody(resolved);
      }
      const text = JSON.stringify(body);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(text),
      });
      if (reply.disconnectAfter !== undefined) {
        await writeChunk(res, text.slice(0, Math.floor(text.length / 2)));
        res.socket?.destroy();
        return;
      }
      res.end(text);
      return;
    }
    let frames: Frame[];
    if (record.format === 'responses') {
      frames = responsesFrames(resolved, record.includesEncryptedReasoning);
    } else if (record.format === 'ollama_chat') {
      frames = ollamaFrames(resolved);
    } else {
      frames = chatFrames(resolved);
      if (mode === 'sse') frames.push({ data: DONE });
    }
    res.writeHead(200, {
      'Content-Type': mode === 'sse' ? 'text/event-stream' : 'application/x-ndjson',
      'Cache-Control': 'no-cache',
    });
    if (reply.heartbeatMs !== undefined) {
      // Only keep-alive comments, for ever (until the client or stop() closes the connection): a
      // stuck upstream that keeps the idle timer re-armed. No event ever follows.
      const ping = mode === 'sse' ? ': keep-alive\n\n' : '\n';
      do {
        await writeChunk(res, ping);
      } while (await sleep(reply.heartbeatMs, signal));
      return;
    }
    const framing: FakeLlmFraming = reply.framing ?? {};
    const rng = seededRng(12345);
    if (reply.streamError) {
      // Clamped to leave out the normal end: [DONE], the terminal frame (Responses completed, Ollama
      // done) and, for Chat, the finish_reason chunk with the usage chunk that follows it (an error
      // never follows a normal finish).
      const real = frames.filter((fr) => fr.data !== DONE);
      const normalEnd = record.format === 'chat_completions' && resolved.includeUsage ? 2 : 1;
      const cut = Math.min(
        Math.max(0, real.length - normalEnd),
        Math.max(0, reply.streamError.afterFrames ?? 1),
      );
      frames = [...real.slice(0, cut), ...errorFrames(record.format, resolved, reply.streamError)];
    }
    let sent = 0;
    for (const frame of frames) {
      if (reply.disconnectAfter !== undefined && sent >= reply.disconnectAfter) {
        res.socket?.destroy();
        return;
      }
      if (
        sent > 0 &&
        reply.chunkDelayMs !== undefined &&
        !(await sleep(reply.chunkDelayMs, signal))
      ) {
        return;
      }
      const pieces = splitPieces(serializeFrame(frame, mode, framing), framing, rng);
      for (const [i, piece] of pieces.entries()) {
        if (i > 0 && !(await nextTick(signal))) return;
        options.onWrite?.(piece.length);
        await writeChunk(res, piece);
      }
      sent += 1;
    }
    if (reply.disconnectAfter !== undefined) res.socket?.destroy();
    else if (reply.holdOpen === true) {
      // The reply is complete but the connection stays open (a gateway that does not close the
      // body): the client must act on the terminal event without waiting for the end.
      await new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    } else res.end();
  }

  const sendTimes: number[] = [];
  const SEND_SLOTS = 16; // the app allows 20 chat messages a minute per user; keep a margin

  function controlRoute(
    method: string,
    pathname: string,
    rawBody: string,
    res: ServerResponse,
  ): void {
    if (method === 'PUT' && pathname === '/__fake/scripts') {
      let body: unknown;
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = undefined;
      }
      const list = isRecord(body) ? body.scripts : undefined;
      if (!Array.isArray(list) || !list.every(isRecord)) {
        sendJson(res, 400, { error: { message: 'fake-llm: body must be {"scripts":[...]}' } });
        return;
      }
      states = (list as unknown as FakeLlmScript[]).map((script) => ({ script, uses: 0 }));
      requests.length = 0;
      unmatched.length = 0;
      sendJson(res, 200, { scripts: list.length });
    } else if (method === 'POST' && pathname === '/__fake/reset') {
      requests.length = 0;
      unmatched.length = 0;
      for (const s of states) s.uses = 0;
      sendJson(res, 200, { ok: true });
    } else if (method === 'POST' && pathname === '/__fake/send-slot') {
      // A shared budget for specs that send chat messages (one limiter for every worker process of a run):
      // answers how long to wait; at 0 the send is counted.
      const now = Date.now();
      while (sendTimes.length > 0 && now - (sendTimes[0] ?? now) >= 60_000) sendTimes.shift();
      if (sendTimes.length >= SEND_SLOTS) {
        sendJson(res, 200, { waitMs: (sendTimes[0] ?? now) + 60_000 - now + 50 });
      } else {
        sendTimes.push(now);
        sendJson(res, 200, { waitMs: 0 });
      }
    } else if (method === 'GET' && pathname === '/__fake/requests') {
      sendJson(res, 200, {
        requests: requests.map((r) => ({
          index: r.index,
          path: r.path,
          model: r.model,
          lastUser: r.lastUser,
          toolNames: r.toolNames,
          toolResults: r.toolResults.length,
          matched: r.matched,
          scriptName: r.scriptName,
        })),
      });
    } else {
      sendJson(res, 404, {
        error: { message: `fake-llm: no control route ${method} ${pathname}` },
      });
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const ctl = new AbortController();
    const abort = (): void => ctl.abort();
    stopper.signal.addEventListener('abort', abort, { once: true });
    res.on('close', abort);
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const { text: rawBody, tooLarge } = await readBody(req, maxBodyBytes);
      const format = formatForPath(url.pathname);
      const method = req.method ?? 'GET';
      if (options.control === true && url.pathname.startsWith('/__fake/')) {
        controlRoute(method, url.pathname, rawBody, res);
        return;
      }
      if (method === 'GET' && url.pathname.replace(/^\/v1(?=\/)/, '') === '/models') {
        sendJson(res, 200, {
          object: 'list',
          data: modelIds.map((id) => ({
            id,
            object: 'model',
            created: 1_700_000_000,
            owned_by: 'fake-llm',
          })),
        });
        return;
      }
      if (tooLarge) {
        sendJson(
          res,
          413,
          {
            error: {
              message: `fake-llm: request body is larger than the ${maxBodyBytes}-byte limit (maxBodyBytes)`,
              type: 'invalid_request_error',
              code: 'request_too_large',
            },
          },
          { Connection: 'close' },
        );
        return;
      }
      if (method !== 'POST' || format === undefined) {
        sendJson(res, 404, {
          error: {
            message: `fake-llm: no route for ${method} ${url.pathname}`,
            type: 'fake_llm_not_found',
          },
        });
        return;
      }
      let body: unknown = rawBody;
      let valid = true;
      try {
        body = JSON.parse(rawBody) as unknown;
      } catch {
        valid = false;
      }
      const a = analyze(format, body);
      const promptTokens = countTokens(a.promptText);
      const truncated = window !== undefined && promptTokens > window;
      const record: RecordedRequest = {
        index: requests.length,
        method,
        path: url.pathname,
        format,
        headers: { ...req.headers },
        body,
        rawBody,
        stream: a.stream,
        model: a.model,
        lastUser: a.lastUser,
        toolResults: a.toolResults,
        promptText: a.promptText,
        promptTokens,
        reportedPromptTokens:
          truncated && window !== undefined ? ollamaReportedPromptTokens(window) : promptTokens,
        truncated,
        toolNames: a.toolNames,
        responseSchema: a.responseSchema,
        includesEncryptedReasoning: a.includesEncryptedReasoning,
        scriptName: undefined,
        matched: false,
      };
      requests.push(record);
      if (!valid) {
        sendJson(res, 400, {
          error: {
            message: 'fake-llm: request body is not valid JSON',
            type: 'invalid_request_error',
          },
        });
        return;
      }
      const state = states.find(
        (s) =>
          (s.script.times === undefined || s.uses < s.script.times) &&
          matchesRequest(s.script.match, record),
      );
      if (!state) {
        unmatched.push(record);
        // 422, never 400: clients retry 5xx, 408 and 429 (design 9.5), and a 400 that mentions a schema
        // triggers the prompt-only fallback. A 422 fails at once and cannot be mistaken for either.
        sendJson(res, 422, {
          error: {
            message: describeRequest(record),
            type: 'fake_llm_unmatched',
            code: 'no_script',
          },
        });
        return;
      }
      record.matched = true;
      record.scriptName = state.script.name;
      await respond(res, record, pickReply(state, record), ctl.signal);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { message: `fake-llm internal error: ${String(err)}`, type: 'fake_llm_internal' },
        });
      } else {
        res.socket?.destroy();
      }
    } finally {
      stopper.signal.removeEventListener('abort', abort);
      res.off('close', abort);
    }
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });
  server.on('connection', (socket) => {
    socket.setNoDelay(true); // keep split writes separate on the wire
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('fake-llm: no address');
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    baseUrl: `${url}/v1`,
    port: address.port,
    requests,
    unmatched,
    assertNoUnmatched() {
      if (unmatched.length === 0) return;
      throw new Error(
        `fake-llm: ${unmatched.length} request(s) matched no script:\n` +
          unmatched.map((r) => `  - ${describeRequest(r)}`).join('\n'),
      );
    },
    setScripts(scripts) {
      states = scripts.map((script) => ({ script, uses: 0 }));
    },
    addScript(script, addOptions) {
      if (addOptions?.first) states.unshift({ script, uses: 0 });
      else states.push({ script, uses: 0 });
    },
    setWindow(next) {
      window = next;
    },
    reset() {
      requests.length = 0;
      unmatched.length = 0;
      for (const s of states) s.uses = 0;
    },
    stop() {
      stopped ??= (async () => {
        stopper.abort();
        const closed = new Promise<void>((resolve) => server.close(() => resolve()));
        for (const s of sockets) s.destroy();
        await closed;
      })();
      return stopped;
    },
  };
}
