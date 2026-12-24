import { err, ok } from '../../shared/index.js';
import { startFakeLlm, textReply } from '../../../test/support/fake-llm';
import type { FakeLlm } from '../../../test/support/fake-llm';
import { modelRequest, providerFixture } from '../../../test/support/provider-fixtures';
import {
  collectEvents,
  scriptedStream,
  splitBytes,
  startRawServer,
  textOf,
} from '../../../test/support/provider-streams';
import type { RawServer, ScriptedStream, StreamStep } from '../../../test/support/provider-streams';
import { clearRegisteredSecrets, redact } from '../security/redact.js';
import { parseChatCompletionsReply, readChatCompletionsStream } from './chat-completions.js';
import type { ProviderRequest } from './client.js';
import { errorInSuccessfulReply, failureKind, hasErrorPayload, modelError } from './errors.js';
import { createModelRuntime } from './model-client.js';
import type { ModelRuntime } from './model-client.js';
import { readResponsesStream } from './responses.js';
import {
  createNdjsonParser,
  createSseParser,
  guessFromContentType,
  looksLikeStreamEvent,
  readFramedStream,
  sniffFirstBytes,
  truncatedStreamError,
} from './stream.js';
import type { FrameParser, StreamFrame, StreamReducer } from './stream.js';
import { chatCompletionsAdapter } from './chat-completions.js';
import type {
  FormatAdapter,
  ModelResponse,
  ModelStreamEvent,
  StreamFormat,
  StreamReaderInput,
} from './types.js';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

afterEach(() => {
  clearRegisteredSecrets();
});

// ---------------------------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------------------------

function parseAll(parser: FrameParser, chunks: readonly Uint8Array[]): StreamFrame[] {
  const frames: StreamFrame[] = [];
  for (const chunk of chunks) frames.push(...parser.push(chunk));
  frames.push(...parser.end());
  return frames;
}

/** mulberry32, so the random splits repeat. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomSizes(seed: number, count: number): number[] {
  const next = rng(seed);
  return Array.from({ length: count }, () => 1 + Math.floor(next() * 7));
}

describe('createSseParser', () => {
  const sse = (text: string, chunks: readonly Uint8Array[] = [encode(text)]): StreamFrame[] =>
    parseAll(createSseParser(), chunks);

  it('reads data lines, event names and the empty line that ends an event', () => {
    expect(sse('data: one\n\nevent: response.created\ndata: {"a":1}\n\n')).toEqual([
      { data: 'one' },
      { event: 'response.created', data: '{"a":1}' },
    ]);
  });

  it('joins several data lines with a newline, so a multi-line JSON payload parses', () => {
    const frames = sse('data: {\ndata:  "a": 1\ndata: }\n\n');
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]?.data ?? '')).toEqual({ a: 1 });
  });

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
    ['CR', '\r'],
  ])('ends lines with %s', (_name, eol) => {
    const text = `: hello${eol}event: x${eol}data: 1${eol}data: 2${eol}${eol}data: [DONE]${eol}${eol}`;
    expect(sse(text)).toEqual([{ event: 'x', data: '1\n2' }, { data: '[DONE]' }]);
  });

  it('keeps a CRLF together when the chunk boundary falls between the CR and the LF', () => {
    const frames = sse('', [
      encode('data: a\r'),
      encode('\ndata: b\r\n\r'),
      encode('\ndata: c\n\n'),
    ]);
    expect(frames).toEqual([{ data: 'a\nb' }, { data: 'c' }]);
  });

  it('skips comments and fields it does not know, and drops one space after the colon', () => {
    expect(sse(': ping\nid: 7\nretry: 1000\ndata:  two spaces\ndata:none\nfoo: bar\n\n')).toEqual([
      { data: ' two spaces\nnone' },
    ]);
  });

  it('never dispatches an event without data, and forgets its event name', () => {
    expect(sse('event: lonely\n\ndata: x\n\n')).toEqual([{ data: 'x' }]);
  });

  it('treats a line without a colon as a field with an empty value', () => {
    expect(sse('data\n\n')).toEqual([{ data: '' }]);
  });

  it('dispatches a last event that has no empty line after it (design 9.4)', () => {
    expect(sse('data: {"a":1}\n\ndata: {"b":2}')).toEqual([
      { data: '{"a":1}' },
      { data: '{"b":2}' },
    ]);
  });

  it('drops a byte order mark at the start', () => {
    expect(sse('', [new Uint8Array([0xef, 0xbb, 0xbf]), encode('data: a\n\n')])).toEqual([
      { data: 'a' },
    ]);
  });

  it('gives the same frames however the bytes are cut, inside multi-byte characters too', () => {
    const text =
      ': keep-alive\r\nevent: response.output_text.delta\r\ndata: {"delta":"héllo 😀 世界 ✓"}\r\n\r\n' +
      'data: {\ndata: "k": "𝔘𝔫𝔦"\ndata: }\n\ndata: [DONE]\n\n';
    const bytes = encode(text);
    const whole = sse(text);
    expect(whole).toHaveLength(3);
    expect(parseAll(createSseParser(), splitBytes(bytes, [1]))).toEqual(whole);
    for (let seed = 1; seed <= 25; seed++) {
      expect(parseAll(createSseParser(), splitBytes(bytes, randomSizes(seed, 12)))).toEqual(whole);
    }
    expect(JSON.parse(whole[0]?.data ?? '')).toEqual({ delta: 'héllo 😀 世界 ✓' });
  });
});

describe('createNdjsonParser', () => {
  const ndjson = (text: string, chunks: readonly Uint8Array[] = [encode(text)]): StreamFrame[] =>
    parseAll(createNdjsonParser(), chunks);

  it('reads one JSON per line, skips blank lines and accepts a last line with no line end', () => {
    expect(ndjson('{"a":1}\n\n  \r\n{"b":2}\r\n{"c":3}')).toEqual([
      { data: '{"a":1}' },
      { data: '{"b":2}' },
      { data: '{"c":3}' },
    ]);
  });

  it('buffers a line across chunks, however they are cut', () => {
    const text = '{"t":"héllo 😀 世界"}\n{"t":"✓"}\r\n';
    const whole = ndjson(text);
    expect(whole).toHaveLength(2);
    expect(parseAll(createNdjsonParser(), splitBytes(encode(text), [1]))).toEqual(whole);
    for (let seed = 1; seed <= 25; seed++) {
      expect(
        parseAll(createNdjsonParser(), splitBytes(encode(text), randomSizes(seed, 9))),
      ).toEqual(whole);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------------------------

describe('detection', () => {
  it.each([
    ['text/event-stream', 'sse'],
    ['text/event-stream; charset=utf-8', 'sse'],
    ['application/x-ndjson', 'ndjson'],
    ['application/ndjson; charset=utf-8', 'ndjson'],
    ['application/jsonl', 'ndjson'],
    ['application/jsonlines', 'ndjson'],
    ['application/json', 'json'],
    ['Application/JSON; charset=utf-8', 'json'],
    ['text/plain', 'unknown'],
    ['', 'unknown'],
    [null, 'unknown'],
    [undefined, 'unknown'],
  ] as const)('the content type %p says %s', (contentType, expected) => {
    expect(guessFromContentType(contentType)).toBe(expected);
  });

  it.each([
    ['data: {}', 'sse'],
    ['\r\n\n  event: x', 'sse'],
    [': keep-alive', 'sse'],
    ['id: 4', 'sse'],
    ['retry: 5', 'sse'],
    ['\ufeffdata: {}', 'sse'],
    ['{"a":1}', 'json'],
    ['  \n[1]', 'json'],
    ['<html>', 'unknown'],
    ['hello', 'unknown'],
    ['', undefined],
    [' \r\n ', undefined],
    ['dat', undefined],
    ['eve', undefined],
  ] as const)('the first bytes %p say %s', (head, expected) => {
    expect(sniffFirstBytes(encode(head))).toBe(expected);
  });

  it('waits for a partial byte order mark', () => {
    expect(sniffFirstBytes(new Uint8Array([0xef, 0xbb]))).toBeUndefined();
  });

  it.each([
    [{ object: 'chat.completion.chunk', choices: [] }, true],
    [{ choices: [{ index: 0, delta: { content: 'a' } }] }, true],
    [{ choices: [], usage: { prompt_tokens: 3 } }, true],
    [{ type: 'response.created', response: {} }, true],
    [{ type: 'error', message: 'x' }, true],
    [{ choices: [{ message: { content: 'a' } }] }, false],
    [{ object: 'response', status: 'completed', output: [] }, false],
    [{ error: { message: 'x' } }, false],
    [[1], false],
    ['x', false],
  ])('looksLikeStreamEvent(%j) is %s', (value, expected) => {
    expect(looksLikeStreamEvent(value)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------------------------
// The driver, with scripted streams
// ---------------------------------------------------------------------------------------------

const REQUEST: ProviderRequest = { url: 'http://127.0.0.1:1/v1/chat/completions', headers: {} };

interface RunOptions {
  contentType?: string;
  streamFormat?: Exclude<StreamFormat, 'off'>;
  signal?: AbortSignal;
  tailGraceMs?: number;
  drainMs?: number;
}

function input(
  steps: readonly StreamStep[],
  options: RunOptions,
): StreamReaderInput & { stream: ScriptedStream } {
  const stream = scriptedStream(steps, options.contentType);
  const reader: StreamReaderInput & { stream: ScriptedStream } = {
    stream,
    request: REQUEST,
    streamFormat: options.streamFormat ?? 'auto',
  };
  if (options.signal !== undefined) reader.signal = options.signal;
  if (options.tailGraceMs !== undefined) reader.tailGraceMs = options.tailGraceMs;
  // Short, so the tests that leave a read hanging do not each wait a quarter of a second.
  reader.drainMs = options.drainMs ?? 20;
  return reader;
}

const chat = (
  steps: readonly StreamStep[],
  options: RunOptions = { contentType: 'text/event-stream' },
) => collectEvents(readChatCompletionsStream(input(steps, options)));
const responses = (
  steps: readonly StreamStep[],
  options: RunOptions = { contentType: 'text/event-stream' },
) => collectEvents(readResponsesStream(input(steps, options)));

const payloadText = (payload: unknown): string =>
  typeof payload === 'string' ? payload : JSON.stringify(payload);
const sse = (...payloads: unknown[]): string =>
  payloads.map((p) => `data: ${payloadText(p)}\n\n`).join('');
const ndjson = (...payloads: unknown[]): string =>
  payloads.map((p) => `${payloadText(p)}\n`).join('');

const chunk = (
  delta: Record<string, unknown>,
  finish: string | null = null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  id: 'c1',
  object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finish }],
  ...extra,
});
const usageChunk = (prompt = 10, completion = 2, cached = 0): Record<string, unknown> => ({
  id: 'c1',
  object: 'chat.completion.chunk',
  choices: [],
  usage: {
    prompt_tokens: prompt,
    completion_tokens: completion,
    prompt_tokens_details: { cached_tokens: cached },
  },
});

function last(events: readonly ModelStreamEvent[]): ModelStreamEvent {
  const event = events.at(-1);
  if (event === undefined) throw new Error('no events');
  return event;
}

function done(events: readonly ModelStreamEvent[]): Extract<ModelStreamEvent, { type: 'done' }> {
  const event = last(events);
  if (event.type !== 'done') throw new Error(`expected done, got ${JSON.stringify(event)}`);
  return event;
}

function failed(events: readonly ModelStreamEvent[]): Extract<ModelStreamEvent, { type: 'error' }> {
  const event = last(events);
  if (event.type !== 'error') throw new Error(`expected an error, got ${JSON.stringify(event)}`);
  return event;
}

/** Exactly one terminal event, and it is the last. */
function expectOneTerminal(events: readonly ModelStreamEvent[]): void {
  const terminal = events.filter((e) => e.type === 'done' || e.type === 'error');
  expect(terminal).toHaveLength(1);
  expect(['done', 'error']).toContain(last(events).type);
}

describe('Chat Completions streams', () => {
  const text = [
    chunk({ role: 'assistant', content: '' }),
    chunk({ content: 'Hel' }),
    chunk({ content: 'lo' }),
  ];

  it('sends text deltas as they come, then done with the usage of the include_usage chunk', async () => {
    const events = await chat([sse(...text, chunk({}, 'stop'), usageChunk(10, 2, 4), '[DONE]')]);
    expect(events.map((e) => e.type)).toEqual(['text', 'text', 'done']);
    expect(textOf(events)).toBe('Hello');
    expect(done(events)).toEqual({
      type: 'done',
      streamFormat: 'sse',
      response: {
        text: 'Hello',
        toolCalls: [],
        reasoning: [],
        // D4-L1: the prompt count as reported, cached tokens inside it and informational.
        usage: { input: 10, output: 2, cached: 4, estimated: false },
        finish: 'stop',
      },
    });
  });

  it('marks usage as estimated when the stream carried none', async () => {
    const events = await chat([sse(...text, chunk({}, 'stop'), '[DONE]')]);
    expect(done(events).response.usage).toEqual({
      input: 0,
      output: 0,
      cached: 0,
      estimated: true,
    });
  });

  it('counts a stream that ends with a finish chunk but no [DONE] as done (design 9.4)', async () => {
    const events = await chat([sse(...text, chunk({}, 'stop'), usageChunk())]);
    expect(done(events).response).toMatchObject({ text: 'Hello', finish: 'stop' });
  });

  it('counts [DONE] with text but no finish_reason as done, by the content', async () => {
    const events = await chat([sse(...text, '[DONE]')]);
    expect(done(events).response).toMatchObject({ text: 'Hello', finish: 'stop' });
  });

  it('is a failure when the body ends with no finish and no [DONE], and keeps the partial text', async () => {
    const events = await chat([sse(...text)]);
    expectOneTerminal(events);
    expect(failed(events)).toMatchObject({
      partialText: 'Hello',
      streamFormat: 'sse',
      error: { code: 'provider_error' },
    });
  });

  it('stops at [DONE] and ignores what comes after it', async () => {
    const reader = input(
      [sse(...text, chunk({}, 'stop'), '[DONE]'), sse(chunk({ content: 'late' }))],
      {
        contentType: 'text/event-stream',
      },
    );
    const events = await collectEvents(readChatCompletionsStream(reader));
    expect(done(events).response.text).toBe('Hello');
    // The later chunk is drained (read and dropped, so the connection can be reused), not parsed.
    expect(textOf(events)).toBe('Hello');
    expect(reader.stream.reads).toBeLessThanOrEqual(3);
  });

  describe('a mid-stream error is a failure', () => {
    const cases: [string, StreamStep[]][] = [
      [
        'after a finish chunk',
        [sse(...text, chunk({}, 'stop'), { error: { message: 'boom', code: 'server_error' } })],
      ],
      ['in the middle of the text', [sse(text[1], { error: { message: 'boom' } }, text[2])]],
      ['as a string', [sse(text[1], { error: 'boom' })]],
      ['as an SSE error event', [sse(...text, chunk({}, 'stop')), 'event: error\ndata: boom\n\n']],
      [
        'as an SSE error event with a JSON payload',
        [sse(text[1]), 'event: error\ndata: {"error":{"message":"boom"}}\n\n'],
      ],
    ];
    it.each(cases)('%s', async (_name, steps) => {
      const events = await chat(steps);
      expectOneTerminal(events);
      const error = failed(events);
      expect(error.error).toMatchObject({ code: 'provider_error' });
      expect(error.error.cancelled).toBeUndefined();
      expect(error.error.bodyPrefix).toContain('boom');
      expect(events.some((e) => e.type === 'done')).toBe(false);
    });

    it('is told by its wording: a credentials error keeps provider_auth', async () => {
      const events = await chat([
        sse(text[1], {
          error: { message: 'Incorrect API key provided', type: 'invalid_request_error' },
        }),
      ]);
      expect(failed(events).error.code).toBe('provider_auth');
    });

    it('an empty error field (null, {}, false, "") is not an error', async () => {
      const events = await chat([
        sse(
          chunk({ content: 'ok' }, null, { error: null }),
          chunk({}, 'stop', { error: {} }),
          usageChunk(),
          { choices: [], error: '' },
          { choices: [], error: false },
        ),
      ]);
      expect(done(events).response.text).toBe('ok');
    });
  });

  it('is a provider_error with the partial text when the connection drops mid-stream', async () => {
    const drop = modelError('provider_error', 'Could not reach the provider (ECONNRESET)', {
      attempts: 1,
    });
    const events = await chat([sse(text[1], text[2]), { error: drop }, sse(chunk({}, 'stop'))]);
    expectOneTerminal(events);
    expect(failed(events)).toEqual({
      type: 'error',
      error: drop,
      partialText: 'Hello',
      streamFormat: 'sse',
    });
  });

  it('is a cancelled error when the caller aborts between chunks, and stops reading', async () => {
    const controller = new AbortController();
    const reader = input([sse(text[1]), sse(text[2]), sse(chunk({}, 'stop'))], {
      contentType: 'text/event-stream',
      signal: controller.signal,
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of readChatCompletionsStream(reader)) {
      events.push(event);
      if (event.type === 'text') controller.abort();
    }
    expect(events.map((e) => e.type)).toEqual(['text', 'error']);
    const error = failed(events);
    expect(error.error.cancelled).toBe(true);
    expect(failureKind(error.error)).toBe('cancelled');
    expect(error.partialText).toBe('Hel');
    expect(reader.stream.reads).toBe(1);
  });

  describe('an empty or contentless 2xx body is provider_bad_output', () => {
    it.each([
      ['no bytes, event stream', [], 'text/event-stream', /empty/],
      ['no bytes, JSON', [], 'application/json', /empty/],
      ['no bytes, no content type', [], undefined, /empty/],
      ['only blanks', ['\n\n  \r\n'], 'text/event-stream', /empty/],
      ['only blanks and no content type', ['  \n'], undefined, /empty/],
      ['only comments', [': keep-alive\n\n: again\n\n'], 'text/event-stream', /no events/],
      ['only [DONE]', ['data: [DONE]\n\n'], 'text/event-stream', /no events/],
      [
        'only a role chunk and [DONE]',
        [sse(chunk({ role: 'assistant', content: '' }), '[DONE]')],
        'text/event-stream',
        /no content/,
      ],
      ['NDJSON with nothing in it', ['\n\n'], 'application/x-ndjson', /empty/],
    ] as const)('%s', async (_name, steps, contentType, message) => {
      const events = await chat([...steps], contentType === undefined ? {} : { contentType });
      expectOneTerminal(events);
      expect(events).toHaveLength(1);
      expect(failed(events).error).toMatchObject({ code: 'provider_bad_output' });
      expect(failed(events).error.message).toMatch(message);
      expect(failed(events).partialText).toBeUndefined();
    });
  });

  it('is provider_bad_output for an event that starts like JSON but is broken', async () => {
    for (const broken of ['{"choices":[', '[1,', '"unterminated']) {
      const events = await chat([sse(text[1]), `data: ${broken}\n\n`]);
      expect(failed(events)).toMatchObject({
        partialText: 'Hel',
        error: { code: 'provider_bad_output' },
      });
    }
  });

  it('skips data lines that are heartbeats, not JSON (ping, keep-alive, empty)', async () => {
    const events = await chat([
      sse(text[1]),
      'data: ping\n\ndata: keep-alive\n\ndata:\n\ndata: <html>x</html>\n\n',
      sse(text[2], chunk({}, 'stop')),
    ]);
    expect(done(events).response.text).toBe('Hello');
  });

  it('a stream of nothing but heartbeats is provider_bad_output (no valid event ever arrived)', async () => {
    const events = await chat(['data: ping\n\ndata: ping\n\n']);
    expect(failed(events).error).toMatchObject({
      code: 'provider_bad_output',
      message: 'The provider stream carried no events',
    });
  });

  describe('the end of the reply', () => {
    it('ends at the finish chunk with its usage: an error after it is drained and ignored', async () => {
      const reader = input(
        [
          sse(...text, chunk({}, 'stop'), usageChunk(10, 2)),
          sse({ error: { message: 'never read' } }),
        ],
        { contentType: 'text/event-stream' },
      );
      const events = await collectEvents(readChatCompletionsStream(reader));
      expect(done(events).response.usage).toMatchObject({ input: 10, estimated: false });
      expect(events.some((e) => e.type === 'error')).toBe(false);
    });

    it('ends at a finish chunk that carries the usage itself', async () => {
      const reader = input(
        [
          sse(...text, chunk({}, 'stop', { usage: { prompt_tokens: 7, completion_tokens: 1 } })),
          { hang: true },
        ],
        { contentType: 'text/event-stream' },
      );
      const events = await collectEvents(readChatCompletionsStream(reader));
      expect(done(events).response.usage).toMatchObject({ input: 7 });
    });

    it('waits for the usage chunk after a bare finish chunk, but only for the grace period', async () => {
      const reader = input([sse(...text, chunk({}, 'stop')), { hang: true }], {
        contentType: 'text/event-stream',
        tailGraceMs: 60,
      });
      const started = Date.now();
      const events = await collectEvents(readChatCompletionsStream(reader));
      expect(Date.now() - started).toBeGreaterThanOrEqual(50);
      expect(done(events).response).toMatchObject({
        text: 'Hello',
        finish: 'stop',
        usage: { estimated: true },
      });
      await reader.stream.cancel();
    });

    it('takes the usage chunk that arrives inside the grace period', async () => {
      const reader = input(
        [sse(...text, chunk({}, 'stop')), sse(usageChunk(11, 3)), { hang: true }],
        { contentType: 'text/event-stream', tailGraceMs: 5000 },
      );
      const events = await collectEvents(readChatCompletionsStream(reader));
      expect(done(events).response.usage).toMatchObject({ input: 11, output: 3 });
    });

    it('an error that arrives inside the grace period is still a failure', async () => {
      const reader = input(
        [sse(...text, chunk({}, 'stop')), sse({ error: { message: 'late boom' } }), { hang: true }],
        { contentType: 'text/event-stream', tailGraceMs: 5000 },
      );
      const events = await collectEvents(readChatCompletionsStream(reader));
      expect(failed(events).error.bodyPrefix).toContain('late boom');
      expect(events.some((e) => e.type === 'done')).toBe(false);
    });

    it('leaves no timer running when the reply ends before the grace period does', async () => {
      jest.useFakeTimers();
      try {
        const events = await chat([sse(...text, chunk({}, 'stop'))]);
        expect(done(events).response.text).toBe('Hello');
        expect(jest.getTimerCount()).toBe(0);
        const early = await chat([sse(...text, chunk({}, 'stop'), usageChunk())]);
        expect(done(early).response.text).toBe('Hello');
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    });
  });

  it('ignores events that are not JSON objects', async () => {
    const events = await chat([sse('[1,2]', '7', ...text, chunk({}, 'stop'), '[DONE]')]);
    expect(done(events).response.text).toBe('Hello');
  });

  describe('tool calls', () => {
    const call = (index: number, extra: Record<string, unknown>): Record<string, unknown> =>
      chunk({ tool_calls: [{ index, ...extra }] });

    it('buffers argument deltas per index and sends each call whole, once, after the text', async () => {
      const events = await chat([
        sse(
          chunk({ content: 'calling' }),
          call(0, { id: 'c_a', type: 'function', function: { name: 'get_item', arguments: '' } }),
          call(0, { function: { arguments: '{"key":' } }),
          call(1, { id: 'c_b', type: 'function', function: { name: 'move', arguments: '' } }),
          call(0, { function: { arguments: '"X-1"}' } }),
          call(1, { function: { arguments: '{"to":"Review"}' } }),
          chunk({}, 'tool_calls'),
          usageChunk(),
          '[DONE]',
        ),
      ]);
      expect(events.map((e) => e.type)).toEqual(['text', 'tool_call', 'tool_call', 'done']);
      expect(events[1]).toEqual({
        type: 'tool_call',
        call: { id: 'c_a', name: 'get_item', arguments: { key: 'X-1' } },
      });
      expect(events[2]).toEqual({
        type: 'tool_call',
        call: { id: 'c_b', name: 'move', arguments: { to: 'Review' } },
      });
      expect(done(events).response).toMatchObject({
        finish: 'tool_calls',
        toolCalls: [
          { id: 'c_a', name: 'get_item' },
          { id: 'c_b', name: 'move' },
        ],
      });
    });

    it('reads a call sent whole in one delta (single style) and arguments sent as an object', async () => {
      const events = await chat([
        sse(
          call(0, { id: 'c_a', function: { name: 'one', arguments: '{"a":1}' } }),
          call(1, { id: 'c_b', function: { name: 'two', arguments: { b: 2 } } }),
          chunk({}, 'tool_calls'),
        ),
      ]);
      expect(done(events).response.toolCalls).toEqual([
        { id: 'c_a', name: 'one', arguments: { a: 1 } },
        { id: 'c_b', name: 'two', arguments: { b: 2 } },
      ]);
    });

    it('keeps arguments that are not JSON as the raw text, and empty ones as {}', async () => {
      const events = await chat([
        sse(
          call(0, { id: 'c_a', function: { name: 'bad', arguments: '{"unterminated' } }),
          call(1, { id: 'c_b', function: { name: 'none', arguments: '' } }),
          chunk({}, 'tool_calls'),
        ),
      ]);
      expect(done(events).response.toolCalls).toEqual([
        { id: 'c_a', name: 'bad', arguments: '{"unterminated' },
        { id: 'c_b', name: 'none', arguments: {} },
      ]);
    });

    it('gives a call with no id one that is unique to the reply', async () => {
      const make = async () =>
        done(
          await chat([
            sse(call(0, { function: { name: 'a', arguments: '{}' } }), chunk({}, 'tool_calls')),
          ]),
        ).response.toolCalls[0]?.id;
      const first = await make();
      expect(first).toMatch(/^call_[0-9a-f]{8}_0$/);
      expect(await make()).not.toBe(first);
    });

    it('treats a new id on a known index as another call (servers that send index 0 for every call)', async () => {
      const events = await chat([
        sse(
          call(0, { id: 'c_a', function: { name: 'one', arguments: '{"a":1}' } }),
          call(0, { id: 'c_b', function: { name: 'two', arguments: '{"b":2}' } }),
          chunk({}, 'tool_calls'),
        ),
      ]);
      expect(done(events).response.toolCalls.map((c) => c.id)).toEqual(['c_a', 'c_b']);
    });

    it('follows the id when the server sends no index, and ignores a name repeated in later deltas', async () => {
      const events = await chat([
        sse(
          chunk({ tool_calls: [{ id: 'c_a', function: { name: 'move', arguments: '{"k"' } }] }),
          chunk({ tool_calls: [{ id: 'c_a', function: { name: 'move', arguments: ':1}' } }] }),
          chunk({ tool_calls: [{ id: 'c_a', function: { name: 'move', arguments: '' } }] }),
          chunk({}, 'tool_calls'),
        ),
      ]);
      expect(done(events).response.toolCalls).toEqual([
        { id: 'c_a', name: 'move', arguments: { k: 1 } },
      ]);
    });

    it('never joins names: the first non-empty name wins (two id-less calls on one index merge, but keep one name)', async () => {
      const events = await chat([
        sse(
          call(0, { function: { name: 'f', arguments: '{}' } }),
          call(0, { function: { name: 'g', arguments: '{}' } }),
          chunk({}, 'tool_calls'),
        ),
      ]);
      expect(done(events).response.toolCalls.map((c) => c.name)).toEqual(['f']);
      const pieces = await chat([
        sse(
          call(0, { id: 'c1', function: { name: 'mo', arguments: '{}' } }),
          call(0, { function: { name: 've' } }),
          chunk({}, 'tool_calls'),
        ),
      ]);
      expect(done(pieces).response.toolCalls.map((c) => c.name)).toEqual(['mo']);
    });

    describe('limits (H1)', () => {
      const idOnly = (id: string): Record<string, unknown> =>
        chunk({ tool_calls: [{ id, function: { arguments: '1' } }] });

      it('matches calls by id with a map: 200 000 id-only deltas over 100 calls finish (linear)', async () => {
        const pieces: string[] = [];
        for (let part = 0; part < 100; part++) {
          let body = '';
          for (let i = 0; i < 2000; i++) {
            body += `data: {"choices":[{"delta":{"tool_calls":[{"id":"c${(part * 2000 + i) % 100}","function":{"arguments":"a"}}]}}]}\n\n`;
          }
          pieces.push(body);
        }
        pieces.push(sse(chunk({}, 'tool_calls')));
        const events = await chat(pieces);
        const calls = done(events).response.toolCalls;
        expect(calls).toHaveLength(100);
        // 2 000 deltas per id, each adding "a" to the arguments text (not JSON, so kept raw).
        expect(calls[0]?.arguments).toBe('a'.repeat(2000));
      });

      it('accepts 128 distinct calls and fails the stream at the 129th (by id and by index)', async () => {
        const make = (n: number, byIndex: boolean): string[] => [
          sse(
            ...Array.from({ length: n }, (_v, i) =>
              byIndex
                ? chunk({ tool_calls: [{ index: i, id: `c${i}`, function: { name: 'f' } }] })
                : idOnly(`c${i}`),
            ),
            chunk({}, 'tool_calls'),
          ),
        ];
        for (const byIndex of [false, true]) {
          expect(done(await chat(make(128, byIndex))).response.toolCalls).toHaveLength(128);
          const events = await chat(make(129, byIndex));
          expect(failed(events).error).toMatchObject({
            code: 'provider_bad_output',
            message: 'The provider stream has too many tool calls',
          });
        }
      });
    });

    it('is a plain stop when the finish says tool_calls and no call arrived', async () => {
      const events = await chat([sse(chunk({ content: 'x' }, 'tool_calls'))]);
      expect(done(events).response.finish).toBe('stop');
    });
  });

  it('keeps reasoning text for the final response and never sends it as text', async () => {
    const events = await chat([
      sse(
        chunk({ reasoning_content: 'think ' }),
        chunk({ reasoning_content: 'hard' }),
        chunk({ content: 'answer' }),
        chunk({}, 'stop'),
      ),
    ]);
    expect(textOf(events)).toBe('answer');
    expect(done(events).response.reasoning).toEqual([
      { type: 'reasoning_text', text: 'think hard' },
    ]);
    const other = await chat([sse(chunk({ reasoning: 'hm' }), chunk({ content: 'a' }, 'stop'))]);
    expect(done(other).response.reasoning).toEqual([{ type: 'reasoning_text', text: 'hm' }]);
  });

  it.each([
    ['length', 'length'],
    ['content_filter', 'filtered'],
    ['stop', 'stop'],
    ['weird', 'stop'],
  ])('maps the finish reason %s to %s', async (reason, expected) => {
    const events = await chat([sse(chunk({ content: 'x' }, reason))]);
    expect(done(events).response.finish).toBe(expected);
  });

  it('is an error, not a done, when the chunk finishes with finish_reason "error" and no error object (B-L2)', async () => {
    const events = await chat([sse(chunk({ content: 'ab' }), chunk({}, 'error'))]);
    expectOneTerminal(events);
    expect(failed(events)).toMatchObject({
      partialText: 'ab',
      error: { code: 'provider_error', message: 'The provider ended the reply with an error' },
    });
  });

  it('reports a refusal as filtered', async () => {
    const events = await chat([sse(chunk({ refusal: 'I cannot' }, 'stop'))]);
    expect(done(events).response).toMatchObject({ text: '', finish: 'filtered' });
  });

  it('reads the chunk of a server that ignores stream and sends a whole message line by line', async () => {
    const whole = {
      choices: [{ message: { role: 'assistant', content: 'whole' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    };
    const events = await chat([ndjson(whole)], { contentType: 'application/x-ndjson' });
    expect(done(events).response).toMatchObject({ text: 'whole', usage: { input: 5 } });
  });
});

describe('format detection by the driver', () => {
  const body = [chunk({ content: 'Hi' }), chunk({}, 'stop'), usageChunk()];

  it('uses SSE for event-stream, NDJSON for ndjson and jsonl', async () => {
    const viaSse = await chat([sse(...body, '[DONE]')], { contentType: 'text/event-stream' });
    expect(done(viaSse).streamFormat).toBe('sse');
    for (const contentType of ['application/x-ndjson', 'application/jsonl']) {
      const viaNdjson = await chat([ndjson(...body)], { contentType });
      expect(done(viaNdjson)).toMatchObject({ streamFormat: 'ndjson', response: { text: 'Hi' } });
    }
  });

  it('reads a JSON reply as a whole reply: detected none, text and tool calls as events', async () => {
    const whole = JSON.stringify({
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'all at once',
            tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"a":1}' } }],
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 9, completion_tokens: 3 },
    });
    for (const split of [[whole], [whole.slice(0, 20), whole.slice(20)]]) {
      const events = await chat(split, { contentType: 'application/json' });
      expect(events.map((e) => e.type)).toEqual(['text', 'tool_call', 'done']);
      expect(done(events)).toMatchObject({
        streamFormat: 'none',
        response: { text: 'all at once', finish: 'tool_calls', usage: { input: 9, output: 3 } },
      });
    }
  });

  it('reads a pretty-printed JSON reply (many lines) as a whole reply', async () => {
    const whole = JSON.stringify(
      { choices: [{ message: { content: 'pretty' }, finish_reason: 'stop' }] },
      null,
      2,
    );
    const events = await chat([whole.slice(0, 30), whole.slice(30)], {
      contentType: 'application/json',
    });
    expect(done(events)).toMatchObject({ streamFormat: 'none', response: { text: 'pretty' } });
  });

  it('reads NDJSON that is labelled application/json as NDJSON, from its first line', async () => {
    const events = await chat([ndjson(...body)], { contentType: 'application/json' });
    expect(done(events)).toMatchObject({ streamFormat: 'ndjson', response: { text: 'Hi' } });
    // Text is still sent live, one event per delta, not as one block at the end.
    const split = await chat([ndjson(body[0]), ndjson(body[1], body[2])], {
      contentType: 'application/json',
    });
    expect(split.map((e) => e.type)).toEqual(['text', 'done']);
  });

  it('turns a JSON body with an error object into a provider error, not data', async () => {
    const events = await chat(
      [
        JSON.stringify({
          error: { message: 'Incorrect API key provided', code: 'invalid_api_key' },
        }),
      ],
      { contentType: 'application/json' },
    );
    expect(events).toHaveLength(1);
    expect(failed(events)).toMatchObject({
      streamFormat: 'none',
      error: { code: 'provider_auth' },
    });
  });

  it('is provider_bad_output for a JSON body that is not JSON', async () => {
    const events = await chat(['<html>bad gateway</html>'], { contentType: 'application/json' });
    expect(failed(events).error).toMatchObject({
      code: 'provider_bad_output',
      message: 'The provider reply is not valid JSON',
    });
  });

  it.each([
    ['data:', sse(...body, '[DONE]')],
    ['a comment', `: processing\n\n${sse(...body, '[DONE]')}`],
    ['event:', `event: message\n${sse(...body)}`],
    ['id:', `id: 1\n${sse(...body)}`],
    ['blank lines first', `\n\n${sse(...body)}`],
  ])(
    'reads a body that starts with %s as SSE even under an application/json label (B-L1)',
    async (_name, text) => {
      const events = await chat([text], { contentType: 'application/json' });
      expect(done(events)).toMatchObject({ streamFormat: 'sse', response: { text: 'Hi' } });
    },
  );

  it('leaves streamFormat off an error raised before the format was known, and sets it after (B-L3)', async () => {
    const early: [string, StreamStep[], RunOptions][] = [
      ['an empty body', [], { contentType: 'text/event-stream' }],
      ['blank bytes only', ['\n \n'], {}],
      ['HTML', ['<html>bad gateway</html>'], {}],
      ['a read error before any byte', [{ error: modelError('provider_timeout', 'idle') }], {}],
      ['too many blank bytes', [' '.repeat(70 * 1024)], {}],
    ];
    for (const [, steps, options] of early) {
      const events = await chat(steps, options);
      expect(failed(events).streamFormat).toBeUndefined();
    }
    const after = await chat([sse(chunk({ content: 'a' }), { error: { message: 'x' } })]);
    expect(failed(after).streamFormat).toBe('sse');
    const whole = await chat([JSON.stringify({ error: { message: 'x' } })], {
      contentType: 'application/json',
    });
    expect(failed(whole).streamFormat).toBe('none');
  });

  describe('with a content type that says nothing, the first bytes decide', () => {
    it.each([
      ['SSE', () => sse(...body, '[DONE]'), 'sse'],
      ['SSE after a comment and blank lines', () => `\n\n: hi\n\n${sse(...body)}`, 'sse'],
      ['SSE after a byte order mark', () => `\ufeff${sse(...body)}`, 'sse'],
      ['NDJSON', () => ndjson(...body), 'ndjson'],
      ['NDJSON after blank lines', () => `\r\n\r\n${ndjson(...body)}`, 'ndjson'],
    ] as const)('%s', async (_name, make, expected) => {
      for (const contentType of [undefined, 'text/plain', 'application/octet-stream']) {
        const events = await chat([make()], contentType === undefined ? {} : { contentType });
        expect(done(events)).toMatchObject({ streamFormat: expected, response: { text: 'Hi' } });
      }
    });

    it('waits for enough bytes: a first chunk of one character', async () => {
      const text = sse(...body);
      const events = await chat(
        [...text].map((c) => c),
        {},
      );
      expect(done(events)).toMatchObject({ streamFormat: 'sse', response: { text: 'Hi' } });
    });

    it('reads a whole JSON body', async () => {
      const whole = JSON.stringify({
        choices: [{ message: { content: 'plain' }, finish_reason: 'stop' }],
      });
      const events = await chat([whole], {});
      expect(done(events)).toMatchObject({ streamFormat: 'none', response: { text: 'plain' } });
    });

    it('gives up on bytes that are neither', async () => {
      const events = await chat(['<html><body>Bad gateway</body></html>'], {});
      expect(failed(events).error).toMatchObject({ code: 'provider_bad_output' });
      expect(failed(events).error.message).toMatch(/neither an event stream nor JSON/);
    });
  });

  describe('forced modes parse with that parser whatever the content type says', () => {
    it('sse on a body labelled ndjson or json', async () => {
      for (const contentType of ['application/x-ndjson', 'application/json', 'text/plain']) {
        const events = await chat([sse(...body, '[DONE]')], { contentType, streamFormat: 'sse' });
        expect(done(events)).toMatchObject({ streamFormat: 'sse', response: { text: 'Hi' } });
      }
    });

    it('ndjson on a body labelled event-stream, json or nothing', async () => {
      for (const contentType of ['text/event-stream', 'application/json', undefined]) {
        const events = await chat([ndjson(...body)], {
          ...(contentType === undefined ? {} : { contentType }),
          streamFormat: 'ndjson',
        });
        expect(done(events)).toMatchObject({ streamFormat: 'ndjson', response: { text: 'Hi' } });
      }
    });

    it('sse on a body that is JSON, not events, is an error that says so', async () => {
      const events = await chat([JSON.stringify({ choices: [] })], {
        contentType: 'application/json',
        streamFormat: 'sse',
      });
      expect(failed(events).error).toMatchObject({
        code: 'provider_bad_output',
        message: 'The provider stream carried no events',
      });
    });
  });
});

describe('a reply that stays blank while the format is undecided (M2)', () => {
  const kib = ' '.repeat(1023) + '\n';

  it.each([undefined, 'text/plain', 'application/json'])(
    'refuses 8 MiB of blanks in 1 KiB chunks at once, with content type %s',
    async (contentType) => {
      const reader = input(
        Array.from({ length: 8192 }, () => kib),
        contentType === undefined ? {} : { contentType },
      );
      const events = await collectEvents(readChatCompletionsStream(reader));
      expect(failed(events).error).toMatchObject({
        code: 'provider_bad_output',
        message: 'The provider reply starts with too many blank bytes',
      });
      // Stopped at the cap, 64 KiB, not at the end of the body.
      expect(reader.stream.reads).toBeLessThanOrEqual(70);
    },
  );

  it('does a linear amount of work just under the cap: 60 KiB in one-byte chunks, then a reply', async () => {
    const blanks = Array.from({ length: 60 * 1024 }, () => ' ');
    const started = Date.now();
    const events = await chat(
      [...blanks, '\n', sse(chunk({ content: 'ok' }), chunk({}, 'stop'), usageChunk())],
      {},
    );
    expect(done(events).response.text).toBe('ok');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('counts a byte order mark with the blanks and still reads the reply after it', async () => {
    const events = await chat(
      [new Uint8Array([0xef, 0xbb, 0xbf]), '  \n', sse(chunk({ content: 'ok' }, 'stop'))],
      {},
    );
    expect(done(events)).toMatchObject({ streamFormat: 'sse', response: { text: 'ok' } });
  });

  it('a long first line without a line end is read once, not again for every chunk', async () => {
    const big = JSON.stringify({
      choices: [{ message: { content: 'x'.repeat(2_000_000) }, finish_reason: 'stop' }],
    });
    const pieces: string[] = [];
    for (let at = 0; at < big.length; at += 1024) pieces.push(big.slice(at, at + 1024));
    const events = await chat(pieces, { contentType: 'application/json' });
    expect(done(events).response.text).toHaveLength(2_000_000);
  });
});

describe('Responses streams', () => {
  let seq = 0;
  const event = (type: string, data: Record<string, unknown> = {}): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data, sequence_number: seq++ })}\n\n`;
  const envelope = (
    status: string,
    output: unknown[] = [],
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    id: 'resp_1',
    object: 'response',
    status,
    output,
    error: null,
    incomplete_details: null,
    ...extra,
  });
  const message = (text: string): Record<string, unknown> => ({
    type: 'message',
    id: 'msg_1',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  });
  const reasoningItem = {
    type: 'reasoning',
    id: 'rs_1',
    summary: [{ type: 'summary_text', text: 'hm' }],
    encrypted_content: 'enc_opaque_abc==',
  };
  const functionCall = {
    type: 'function_call',
    id: 'fc_1',
    call_id: 'call_1',
    name: 'get_item',
    arguments: '{"key":"X-1"}',
    status: 'completed',
  };
  const usage = {
    input_tokens: 2000,
    output_tokens: 7,
    input_tokens_details: { cached_tokens: 1800 },
  };

  function fullStream(): string {
    const output = [reasoningItem, message('Hello'), functionCall];
    return (
      event('response.created', { response: envelope('in_progress') }) +
      event('response.in_progress', { response: envelope('in_progress') }) +
      event('response.output_item.added', {
        output_index: 0,
        item: { type: 'reasoning', id: 'rs_1', summary: [] },
      }) +
      event('response.reasoning_summary_text.delta', { output_index: 0, delta: 'hm' }) +
      event('response.output_item.done', { output_index: 0, item: reasoningItem }) +
      event('response.output_item.added', {
        output_index: 1,
        item: { ...message(''), status: 'in_progress', content: [] },
      }) +
      event('response.output_text.delta', { output_index: 1, item_id: 'msg_1', delta: 'Hel' }) +
      event('response.output_text.delta', { output_index: 1, item_id: 'msg_1', delta: 'lo' }) +
      event('response.output_text.done', { output_index: 1, item_id: 'msg_1', text: 'Hello' }) +
      event('response.output_item.done', { output_index: 1, item: message('Hello') }) +
      event('response.output_item.added', {
        output_index: 2,
        item: { ...functionCall, status: 'in_progress', arguments: '' },
      }) +
      event('response.function_call_arguments.delta', {
        output_index: 2,
        item_id: 'fc_1',
        delta: '{"key":',
      }) +
      event('response.function_call_arguments.delta', {
        output_index: 2,
        item_id: 'fc_1',
        delta: '"X-1"}',
      }) +
      event('response.function_call_arguments.done', {
        output_index: 2,
        item_id: 'fc_1',
        arguments: '{"key":"X-1"}',
      }) +
      event('response.output_item.done', { output_index: 2, item: functionCall }) +
      event('response.completed', { response: envelope('completed', output, { usage }) })
    );
  }

  it('sends text deltas, then the complete tool call, then done built from the final response', async () => {
    const events = await responses([fullStream()]);
    expect(events.map((e) => e.type)).toEqual(['text', 'text', 'tool_call', 'done']);
    expect(events[2]).toEqual({
      type: 'tool_call',
      call: { id: 'call_1', name: 'get_item', arguments: { key: 'X-1' } },
    });
    expect(done(events)).toEqual({
      type: 'done',
      streamFormat: 'sse',
      response: {
        text: 'Hello',
        toolCalls: [{ id: 'call_1', name: 'get_item', arguments: { key: 'X-1' } }],
        // The item exactly as received, encrypted_content intact (REQ-PROV-06).
        reasoning: [reasoningItem],
        usage: { input: 2000, output: 7, cached: 1800, estimated: false },
        finish: 'tool_calls',
      },
    });
  });

  it('builds the response with parseResponsesObject: the same result as the whole object', async () => {
    const { parseResponsesObject } = await import('./responses.js');
    const output = [reasoningItem, message('Hello'), functionCall];
    const whole = parseResponsesObject(envelope('completed', output, { usage }), '');
    if (!whole.ok) throw new Error('no parse');
    expect(done(await responses([fullStream()])).response).toEqual(whole.value);
  });

  it('reads the same events as NDJSON, from the type in the payload', async () => {
    const lines = fullStream()
      .split('\n\n')
      .filter((block) => block !== '')
      .map((block) => block.split('\ndata: ')[1] ?? '');
    const events = await responses([`${lines.join('\n')}\n`], {
      contentType: 'application/x-ndjson',
    });
    expect(done(events)).toMatchObject({ streamFormat: 'ndjson', response: { text: 'Hello' } });
  });

  it('takes the event type from the SSE event name when the payload has none', async () => {
    const events = await responses([
      'event: response.output_text.delta\ndata: {"delta":"Hi"}\n\n' +
        `event: response.completed\ndata: ${JSON.stringify({
          response: envelope('completed', [message('Hi')], { usage }),
        })}\n\n`,
    ]);
    expect(done(events).response.text).toBe('Hi');
  });

  it('maps response.incomplete to the finish the response says', async () => {
    const cut = await responses([
      event('response.output_text.delta', { delta: 'cu' }) +
        event('response.incomplete', {
          response: envelope('incomplete', [message('cu')], {
            incomplete_details: { reason: 'max_output_tokens' },
            usage,
          }),
        }),
    ]);
    expect(done(cut).response).toMatchObject({ text: 'cu', finish: 'length' });
    const filtered = await responses([
      event('response.incomplete', {
        response: envelope('incomplete', [message('')], {
          incomplete_details: { reason: 'content_filter' },
        }),
      }),
    ]);
    expect(done(filtered).response.finish).toBe('filtered');
  });

  it('rebuilds the output from the finished items when the final response has none', async () => {
    const stream =
      event('response.output_item.done', { output_index: 0, item: reasoningItem }) +
      event('response.output_text.delta', { delta: 'Hello' }) +
      event('response.output_item.done', { output_index: 1, item: message('Hello') }) +
      event('response.output_item.done', { output_index: 2, item: functionCall }) +
      event('response.completed', { response: envelope('completed', [], { usage }) });
    const events = await responses([stream]);
    expect(done(events).response).toMatchObject({
      text: 'Hello',
      reasoning: [reasoningItem],
      toolCalls: [{ id: 'call_1' }],
      finish: 'tool_calls',
    });
  });

  it('keeps text that came only as deltas when the final response has no output', async () => {
    const stream =
      event('response.output_text.delta', { delta: 'only ' }) +
      event('response.output_text.delta', { delta: 'deltas' }) +
      event('response.completed', { response: envelope('completed', []) });
    expect(done(await responses([stream])).response.text).toBe('only deltas');
  });

  it('sends the text of the final response when no delta carried it', async () => {
    const stream = event('response.completed', {
      response: envelope('completed', [message('no deltas')], { usage }),
    });
    const events = await responses([stream]);
    expect(events.map((e) => e.type)).toEqual(['text', 'done']);
    expect(textOf(events)).toBe('no deltas');
  });

  it('builds a call from its added item and argument deltas when the done event is missing', async () => {
    const stream =
      event('response.output_item.added', {
        output_index: 0,
        item: { ...functionCall, arguments: '' },
      }) +
      event('response.function_call_arguments.delta', {
        output_index: 0,
        item_id: 'fc_1',
        delta: '{"key":"X-2"}',
      }) +
      event('response.completed', { response: envelope('completed', []) });
    expect(done(await responses([stream])).response.toolCalls).toEqual([
      { id: 'call_1', name: 'get_item', arguments: { key: 'X-2' } },
    ]);
  });

  it('counts a stream with every item done and no terminal event as completed (design 9.4)', async () => {
    const stream =
      event('response.output_item.added', {
        output_index: 0,
        item: { ...message(''), content: [] },
      }) +
      event('response.output_text.delta', { delta: 'Hi' }) +
      event('response.output_item.done', { output_index: 0, item: message('Hi') });
    const events = await responses([stream]);
    expect(done(events).response).toMatchObject({
      text: 'Hi',
      finish: 'stop',
      usage: { estimated: true },
    });
  });

  it('is a failure when an announced item never finished and no terminal event came', async () => {
    const stream =
      event('response.output_item.added', {
        output_index: 0,
        item: { ...message(''), content: [] },
      }) + event('response.output_text.delta', { delta: 'Hi' });
    const events = await responses([stream]);
    expect(failed(events)).toMatchObject({ partialText: 'Hi', error: { code: 'provider_error' } });
  });

  describe('failures', () => {
    it('an error event is a failure, with the provider message in the redacted prefix', async () => {
      const events = await responses([
        event('response.output_text.delta', { delta: 'ab' }) +
          event('error', { code: 'server_error', message: 'the model fell over', param: null }),
      ]);
      expectOneTerminal(events);
      expect(failed(events)).toMatchObject({
        partialText: 'ab',
        error: { code: 'provider_error' },
      });
      expect(failed(events).error.bodyPrefix).toContain('the model fell over');
    });

    it('response.failed is a failure that reads the error of the response', async () => {
      const events = await responses([
        event('response.failed', {
          response: envelope('failed', [], {
            error: { code: 'invalid_api_key', message: 'Incorrect API key provided' },
          }),
        }),
      ]);
      expect(failed(events).error).toMatchObject({ code: 'provider_auth' });
    });

    it('a context overflow in a failed response keeps its code', async () => {
      const events = await responses([
        event('response.failed', {
          response: envelope('failed', [], {
            error: {
              code: 'context_length_exceeded',
              message: "This model's maximum context length is 4096 tokens.",
            },
          }),
        }),
      ]);
      expect(failed(events).error.code).toBe('provider_context_overflow');
    });

    it('ends at response.completed: nothing after it is read, so a held-open connection is no wait', async () => {
      const reader = input(
        [
          event('response.output_text.delta', { delta: 'Hi' }) +
            event('response.completed', {
              response: envelope('completed', [message('Hi')], { usage }),
            }),
          event('error', { code: 'server_error', message: 'never read' }),
          { hang: true },
        ],
        { contentType: 'text/event-stream' },
      );
      const events = await collectEvents(readResponsesStream(reader));
      expect(done(events).response.text).toBe('Hi');
      // The error after it is drained with the rest of the body, never parsed.
      expect(events.some((e) => e.type === 'error')).toBe(false);
    });

    it('ends at response.incomplete the same way', async () => {
      const reader = input(
        [
          event('response.incomplete', {
            response: envelope('incomplete', [message('cu')], {
              incomplete_details: { reason: 'max_output_tokens' },
            }),
          }),
          { hang: true },
        ],
        { contentType: 'text/event-stream' },
      );
      const events = await collectEvents(readResponsesStream(reader));
      expect(done(events).response).toMatchObject({ text: 'cu', finish: 'length' });
    });

    it('an error event before the terminal event is a failure', async () => {
      const events = await responses([
        event('response.output_text.delta', { delta: 'Hi' }) +
          event('error', { code: 'server_error', message: 'early failure' }) +
          event('response.completed', { response: envelope('completed', [message('Hi')]) }),
      ]);
      expect(failed(events).error.bodyPrefix).toContain('early failure');
    });

    it('accepts 128 output items and fails the stream at the 129th (H1)', async () => {
      const items = (n: number): string =>
        Array.from(
          { length: n },
          (_v, i) =>
            event('response.output_item.added', {
              output_index: i,
              item: { type: 'message', id: `m${i}`, content: [] },
            }) +
            event('response.output_item.done', {
              output_index: i,
              item: { ...message('x'), id: `m${i}` },
            }),
        ).join('') +
        event('response.completed', { response: envelope('completed', [message('x')]) });
      expect(done(await responses([items(128)])).response.text).toBe('x');
      expect(failed(await responses([items(129)])).error).toMatchObject({
        code: 'provider_bad_output',
        message: 'The provider stream has too many output items',
      });
    });

    it('keeps two items that carry no id and no output_index apart (L4)', async () => {
      const call = (id: string, name: string): Record<string, unknown> => ({
        type: 'function_call',
        call_id: id,
        name,
        arguments: '',
      });
      const stream =
        event('response.output_item.added', { item: call('c1', 'first') }) +
        event('response.function_call_arguments.delta', { delta: '{"a":1}' }) +
        event('response.output_item.done', {
          item: { ...call('c1', 'first'), arguments: '{"a":1}' },
        }) +
        event('response.output_item.added', { item: call('c2', 'second') }) +
        event('response.function_call_arguments.delta', { delta: '{"b":2}' }) +
        event('response.completed', { response: envelope('completed', []) });
      expect(done(await responses([stream])).response.toolCalls).toEqual([
        { id: 'c1', name: 'first', arguments: { a: 1 } },
        { id: 'c2', name: 'second', arguments: { b: 2 } },
      ]);
    });

    it('when the final text is not an extension of the deltas, done.response.text is the authoritative text (L3)', async () => {
      const events = await responses([
        event('response.output_text.delta', { delta: 'Hello ' }) +
          event('response.completed', { response: envelope('completed', [message('Hello')]) }),
      ]);
      // Text events only append and cannot take back "Hello ": the consumer replaces it with done's text.
      expect(textOf(events)).toBe('Hello ');
      expect(done(events).response.text).toBe('Hello');
      expect(events.at(-1)?.type).toBe('done');
    });

    it('a completed response that carries an error object is a failure', async () => {
      const events = await responses([
        event('response.completed', {
          response: envelope('completed', [], { error: { message: 'inside' } }),
        }),
      ]);
      expect(failed(events).error.bodyPrefix).toContain('inside');
    });

    it('an {error} payload without a type is a failure', async () => {
      const events = await responses([sse({ error: { message: 'plain error' } })]);
      expect(failed(events).error.bodyPrefix).toContain('plain error');
    });

    it('a stream that ends before any terminal event is a failure with the partial text', async () => {
      const events = await responses([event('response.output_text.delta', { delta: 'par' })]);
      expect(failed(events)).toMatchObject({ partialText: 'par' });
    });

    it('a response that is still in progress at its terminal event is provider_bad_output', async () => {
      const events = await responses([
        event('response.completed', { response: envelope('in_progress') }),
      ]);
      expect(failed(events).error.code).toBe('provider_bad_output');
    });
  });

  it('a whole JSON reply under application/json is read as a whole reply', async () => {
    const whole = JSON.stringify(envelope('completed', [message('whole')], { usage }));
    const events = await responses([whole], { contentType: 'application/json' });
    expect(done(events)).toMatchObject({ streamFormat: 'none', response: { text: 'whole' } });
  });

  it('a whole response object as an NDJSON line is read as the final response', async () => {
    const events = await responses([ndjson(envelope('completed', [message('line')], { usage }))], {
      contentType: 'application/x-ndjson',
    });
    expect(done(events)).toMatchObject({ response: { text: 'line', usage: { input: 2000 } } });
  });

  it('is provider_bad_output for an empty body', async () => {
    const events = await responses([], { contentType: 'text/event-stream' });
    expect(failed(events).error).toMatchObject({ code: 'provider_bad_output' });
  });

  it('is provider_bad_output for a stream of only events that tell nothing', async () => {
    const events = await responses([
      event('response.created', { response: envelope('in_progress') }) + 'data: [DONE]\n\n',
    ]);
    // Seen, but never finished: a failure, not an invented empty reply.
    expect(failed(events).error.code).toBe('provider_error');
  });
});

// ---------------------------------------------------------------------------------------------
// The driver is format-neutral: a reducer for Ollama's native NDJSON, on the fake server
// ---------------------------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Ollama `/api/chat` lines: `{message:{content}, done:false}` ... `{done:true, prompt_eval_count, eval_count}`. */
function ollamaReducer(): StreamReducer {
  let text = '';
  let finished: Record<string, unknown> | undefined;
  return {
    accept(payload, raw) {
      if (hasErrorPayload(payload.error)) return { error: errorInSuccessfulReply(raw) };
      if (payload.done === true) finished = payload;
      const message = isRecord(payload.message) ? payload.message : {};
      const piece = typeof message.content === 'string' ? message.content : '';
      text += piece;
      // The `done` line is the last one: a server may keep the connection open after it.
      const end = payload.done === true ? { end: true as const } : {};
      return piece === '' ? end : { delta: piece, ...end };
    },
    finish() {
      if (finished === undefined) return err(truncatedStreamError());
      const response: ModelResponse = {
        text,
        toolCalls: [],
        reasoning: [],
        usage: {
          input: Number(finished.prompt_eval_count ?? 0),
          output: Number(finished.eval_count ?? 0),
          cached: 0,
          estimated: false,
        },
        finish: 'stop',
      };
      return ok(response);
    },
  };
}

describe('Ollama native NDJSON (the framing of a third format)', () => {
  let fake: FakeLlm | undefined;
  let runtime: ModelRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await fake?.stop();
    fake = undefined;
  });

  async function start(reply: Parameters<typeof textReply>[1], text = 'héllo 😀 世界 ✓ done') {
    fake = await startFakeLlm({
      scripts: [{ reply: textReply(text, { chunkSize: 100, ...reply }) }],
    });
    const adapter = {
      ...chatCompletionsAdapter,
      readStream: (reader: StreamReaderInput) =>
        readFramedStream(reader, {
          parseReply: parseChatCompletionsReply,
          createReducer: ollamaReducer,
        }),
    };
    const fx = providerFixture(fake.baseUrl, { settings: { path: '/api/chat' } });
    const created = createModelRuntime({
      network: { caBundlePaths: [] },
      keys: { encryptionKey: fx.key },
      adapters: [adapter],
    });
    if (!created.ok) throw new Error(created.error.message);
    runtime = created.value;
    return { fx, client: created.value.client };
  }

  it('is detected from application/x-ndjson and read line by line', async () => {
    const { client, fx } = await start({ usage: { promptTokens: 21, completionTokens: 5 } });
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(done(events)).toMatchObject({
      streamFormat: 'ndjson',
      response: { text: 'héllo 😀 世界 ✓ done', usage: { input: 21, output: 5 } },
    });
    expect(fake?.requests[0]?.path).toBe('/v1/api/chat');
  });

  it.each([
    ['splitWrites 1', { splitWrites: 1 }],
    ['random-seeded splits', { splitWrites: 'random-seeded' as const }],
    ['crlf', { crlf: true }],
    [
      'everything',
      { splitWrites: 'random-seeded' as const, crlf: true, comments: true, multilineData: true },
    ],
  ])('survives hostile framing: %s', async (_name, framing) => {
    const { client, fx } = await start({ framing });
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(done(events).response.text).toBe('héllo 😀 世界 ✓ done');
    expect(textOf(events)).toBe('héllo 😀 世界 ✓ done');
  });

  it('a mid-stream {error} line is a failure, even with a large afterFrames', async () => {
    const { client, fx } = await start({
      streamError: { afterFrames: 999, message: 'ollama broke' },
    });
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expectOneTerminal(events);
    expect(failed(events).error.bodyPrefix).toContain('ollama broke');
  });

  it('a dropped connection is an error with the partial text, and is not retried', async () => {
    const { client, fx } = await start({ disconnectAfter: 2, chunkSize: 4 }, 'abcdefghijkl');
    const events = await collectEvents(
      client.stream(
        { ...fx.config, provider: { ...fx.config.provider, maxRetries: 3 } },
        modelRequest(),
      ),
    );
    expectOneTerminal(events);
    expect(failed(events).partialText).toBe('abcdefgh');
    expect(fake?.requests).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------
// Through ModelClient and a server that sends exact bytes
// ---------------------------------------------------------------------------------------------

describe('ModelClient.stream against a raw server', () => {
  let raw: RawServer | undefined;
  let runtime: ModelRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await raw?.stop();
    raw = undefined;
  });

  async function start(
    reply: Parameters<typeof startRawServer>[0],
    settings: Parameters<typeof providerFixture>[1] = {},
    runtimeOptions: {
      streamTailGraceMs?: number;
      streamDrainMs?: number;
      adapters?: FormatAdapter[];
    } = {},
  ) {
    raw = await startRawServer(reply);
    const fx = providerFixture(raw.baseUrl, settings);
    const created = createModelRuntime({
      network: { caBundlePaths: [] },
      keys: { encryptionKey: fx.key },
      httpDeps: { sleep: () => Promise.resolve() },
      ...runtimeOptions,
    });
    if (!created.ok) throw new Error(created.error.message);
    runtime = created.value;
    return { fx, client: created.value.client };
  }

  it('masks the key in an error event that arrives in the last bytes, after the HTTP layer released its secrets', async () => {
    const KEY = 'sk-late-error-0123456789abcdef';
    // The error frame has no blank line after it: it is dispatched when the body has ended, after
    // the stream itself finished and unregistered its secrets. Only the window of ModelClient.stream
    // covers it.
    const { client, fx } = await start(
      {
        contentType: 'text/event-stream',
        chunks: [
          sse(chunk({ content: 'Hi' })),
          `data: ${JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY} for this org` } })}`,
        ],
      },
      { secret: KEY },
    );
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expectOneTerminal(events);
    const error = failed(events);
    expect(JSON.stringify(error)).not.toContain(KEY);
    expect(error.error.bodyPrefix).toContain('[redacted]');
    expect(error.error.code).toBe('provider_auth');
    // The window is gone with the call.
    expect(redact(KEY)).toBe(KEY);
  });

  it('masks the key in the partial text path too: a read error text never carries it', async () => {
    const KEY = 'sk-partial-0123456789abcdef';
    const { client, fx } = await start(
      {
        contentType: 'text/event-stream',
        chunks: [sse(chunk({ content: 'ok' }), { error: { message: `bad ${KEY}` } })],
      },
      { secret: KEY },
    );
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(JSON.stringify(events)).not.toContain(KEY);
    expect(failed(events).partialText).toBe('ok');
  });

  it('detects SSE from the first bytes when the server sends text/plain', async () => {
    const { client, fx } = await start({
      contentType: 'text/plain',
      chunks: [sse(chunk({ content: 'Hi' }), chunk({}, 'stop'), usageChunk(), '[DONE]')],
    });
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(done(events)).toMatchObject({ streamFormat: 'sse', response: { text: 'Hi' } });
  });

  it('honours stream_format ndjson for a body labelled application/json', async () => {
    const { client, fx } = await start(
      {
        contentType: 'application/json',
        chunks: [ndjson(chunk({ content: 'Hi' }), chunk({}, 'stop'), usageChunk())],
      },
      { settings: { streamFormat: 'ndjson' } },
    );
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(done(events)).toMatchObject({ streamFormat: 'ndjson', response: { text: 'Hi' } });
  });

  it('is provider_bad_output for a 2xx with an empty body, and sends no text', async () => {
    const { client, fx } = await start({ contentType: 'application/json', chunks: [] });
    const events = await collectEvents(client.stream(fx.config, modelRequest()));
    expect(events).toHaveLength(1);
    expect(failed(events).error).toMatchObject({ code: 'provider_bad_output' });
    expect(raw?.requests).toBe(1);
  });

  describe('a provider that keeps the connection open after a complete reply (M1)', () => {
    // The idle timeout is 30 s, far beyond the 5 s a test may take: a reply that waited for the body
    // to end would time out the test. No clock is read here, so a slow machine cannot flake it.
    const IDLE = { settings: { timeoutMs: 30_000 } };

    it('Responses: response.completed ends the stream at once', async () => {
      const completed = {
        type: 'response.completed',
        response: {
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'Hi' }],
            },
          ],
          usage: { input_tokens: 10, output_tokens: 1 },
        },
      };
      const { client, fx } = await start(
        {
          contentType: 'text/event-stream',
          hold: true,
          chunks: [
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'Hi' })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
          ],
        },
        { settings: { ...IDLE.settings, apiFormat: 'responses', path: '/responses' } },
      );
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      expect(done(events)).toMatchObject({
        streamFormat: 'sse',
        response: { text: 'Hi', usage: { input: 10, estimated: false } },
      });
    });

    it('Chat: a finish chunk plus the usage chunk ends the stream at once', async () => {
      const { client, fx } = await start(
        {
          contentType: 'text/event-stream',
          hold: true,
          chunks: [sse(chunk({ content: 'Hi' }), chunk({}, 'stop'), usageChunk(10, 1))],
        },
        IDLE,
      );
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      expect(done(events).response).toMatchObject({
        text: 'Hi',
        usage: { input: 10, estimated: false },
      });
    });

    it('Chat: a finish chunk with no usage ends after the grace period, with the usage estimated', async () => {
      const { client, fx } = await start(
        {
          contentType: 'text/event-stream',
          hold: true,
          chunks: [sse(chunk({ content: 'Hi' }), chunk({}, 'stop'))],
        },
        IDLE,
        { streamTailGraceMs: 200 },
      );
      const started = Date.now();
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(150);
      expect(done(events).response).toMatchObject({ text: 'Hi', usage: { estimated: true } });
    });

    it('Chat: an error that arrives inside the grace period is a failure', async () => {
      const { client, fx } = await start(
        {
          contentType: 'text/event-stream',
          hold: true,
          pauseMs: 40,
          chunks: [
            sse(chunk({ content: 'Hi' })),
            sse(chunk({}, 'stop')),
            sse({ error: { message: 'late boom' } }),
          ],
        },
        IDLE,
        { streamTailGraceMs: 5000 },
      );
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      expect(failed(events).error.bodyPrefix).toContain('late boom');
      expect(failed(events).partialText).toBe('Hi');
    });

    it('NDJSON (Ollama native): a done:true line ends the stream at once', async () => {
      const adapter: FormatAdapter = {
        ...chatCompletionsAdapter,
        readStream: (reader: StreamReaderInput) =>
          readFramedStream(reader, {
            parseReply: parseChatCompletionsReply,
            createReducer: ollamaReducer,
          }),
      };
      const { client, fx } = await start(
        {
          contentType: 'application/x-ndjson',
          hold: true,
          chunks: [
            ndjson(
              { message: { role: 'assistant', content: 'Hi' }, done: false },
              {
                message: { role: 'assistant', content: '' },
                done: true,
                prompt_eval_count: 4,
                eval_count: 1,
              },
            ),
          ],
        },
        IDLE,
        { adapters: [adapter] },
      );
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      expect(done(events)).toMatchObject({
        streamFormat: 'ndjson',
        response: { text: 'Hi', usage: { input: 4, output: 1 } },
      });
    });
  });

  describe('draining the body after the reply ended early (B-L5)', () => {
    const finish = sse(chunk({ content: 'Hi' }), chunk({}, 'stop'), usageChunk(10, 1));

    it('reads on to the end of the body so the keep-alive connection is reused', async () => {
      const { client, fx } = await start({
        contentType: 'text/event-stream',
        chunks: [finish, sse('[DONE]')],
      });
      for (let call = 0; call < 3; call++) {
        const events = await collectEvents(client.stream(fx.config, modelRequest()));
        expect(done(events).response.text).toBe('Hi');
        // Let the connection go back to the pool before the next call asks for one.
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      expect(raw?.requests).toBe(3);
      expect(raw?.connections).toBe(1);
    });

    it('ignores an error that arrives while draining: the reply was complete', async () => {
      const { client, fx } = await start({
        contentType: 'text/event-stream',
        pauseMs: 20,
        chunks: [finish, sse({ error: { message: 'after the end' } }), sse('[DONE]')],
      });
      const events = await collectEvents(client.stream(fx.config, modelRequest()));
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(done(events).response.text).toBe('Hi');
    });

    it('cancels when neither [DONE] nor the end arrives: done comes first, then the connection is closed', async () => {
      const { client, fx } = await start(
        { contentType: 'text/event-stream', hold: true, chunks: [finish] },
        {},
        { streamDrainMs: 50 },
      );
      const events: ModelStreamEvent[] = [];
      for await (const event of client.stream(fx.config, modelRequest())) {
        events.push(event);
      }
      expect(events.at(-1)?.type).toBe('done');
      await raw?.closed;
    });
  });

  it('a consumer that breaks out of the loop closes the connection (no sleeps: it waits for the close)', async () => {
    const { client, fx } = await start({
      contentType: 'text/event-stream',
      hold: true,
      chunks: [sse(chunk({ content: 'a' })), sse(chunk({ content: 'b' }))],
    });
    for await (const event of client.stream(fx.config, modelRequest())) {
      expect(event.type).toBe('text');
      break;
    }
    // Resolves when the server sees the socket close; if the stream were not cancelled the held
    // connection would stay open and the test would time out.
    await raw?.closed;
    await runtime?.close();
  });
});

// ---------------------------------------------------------------------------------------------
// Consumer behaviour on a real stream
// ---------------------------------------------------------------------------------------------

describe('a consumer that stops early', () => {
  let fake: FakeLlm | undefined;
  let runtime: ModelRuntime | undefined;

  afterEach(async () => {
    await runtime?.close();
    runtime = undefined;
    await fake?.stop();
    fake = undefined;
  });

  it('ends a cancel in the middle of the stream as cancelled, never as a provider failure', async () => {
    fake = await startFakeLlm({
      scripts: [{ reply: textReply('y'.repeat(600), { chunkSize: 2, chunkDelayMs: 4 }) }],
    });
    const fx = providerFixture(fake.baseUrl);
    const created = createModelRuntime({
      network: { caBundlePaths: [] },
      keys: { encryptionKey: fx.key },
    });
    if (!created.ok) throw new Error(created.error.message);
    runtime = created.value;
    const controller = new AbortController();
    const events: ModelStreamEvent[] = [];
    for await (const event of created.value.client.stream(
      fx.config,
      modelRequest({ signal: controller.signal }),
    )) {
      events.push(event);
      if (events.length === 3) controller.abort();
    }
    expectOneTerminal(events);
    const error = failed(events);
    expect(error.error.cancelled).toBe(true);
    // The HTTP layer reports a cancel under provider_error: only the flag tells, and it is checked first.
    expect(error.error.code).toBe('provider_error');
    expect(failureKind(error.error)).toBe('cancelled');
    expect(error.partialText).toBe(textOf(events));
    expect(textOf(events).length).toBeGreaterThan(0);
  });
});
