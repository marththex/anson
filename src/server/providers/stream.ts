/**
 * Streaming replies (design 9.4, REQ-PROV-07): framing, format detection and the driver that turns
 * a `ProviderStream` into `ModelStreamEvent`s. The format-specific part, a `StreamReducer` per
 * request format (Chat Completions, Responses), lives in the adapter files and is plugged in as
 * `FramedFormat`; both formats share everything here.
 *
 * - Framing: `createSseParser` (UTF-8 safe across chunk splits, CRLF, LF and CR line ends,
 *   comments, multi-line `data`, `event:` names) and `createNdjsonParser` (one JSON per line).
 * - Detection (`stream_format: auto`): the content type decides (`event-stream` is SSE, `ndjson` or
 *   `jsonl` is NDJSON, `json` is a whole reply, unless its first line is a stream event); with an
 *   unhelpful content type the first non-blank bytes decide. `sse` and `ndjson` are forced: that
 *   parser is used whatever the content type says.
 * - Errors: a read failure (mid-stream disconnect, idle timeout, cancel) and an error event or an
 *   `{error}` payload anywhere before the end of the reply (even after a finish chunk) end the
 *   sequence with one `error` event that carries the text received so far. Nothing is retried once
 *   bytes arrived.
 * - The end of the reply: `[DONE]`, the end of the body, or a reducer's `end` step (a complete
 *   Responses `response.completed`, a Chat finish chunk with its usage). A Chat finish chunk
 *   without usage waits at most `tailGraceMs` for the usage chunk, `[DONE]` or an error. So a
 *   provider that keeps the connection open after a complete reply never ends as an idle timeout.
 *
 * The events always end with exactly one `done` (carrying the final `ModelResponse` and the format
 * that was detected) or one `error`. Nothing here logs, and nothing throws: the caller
 * (`ModelClient.stream`) holds the request's secrets registered with `redact` for the whole
 * iteration, so every error built here is masked.
 */
import type { Result } from '../../shared/index.js';
import { errorInSuccessfulReply, modelError, type ModelError } from './errors.js';
import type {
  DetectedStreamFormat,
  ModelResponse,
  ModelStreamEvent,
  StreamReaderInput,
} from './types.js';

export interface StreamFrame {
  /** SSE `event:` name; always absent for NDJSON. */
  event?: string;
  /** SSE: the `data:` lines joined with a newline. NDJSON: the line. */
  data: string;
}

/** Cuts a byte stream into frames. `end()` flushes what the last chunk left (call it once). */
export interface FrameParser {
  push(chunk: Uint8Array): StreamFrame[];
  end(): StreamFrame[];
}

/** Lines of a UTF-8 byte stream. A line ends with LF, CRLF or a lone CR (a CR at the end of a chunk waits for an LF). */
function createLineSplitter(): {
  push(chunk: Uint8Array): string[];
  end(): string[];
} {
  // `stream: true` keeps the bytes of a character cut by a chunk boundary for the next call. The
  // decoder drops a leading byte order mark by itself.
  const decoder = new TextDecoder('utf-8');
  let partial = '';
  let skipLineFeed = false;
  function consume(text: string): string[] {
    const lines: string[] = [];
    let start = 0;
    if (skipLineFeed && text.length > 0) {
      if (text.charCodeAt(0) === 10) start = 1;
      skipLineFeed = false;
    }
    for (let i = start; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code !== 10 && code !== 13) continue;
      lines.push(partial + text.slice(start, i));
      partial = '';
      if (code === 13) {
        if (text.charCodeAt(i + 1) === 10) i++;
        else if (i + 1 === text.length) skipLineFeed = true;
      }
      start = i + 1;
    }
    partial += text.slice(start);
    return lines;
  }
  return {
    push: (chunk) => consume(decoder.decode(chunk, { stream: true })),
    end() {
      const lines = consume(decoder.decode());
      if (partial !== '') lines.push(partial);
      partial = '';
      return lines;
    },
  };
}

/**
 * Server-sent events (WHATWG): `data:` lines are joined with newlines, an empty line dispatches
 * the event, `:` lines are comments, one space after the colon is dropped. A last event that the
 * stream ends without its empty line is still dispatched (design 9.4: a payload that is complete
 * counts), and an event with no `data` line is never dispatched.
 */
export function createSseParser(): FrameParser {
  const lines = createLineSplitter();
  let eventName: string | undefined;
  let data: string[] = [];
  function dispatch(out: StreamFrame[]): void {
    if (data.length > 0) {
      out.push(
        eventName === undefined
          ? { data: data.join('\n') }
          : { event: eventName, data: data.join('\n') },
      );
    }
    eventName = undefined;
    data = [];
  }
  function handle(line: string, out: StreamFrame[]): void {
    if (line === '') {
      dispatch(out);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'event') eventName = value;
  }
  return {
    push(chunk) {
      const out: StreamFrame[] = [];
      for (const line of lines.push(chunk)) handle(line, out);
      return out;
    },
    end() {
      const out: StreamFrame[] = [];
      for (const line of lines.end()) handle(line, out);
      dispatch(out);
      return out;
    },
  };
}

/** One JSON value per line; blank lines are skipped, a last line without a line end still counts. */
export function createNdjsonParser(): FrameParser {
  const lines = createLineSplitter();
  const frames = (found: string[]): StreamFrame[] =>
    found.filter((line) => line.trim() !== '').map((line) => ({ data: line }));
  return {
    push: (chunk) => frames(lines.push(chunk)),
    end: () => frames(lines.end()),
  };
}

// ---------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------

/** What the content type says: a framing, a JSON body (a whole reply, or NDJSON under the wrong label), or nothing useful. */
export type ContentTypeGuess = 'sse' | 'ndjson' | 'json' | 'unknown';

export function guessFromContentType(contentType: string | null | undefined): ContentTypeGuess {
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('event-stream')) return 'sse';
  if (type.includes('ndjson') || type.includes('jsonl') || type.includes('json-seq')) {
    return 'ndjson';
  }
  if (type.includes('json')) return 'json';
  return 'unknown';
}

const SSE_FIELD_STARTS = ['data:', 'event:', 'id:', 'retry:', ':'];

/**
 * What the first non-blank bytes say when the content type does not: `sse` for a field or comment
 * line, `json` for `{` or `[`, `unknown` for anything else, and `undefined` while the bytes seen so
 * far are blank or too few to tell.
 */
export function sniffFirstBytes(bytes: Uint8Array): 'sse' | 'json' | 'unknown' | undefined {
  let i = 0;
  if (bytes.length < 3 && bytes[0] === 0xef) return undefined;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && [0x20, 0x09, 0x0a, 0x0d].includes(bytes[i] ?? 0)) i++;
  if (i >= bytes.length) return undefined;
  const first = bytes[i];
  if (first === 0x7b || first === 0x5b) return 'json';
  const head = String.fromCharCode(...bytes.subarray(i, i + 8));
  if (SSE_FIELD_STARTS.some((prefix) => head.startsWith(prefix))) return 'sse';
  if (SSE_FIELD_STARTS.some((prefix) => prefix.startsWith(head))) return undefined;
  return 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Is this JSON value one event of a stream (a chat chunk, a Responses event) and not a whole
 * reply? Decides a body that is labelled `application/json` (or not labelled): its first line is a
 * stream event when the server sends NDJSON under the wrong content type.
 */
export function looksLikeStreamEvent(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.type === 'string' && /^(?:response\.|error$)/.test(value.type)) return true;
  if (value.object === 'chat.completion.chunk') return true;
  const choices = value.choices;
  if (Array.isArray(choices)) {
    if (choices.length === 0) return value.usage !== undefined;
    const first: unknown = choices[0];
    return isRecord(first) && 'delta' in first;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// The driver
// ---------------------------------------------------------------------------------------------

/** Longest wait, after a reply is complete except for its usage chunk, for that chunk (see `tailGraceMs`). */
export const DEFAULT_TAIL_GRACE_MS = 2000;

/**
 * After the reply has ended before the body did (`end`, `[DONE]`), how long the driver keeps
 * reading, and discarding, for the end of the body, so the keep-alive connection can be reused
 * (cancelling an unfinished body destroys the socket). Whatever is read here is ignored: the reply
 * is complete, an error that comes now is not its failure.
 */
export const DEFAULT_DRAIN_MS = 250;

/** The most bytes discarded while draining. */
const MAX_DRAIN_BYTES = 64 * 1024;

/** Most blank bytes (and byte order mark) accepted before the first content byte when the format is still undecided. */
export const MAX_LEADING_BLANK_BYTES = 64 * 1024;

/** How many of the first content bytes are kept to tell the format. */
const HEAD_BYTES = 8;

/** What one payload did to the reducer: text to show now, a failure, or the end of the stream. */
export interface ReducerStep {
  delta?: string;
  error?: ModelError;
  /** The reply is complete and nothing after this payload matters: stop reading and call `finish`. */
  end?: true;
}

/** The per-format state machine fed with the JSON payloads of a stream. */
export interface StreamReducer {
  /** One JSON object. `raw` is its text, `name` the SSE `event:` field. Never throws. */
  accept(payload: Record<string, unknown>, raw: string, name: string | undefined): ReducerStep;
  /**
   * True while the reply is complete except for trailing data that may or may not follow (a Chat
   * finish chunk before its usage chunk). The driver then waits at most `tailGraceMs` for more
   * (usage, `[DONE]`, an error) and ends the reply with what it has.
   */
  awaitingTail?(): boolean;
  /**
   * The body has ended (`marker`: after `[DONE]`, an `end` step or the grace period; otherwise the
   * connection closed): the final response, or the error for a reply that never finished. Called
   * once, after at least one payload.
   */
  finish(marker: boolean): Result<ModelResponse, ModelError>;
}

export interface FramedFormat {
  /** A whole (non-stream) reply body. */
  parseReply(text: string): Result<ModelResponse, ModelError>;
  createReducer(): StreamReducer;
}

type Outcome = 'more' | 'marker' | 'failed';

function concat(chunks: readonly Uint8Array[]): Uint8Array {
  const size = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function cancelledError(): ModelError {
  return modelError('provider_error', 'The request was cancelled', { cancelled: true });
}

function isBlankByte(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

function isBomByte(byte: number): boolean {
  return byte === 0xef || byte === 0xbb || byte === 0xbf;
}

/**
 * Looks at the start of a reply whose format is not known yet, one chunk at a time and only at the
 * new bytes (so the total work is linear): the first content bytes (after blanks and a byte order
 * mark) and the first line with content. It refuses a reply that stays blank for too long.
 */
interface Probe {
  feed(chunk: Uint8Array): void;
  /** More than `MAX_LEADING_BLANK_BYTES` blank bytes came before any content. */
  tooBlank(): boolean;
  /** Up to `HEAD_BYTES` bytes from the first content byte on. */
  head(): Uint8Array;
  /** The first line with content, once its line end has arrived. */
  firstLine(): string | undefined;
}

function createProbe(): Probe {
  const head: number[] = [];
  const lineChunks: Uint8Array[] = [];
  let line: string | undefined;
  let position = 0;
  let blank = 0;
  let started = false;
  let overflow = false;
  return {
    feed(chunk) {
      if (overflow || (line !== undefined && head.length >= HEAD_BYTES)) return;
      let i = 0;
      if (!started) {
        for (; i < chunk.length; i++) {
          const byte = chunk[i] ?? 0;
          if (isBlankByte(byte) || (position + i < 3 && isBomByte(byte))) {
            blank++;
            if (blank > MAX_LEADING_BLANK_BYTES) {
              overflow = true;
              return;
            }
            continue;
          }
          started = true;
          break;
        }
        if (!started) {
          position += chunk.length;
          return;
        }
      }
      const lineStart = i;
      for (; i < chunk.length; i++) {
        const byte = chunk[i] ?? 0;
        if (head.length < HEAD_BYTES) head.push(byte);
        if (line === undefined && (byte === 0x0a || byte === 0x0d)) {
          lineChunks.push(chunk.subarray(lineStart, i));
          line = new TextDecoder().decode(concat(lineChunks));
          lineChunks.length = 0;
        }
        if (line !== undefined && head.length >= HEAD_BYTES) break;
      }
      if (line === undefined) lineChunks.push(chunk.subarray(lineStart));
      position += chunk.length;
    },
    tooBlank: () => overflow,
    head: () => Uint8Array.from(head),
    firstLine: () => line,
  };
}

/**
 * Reads `input.stream` as events (see the file comment). Never throws: an unexpected failure ends
 * the sequence with an `error` event.
 */
export async function* readFramedStream(
  input: StreamReaderInput,
  format: FramedFormat,
): AsyncGenerator<ModelStreamEvent> {
  const state: DriverState = { detected: undefined, streamed: '', payloads: 0 };
  try {
    yield* drive(input, format, state);
  } catch {
    const error =
      input.signal?.aborted === true
        ? cancelledError()
        : modelError('provider_bad_output', 'The provider stream could not be read');
    yield failure(state, error);
  }
}

interface DriverState {
  /** Known once a framing was chosen, or the body was taken as one JSON reply (`none`). */
  detected: DetectedStreamFormat | undefined;
  /** Text deltas sent to the consumer so far. */
  streamed: string;
  /** JSON payloads handled. */
  payloads: number;
}

function failure(state: DriverState, error: ModelError): ModelStreamEvent {
  const event: ModelStreamEvent = { type: 'error', error };
  // Absent while the format is unknown: an error before it was detected (a timeout before the
  // first byte, an empty body, HTML) says nothing about whether the provider streams.
  if (state.detected !== undefined) event.streamFormat = state.detected;
  if (state.streamed !== '') event.partialText = state.streamed;
  return event;
}

/**
 * Final events of a successful reply: the part of the text no delta carried, the calls, `done`.
 * Text events only append, so when a provider's final text is not an extension of the deltas it
 * sent (it trimmed or normalised them), nothing is taken back: `done.response.text` is the
 * authoritative text and the consumer replaces what it showed with it.
 */
function* finished(response: ModelResponse, state: DriverState): Generator<ModelStreamEvent> {
  if (response.text.length > state.streamed.length && response.text.startsWith(state.streamed)) {
    yield { type: 'text', delta: response.text.slice(state.streamed.length) };
  }
  for (const call of response.toolCalls) yield { type: 'tool_call', call };
  yield { type: 'done', response, streamFormat: state.detected ?? 'none' };
}

/** A data line that is not JSON and does not look like a broken JSON value: a heartbeat such as `ping`. */
function looksLikeBrokenJson(data: string): boolean {
  return data.startsWith('{') || data.startsWith('[') || data.startsWith('"');
}

function* handleFrames(
  frames: readonly StreamFrame[],
  reducer: StreamReducer,
  state: DriverState,
): Generator<ModelStreamEvent, Outcome> {
  for (const frame of frames) {
    const data = frame.data.trim();
    if (data === '') continue;
    if (data === '[DONE]') return 'marker';
    if (frame.event === 'error') {
      yield failure(state, errorInSuccessfulReply(frame.data));
      return 'failed';
    }
    let payload: unknown;
    try {
      payload = JSON.parse(data) as unknown;
    } catch {
      // `data: ping`, `data: keep-alive`: skipped. A value that starts like JSON but is cut or
      // broken is not a heartbeat, and a delta may be lost: fail.
      if (!looksLikeBrokenJson(data)) continue;
      yield failure(
        state,
        modelError(
          'provider_bad_output',
          'The provider stream has an event that is not valid JSON',
        ),
      );
      return 'failed';
    }
    if (!isRecord(payload)) continue;
    state.payloads++;
    const step = reducer.accept(payload, data, frame.event);
    if (step.error !== undefined) {
      yield failure(state, step.error);
      return 'failed';
    }
    if (step.delta !== undefined && step.delta !== '') {
      state.streamed += step.delta;
      yield { type: 'text', delta: step.delta };
    }
    if (step.end === true) return 'marker';
  }
  return 'more';
}

interface Tail {
  promise: Promise<'grace'>;
  timer: ReturnType<typeof setTimeout>;
}

async function* drive(
  input: StreamReaderInput,
  format: FramedFormat,
  state: DriverState,
): AsyncGenerator<ModelStreamEvent> {
  const { stream, signal } = input;
  const reducer = format.createReducer();
  let guess: ContentTypeGuess =
    input.streamFormat === 'sse'
      ? 'sse'
      : input.streamFormat === 'ndjson'
        ? 'ndjson'
        : guessFromContentType(stream.headers.get('content-type'));
  // The format counts as detected once content has arrived in it (an empty or blank body says
  // nothing about whether the provider streams, even under an event-stream label).
  let sawContent = false;
  let framerKind: 'sse' | 'ndjson' | undefined;
  const framerFor = (kind: 'sse' | 'ndjson'): FrameParser => {
    framerKind = kind;
    if (sawContent) state.detected = kind;
    return kind === 'sse' ? createSseParser() : createNdjsonParser();
  };
  let framer: FrameParser | undefined =
    guess === 'sse' || guess === 'ndjson' ? framerFor(guess) : undefined;

  // Bytes held back while the format is not known yet, or while a JSON body may be a whole reply.
  const held: Uint8Array[] = [];
  const probe = createProbe();
  let firstLineSeen = false;
  let marker = false;
  // The reply ended before the body did: the rest of the body is drained after `done`.
  let drain = false;
  // Started when the reply is complete except for its usage chunk; ends the wait for it.
  let tail: Tail | undefined;

  try {
    for (;;) {
      if (signal?.aborted === true) {
        yield failure(state, cancelledError());
        return;
      }
      const next =
        tail === undefined
          ? await stream.read()
          : await Promise.race([stream.read(), tail.promise]);
      if (next === 'grace') {
        marker = true;
        break;
      }
      if (!next.ok) {
        yield failure(state, next.error);
        return;
      }
      const chunk = next.value;
      if (chunk === null) break;
      if (!sawContent && chunk.some((byte) => byte > 0x20)) {
        sawContent = true;
        if (framerKind !== undefined) state.detected = framerKind;
      }

      let bytes: Uint8Array = chunk;
      if (framer === undefined) {
        held.push(chunk);
        probe.feed(chunk);
        if (probe.tooBlank()) {
          yield failure(
            state,
            modelError(
              'provider_bad_output',
              'The provider reply starts with too many blank bytes',
            ),
          );
          return;
        }
        if (guess === 'unknown') {
          const head = probe.head();
          const sniffed = head.length === 0 ? undefined : sniffFirstBytes(head);
          if (sniffed === undefined) continue;
          if (sniffed === 'unknown') {
            yield failure(
              state,
              modelError(
                'provider_bad_output',
                'The provider reply is neither an event stream nor JSON',
              ),
            );
            return;
          }
          guess = sniffed;
        }
        if (guess === 'json' && !firstLineSeen) {
          // A JSON label on a body that starts like an event stream: believe the bytes.
          const head = probe.head();
          if (head.length > 0 && sniffFirstBytes(head) === 'sse') guess = 'sse';
        }
        if (guess === 'sse') {
          framer = framerFor('sse');
          bytes = concat(held);
          held.length = 0;
        } else if (!firstLineSeen) {
          // JSON under any label: a whole reply, unless its first line is a stream event.
          const line = probe.firstLine();
          if (line === undefined) continue;
          firstLineSeen = true;
          let isStream = false;
          try {
            isStream = looksLikeStreamEvent(JSON.parse(line) as unknown);
          } catch {
            isStream = false;
          }
          if (!isStream) continue;
          framer = framerFor('ndjson');
          bytes = concat(held);
          held.length = 0;
        } else {
          continue;
        }
      }
      if (framer === undefined) continue;
      const outcome = yield* handleFrames(framer.push(bytes), reducer, state);
      if (outcome === 'failed') return;
      if (outcome === 'marker') {
        marker = true;
        drain = true;
        break;
      }
      if (tail === undefined && reducer.awaitingTail?.() === true) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const promise = new Promise<'grace'>((resolve) => {
          timer = setTimeout(() => resolve('grace'), input.tailGraceMs ?? DEFAULT_TAIL_GRACE_MS);
        });
        if (timer !== undefined) tail = { promise, timer };
      }
    }

    if (framer === undefined) {
      // No framing was ever chosen: an empty body, blank bytes, or a JSON body read whole.
      const text = new TextDecoder().decode(concat(held));
      if (text.trim() === '') {
        yield failure(state, modelError('provider_bad_output', 'The provider sent an empty reply'));
        return;
      }
      state.detected = 'none';
      const reply = format.parseReply(text);
      if (!reply.ok) {
        yield failure(state, reply.error);
        return;
      }
      yield* finished(reply.value, state);
      return;
    }

    if (!marker) {
      const outcome = yield* handleFrames(framer.end(), reducer, state);
      if (outcome === 'failed') return;
      marker = outcome === 'marker';
    }
    if (state.payloads === 0) {
      yield failure(
        state,
        modelError(
          'provider_bad_output',
          sawContent ? 'The provider stream carried no events' : 'The provider sent an empty reply',
        ),
      );
      return;
    }
    const result = reducer.finish(marker);
    if (!result.ok) {
      yield failure(state, result.error);
      return;
    }
    yield* finished(result.value, state);
    if (drain) await drainBody(stream, input.drainMs ?? DEFAULT_DRAIN_MS, signal);
  } finally {
    if (tail !== undefined) clearTimeout(tail.timer);
  }
}

/** Reads and discards the rest of the body for at most `ms` (and `MAX_DRAIN_BYTES`); never fails. */
async function drainBody(
  stream: StreamReaderInput['stream'],
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<'expired'>((resolve) => {
    timer = setTimeout(() => resolve('expired'), ms);
  });
  let discarded = 0;
  try {
    while (signal?.aborted !== true) {
      const next = await Promise.race([stream.read(), expired]);
      if (next === 'expired' || !next.ok || next.value === null) return;
      discarded += next.value.byteLength;
      if (discarded > MAX_DRAIN_BYTES) return;
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** A reply that stopped before it finished: the connection closed with no end marker and no finish. */
export function truncatedStreamError(): ModelError {
  return modelError('provider_error', 'The provider stream ended before the reply was complete');
}
