import { request as httpRequest } from 'node:http';
import {
  startFakeLlm,
  contextOverflowReply,
  errorReply,
  rateLimitedReply,
  toolCallReply,
} from '../support/fake-llm';
import type { FakeLlm, FakeLlmScript } from '../support/fake-llm';

let fake: FakeLlm | undefined;

afterEach(async () => {
  const f = fake;
  fake = undefined;
  await f?.stop();
  // A request that no script matched fails the test, even when the client swallowed the 422.
  f?.assertNoUnmatched();
});

async function start(
  scripts: FakeLlmScript[],
  options: { window?: number } = {},
): Promise<FakeLlm> {
  fake = await startFakeLlm({ scripts, ...options });
  return fake;
}

async function post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  if (!fake) throw new Error('not started');
  return fetch(`${fake.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-key' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal,
  });
}

interface ChatChunk {
  choices: {
    delta: {
      content?: string;
      reasoning_content?: string;
      tool_calls?: { function: { name?: string; arguments?: string } }[];
    };
    finish_reason: string | null;
  }[];
  usage?: { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number } };
}

interface ResponsesEvent {
  type: string;
  delta?: string;
  sequence_number: number;
  item?: { type: string; encrypted_content?: string };
  response?: {
    usage: { input_tokens: number; input_tokens_details: { cached_tokens: number } };
    output: { type: string }[];
  };
}

interface SseEvent {
  event: string | undefined;
  data: string;
}

function parseSse(text: string): SseEvent[] {
  return text
    .split('\n\n')
    .filter((b) => b.trim() !== '')
    .map((block) => {
      const lines = block.split('\n');
      const event = lines.find((l) => l.startsWith('event: '))?.slice(7);
      const data = lines
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('\n');
      return { event, data };
    });
}

/** Reads a body until it ends or the connection breaks, and returns what arrived. */
async function readPartial(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // the connection was killed: keep what arrived
  }
  return text;
}

function parseNdjson(text: string): Record<string, unknown>[] {
  return text
    .split('\n')
    .filter((l) => l !== '')
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const chatReq = (extra: Record<string, unknown> = {}) => ({
  model: 'm',
  messages: [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hello there' },
  ],
  ...extra,
});

const responsesReq = (extra: Record<string, unknown> = {}) => ({
  model: 'm',
  instructions: 'be brief',
  input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello there' }] }],
  ...extra,
});

describe('Chat Completions', () => {
  it('answers non-stream JSON with usage and records the request body', async () => {
    const f = await start([
      { reply: { text: 'Hi!', usage: { promptTokens: 100, cachedTokens: 80 } } },
    ]);
    const body = chatReq({ temperature: 0.2 });
    const res = await post('/chat/completions', body);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const json = (await res.json()) as {
      choices: { message: { content: string }; finish_reason: string }[];
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        prompt_tokens_details: { cached_tokens: number };
      };
    };
    expect(json.choices[0]?.message.content).toBe('Hi!');
    expect(json.choices[0]?.finish_reason).toBe('stop');
    expect(json.usage.prompt_tokens).toBe(100);
    expect(json.usage.prompt_tokens_details.cached_tokens).toBe(80);
    expect(json.usage.completion_tokens).toBeGreaterThan(0);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0]?.body).toEqual(body);
    expect(f.requests[0]?.lastUser).toBe('hello there');
    expect(f.requests[0]?.headers.authorization).toBe('Bearer test-key');
  });

  it('keeps cached_tokens a subset of prompt tokens', async () => {
    await start([{ reply: { text: 'x', usage: { promptTokens: 50, cachedTokens: 5000 } } }]);
    const res = await post('/chat/completions', chatReq());
    const json = (await res.json()) as {
      usage: { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number } };
    };
    expect(json.usage.prompt_tokens_details.cached_tokens).toBe(50);
    expect(json.usage.prompt_tokens).toBe(50);
  });

  it('returns tool calls with string arguments and finish_reason tool_calls', async () => {
    await start([{ reply: toolCallReply('get_board', { id: 7 }) }]);
    const res = await post(
      '/chat/completions',
      chatReq({ tools: [{ type: 'function', function: { name: 'get_board', parameters: {} } }] }),
    );
    const json = (await res.json()) as {
      choices: {
        message: {
          content: unknown;
          tool_calls: { id: string; function: { name: string; arguments: string } }[];
        };
        finish_reason: string;
      }[];
    };
    const choice = json.choices[0];
    expect(choice?.finish_reason).toBe('tool_calls');
    expect(choice?.message.tool_calls[0]?.function.name).toBe('get_board');
    expect(JSON.parse(choice?.message.tool_calls[0]?.function.arguments ?? '')).toEqual({ id: 7 });
    expect(fake?.requests[0]?.toolNames).toEqual(['get_board']);
  });

  it('sends invalid tool arguments verbatim when given a string', async () => {
    await start([{ reply: toolCallReply('t', '{"broken":') }]);
    const json = (await (await post('/chat/completions', chatReq())).json()) as {
      choices: { message: { tool_calls: { function: { arguments: string } }[] } }[];
    };
    expect(json.choices[0]?.message.tool_calls[0]?.function.arguments).toBe('{"broken":');
  });

  it('replies with JSON-schema output and records the schema', async () => {
    const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };
    await start([{ match: { responseSchema: true }, reply: { json: { n: 3 } } }]);
    const res = await post(
      '/chat/completions',
      chatReq({
        response_format: { type: 'json_schema', json_schema: { name: 's', schema, strict: true } },
      }),
    );
    const json = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(JSON.parse(json.choices[0]?.message.content ?? '')).toEqual({ n: 3 });
    expect(fake?.requests[0]?.responseSchema).toEqual(schema);
  });

  it('returns reasoning text in reasoning_content (or the configured field)', async () => {
    await start([
      { match: { lastUser: 'hello' }, reply: { text: 'x', reasoning: [{ text: 'thinking' }] } },
      { reply: { text: 'x', reasoning: [{ text: 'hm' }], reasoningField: 'reasoning' } },
    ]);
    const a = (await (await post('/chat/completions', chatReq())).json()) as {
      choices: { message: Record<string, unknown> }[];
    };
    expect(a.choices[0]?.message.reasoning_content).toBe('thinking');
    const b = (await (
      await post('/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'zzz' }] })
    ).json()) as { choices: { message: Record<string, unknown> }[] };
    expect(b.choices[0]?.message.reasoning).toBe('hm');
  });

  it('streams SSE chunks that reassemble, ends with [DONE], and reports usage when asked', async () => {
    await start([
      {
        reply: {
          text: 'Hello world',
          toolCalls: [{ name: 'f', arguments: { a: 1 } }],
          reasoning: [{ text: 'think' }],
          usage: { promptTokens: 40, cachedTokens: 30 },
        },
      },
    ]);
    const res = await post(
      '/chat/completions',
      chatReq({ stream: true, stream_options: { include_usage: true } }),
    );
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSse(await res.text());
    expect(events[events.length - 1]?.data).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e.data) as ChatChunk);
    let text = '';
    let reasoning = '';
    let args = '';
    let name = '';
    let finish: string | null = null;
    let usage: ChatChunk['usage'];
    for (const c of chunks) {
      if (c.usage) usage = c.usage;
      const choice = c.choices[0];
      if (!choice) continue;
      text += choice.delta.content ?? '';
      reasoning += choice.delta.reasoning_content ?? '';
      for (const tc of choice.delta.tool_calls ?? []) {
        name += tc.function.name ?? '';
        args += tc.function.arguments ?? '';
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    expect(text).toBe('Hello world');
    expect(reasoning).toBe('think');
    expect(name).toBe('f');
    expect(JSON.parse(args)).toEqual({ a: 1 });
    expect(finish).toBe('tool_calls');
    expect(chunks.filter((c) => c.choices[0]?.delta.content).length).toBeGreaterThan(1);
    expect(usage?.prompt_tokens).toBe(40);
    expect(usage?.prompt_tokens_details.cached_tokens).toBe(30);
  });

  it('omits stream usage unless include_usage is requested', async () => {
    await start([{ reply: { text: 'abc' } }]);
    const text = await (await post('/chat/completions', chatReq({ stream: true }))).text();
    expect(text).not.toContain('"usage"');
  });

  it('streams NDJSON when the reply says so', async () => {
    await start([{ reply: { text: 'Hello world', mode: 'ndjson' } }]);
    const res = await post('/chat/completions', chatReq({ stream: true }));
    expect(res.headers.get('content-type')).toContain('ndjson');
    const lines = parseNdjson(await res.text());
    const text = lines
      .map((l) => (l.choices as { delta: { content?: string } }[])[0]?.delta.content ?? '')
      .join('');
    expect(text).toBe('Hello world');
  });

  it('replies with plain JSON to a stream request when mode is json', async () => {
    await start([{ reply: { text: 'whole', mode: 'json' } }]);
    const res = await post('/chat/completions', chatReq({ stream: true }));
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as { object: string }).object).toBe('chat.completion');
  });

  it('can report length and filtered finish reasons', async () => {
    await start([
      { match: { lastUser: 'cut' }, reply: { text: 'a', finish: 'length' } },
      { reply: { text: 'a', finish: 'filtered' } },
    ]);
    const call = async (u: string) =>
      (await (
        await post('/chat/completions', { model: 'm', messages: [{ role: 'user', content: u }] })
      ).json()) as {
        choices: { finish_reason: string }[];
      };
    expect((await call('cut')).choices[0]?.finish_reason).toBe('length');
    expect((await call('other')).choices[0]?.finish_reason).toBe('content_filter');
  });
});

describe('Responses', () => {
  it('answers non-stream JSON with usage including cached tokens', async () => {
    await start([{ reply: { text: 'Hi', usage: { promptTokens: 9000, cachedTokens: 8500 } } }]);
    const res = await post('/responses', responsesReq({ store: false }));
    const json = (await res.json()) as {
      status: string;
      output: { type: string; content: { text: string }[] }[];
      usage: {
        input_tokens: number;
        input_tokens_details: { cached_tokens: number };
        output_tokens: number;
      };
    };
    expect(json.status).toBe('completed');
    expect(json.output[0]?.type).toBe('message');
    expect(json.output[0]?.content[0]?.text).toBe('Hi');
    expect(json.usage.input_tokens).toBe(9000);
    expect(json.usage.input_tokens_details.cached_tokens).toBe(8500);
    expect(json.usage.input_tokens_details.cached_tokens).toBeLessThanOrEqual(
      json.usage.input_tokens,
    );
    expect(fake?.requests[0]?.format).toBe('responses');
    expect(fake?.requests[0]?.lastUser).toBe('hello there');
  });

  it('returns function_call items and reasoning items with encrypted_content', async () => {
    await start([
      {
        reply: {
          reasoning: [{ id: 'rs_a', encryptedContent: 'SECRET-BLOB', text: 'plan' }],
          toolCalls: [{ id: 'call_1', name: 'move_item', arguments: { key: 'A-1' } }],
        },
      },
    ]);
    const res = await post(
      '/responses',
      responsesReq({ include: ['reasoning.encrypted_content'], reasoning: { effort: 'low' } }),
    );
    const json = (await res.json()) as { output: Record<string, unknown>[] };
    expect(json.output.map((o) => o.type)).toEqual(['reasoning', 'function_call']);
    expect(json.output[0]).toMatchObject({ id: 'rs_a', encrypted_content: 'SECRET-BLOB' });
    expect(json.output[1]).toMatchObject({ call_id: 'call_1', name: 'move_item' });
    expect(JSON.parse(String(json.output[1]?.arguments))).toEqual({ key: 'A-1' });
    expect(fake?.requests[0]?.includesEncryptedReasoning).toBe(true);
  });

  it('leaves encrypted_content out when the request did not include it', async () => {
    await start([{ reply: { text: 'x', reasoning: [{ text: 'r' }] } }]);
    const json = (await (await post('/responses', responsesReq())).json()) as {
      output: Record<string, unknown>[];
    };
    expect(json.output[0]?.type).toBe('reasoning');
    expect(json.output[0]).not.toHaveProperty('encrypted_content');
  });

  it('records the pass-back of reasoning items and tool outputs on the next call', async () => {
    await start([
      {
        match: { hasToolResults: false },
        reply: {
          reasoning: [{ id: 'rs_1', encryptedContent: 'E1' }],
          toolCalls: [{ id: 'c1', name: 'f', arguments: {} }],
        },
      },
      { match: { toolResult: /done/ }, reply: { text: 'finished' } },
    ]);
    const include = ['reasoning.encrypted_content'];
    const first = (await (await post('/responses', responsesReq({ include }))).json()) as {
      output: unknown[];
    };
    const input = [
      ...(responsesReq().input as unknown[]),
      ...first.output,
      { type: 'function_call_output', call_id: 'c1', output: 'all done' },
    ];
    const second = (await (await post('/responses', responsesReq({ include, input }))).json()) as {
      output: { content: { text: string }[] }[];
    };
    expect(second.output[0]?.content[0]?.text).toBe('finished');
    const sent = (fake?.requests[1]?.body as { input: Record<string, unknown>[] }).input;
    expect(sent).toContainEqual({
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      encrypted_content: 'E1',
    });
    expect(fake?.requests[1]?.toolResults).toEqual(['all done']);
  });

  it('streams typed SSE events that reassemble the text and end with response.completed', async () => {
    await start([
      {
        reply: {
          text: 'Hello world',
          reasoning: [{ id: 'rs_s', text: 'ponder', encryptedContent: 'ENC' }],
          toolCalls: [{ id: 'c9', name: 'f', arguments: { z: 2 } }],
          usage: { promptTokens: 77, cachedTokens: 70 },
        },
      },
    ]);
    const res = await post(
      '/responses',
      responsesReq({ stream: true, include: ['reasoning.encrypted_content'] }),
    );
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const events = parseSse(await res.text());
    const types = events.map((e) => e.event);
    expect(types[0]).toBe('response.created');
    expect(types[types.length - 1]).toBe('response.completed');
    for (const e of events) expect((JSON.parse(e.data) as { type: string }).type).toBe(e.event);
    const parsed = events.map((e) => JSON.parse(e.data) as ResponsesEvent);
    const text = parsed
      .filter((p) => p.type === 'response.output_text.delta')
      .map((p) => p.delta)
      .join('');
    const args = parsed
      .filter((p) => p.type === 'response.function_call_arguments.delta')
      .map((p) => p.delta)
      .join('');
    expect(text).toBe('Hello world');
    expect(JSON.parse(args)).toEqual({ z: 2 });
    const done = parsed.find(
      (p) => p.type === 'response.output_item.done' && p.item?.type === 'reasoning',
    );
    expect(done?.item?.encrypted_content).toBe('ENC');
    const completed = parsed[parsed.length - 1]?.response;
    expect(completed?.usage.input_tokens).toBe(77);
    expect(completed?.usage.input_tokens_details.cached_tokens).toBe(70);
    expect(completed?.output.map((o) => o.type)).toEqual(['reasoning', 'message', 'function_call']);
    expect(parsed.map((p) => p.sequence_number)).toEqual(parsed.map((_, i) => i));
  });

  it('streams NDJSON of the same events and marks length as incomplete', async () => {
    await start([{ reply: { text: 'partial', mode: 'ndjson', finish: 'length' } }]);
    const res = await post('/responses', responsesReq({ stream: true }));
    expect(res.headers.get('content-type')).toContain('ndjson');
    const lines = parseNdjson(await res.text());
    expect(lines[lines.length - 1]?.type).toBe('response.incomplete');
  });

  it('replies with JSON-schema output', async () => {
    await start([{ match: { responseSchema: true }, reply: { json: { ok: true } } }]);
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } };
    const res = await post(
      '/responses',
      responsesReq({ text: { format: { type: 'json_schema', name: 's', schema, strict: true } } }),
    );
    const json = (await res.json()) as { output: { content: { text: string }[] }[] };
    expect(JSON.parse(json.output[0]?.content[0]?.text ?? '')).toEqual({ ok: true });
    expect(fake?.requests[0]?.responseSchema).toEqual(schema);
  });
});

describe('Ollama native chat', () => {
  it('streams NDJSON by default and ends with a done line carrying counts', async () => {
    await start([{ reply: { text: 'Hello', toolCalls: [{ name: 'f', arguments: { a: 1 } }] } }]);
    const res = await post('/api/chat', {
      model: 'm',
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(res.headers.get('content-type')).toContain('ndjson');
    const lines = parseNdjson(await res.text());
    const last = lines[lines.length - 1];
    expect(last?.done).toBe(true);
    expect(last?.prompt_eval_count).toBeGreaterThan(0);
    const content = lines.map((l) => (l.message as { content: string }).content).join('');
    expect(content).toBe('Hello');
    expect(JSON.stringify(lines)).toContain('"tool_calls"');
  });
});

describe('errors', () => {
  it.each([400, 401, 404, 500, 503])('returns status %i with a JSON error body', async (status) => {
    await start([{ reply: errorReply(status, { message: 'nope' }) }]);
    const res = await post('/chat/completions', chatReq());
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: { message: string } }).error.message).toBe('nope');
  });

  it('returns 429 with Retry-After, then succeeds on the next call', async () => {
    await start([{ reply: [rateLimitedReply(7), { text: 'ok' }] }]);
    const first = await post('/responses', responsesReq());
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('7');
    const second = await post('/responses', responsesReq());
    expect(second.status).toBe(200);
  });

  it('accepts an HTTP date for Retry-After and a custom body', async () => {
    const date = 'Wed, 21 Oct 2026 07:28:00 GMT';
    await start([{ reply: errorReply(429, { retryAfter: date, body: { error: 'custom' } }) }]);
    const res = await post('/chat/completions', chatReq());
    expect(res.headers.get('retry-after')).toBe(date);
    expect(await res.json()).toEqual({ error: 'custom' });
  });

  it('rejects a body that is not JSON and unknown routes', async () => {
    await start([{ reply: { text: 'x' } }]);
    expect((await post('/chat/completions', '{nope')).status).toBe(400);
    const res = await fetch(`${fake?.baseUrl}/nonexistent`);
    expect(res.status).toBe(404);
    expect(fake?.requests).toHaveLength(1);
  });
});

describe('disconnects and slow replies', () => {
  it('cuts an SSE stream after N frames without [DONE]', async () => {
    await start([{ reply: { text: 'a long reply here', disconnectAfter: 3 } }]);
    const res = await post('/chat/completions', chatReq({ stream: true }));
    const text = await readPartial(res);
    expect(text).toContain('data: ');
    expect(text.includes('[DONE]')).toBe(false);
    expect(text).not.toContain('finish_reason":"stop"');
  });

  it('cuts a Responses stream before response.completed', async () => {
    await start([{ reply: { text: 'a long reply here', disconnectAfter: 5 } }]);
    const res = await post('/responses', responsesReq({ stream: true }));
    const text = await readPartial(res);
    expect(text).toContain('response.created');
    expect(text).not.toContain('response.completed');
  });

  it('cuts a non-stream reply in the middle of the body', async () => {
    await start([{ reply: { text: 'x'.repeat(200), disconnectAfter: 0 } }]);
    const res = await post('/chat/completions', chatReq());
    await expect(res.json()).rejects.toThrow();
  });

  it('delays a reply by delayMs so a short client timeout fires', async () => {
    await start([{ reply: { text: 'late', delayMs: 2000 } }]);
    const started = Date.now();
    await expect(post('/chat/completions', chatReq(), AbortSignal.timeout(150))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('delays a reply but still delivers it', async () => {
    await start([{ reply: { text: 'late', delayMs: 120 } }]);
    const started = Date.now();
    const res = await post('/chat/completions', chatReq());
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
  });

  it('spaces stream frames with chunkDelayMs', async () => {
    await start([{ reply: { text: 'abcdefgh', chunkSize: 4, chunkDelayMs: 60 } }]);
    const started = Date.now();
    await (await post('/chat/completions', chatReq({ stream: true }))).text();
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it('stop() ends hanging and delayed requests and closes the port', async () => {
    const f = await start([
      { match: { lastUser: 'hang' }, reply: { hang: true } },
      { reply: { text: 'slow', delayMs: 60_000 } },
    ]);
    const hanging = post('/chat/completions', {
      model: 'm',
      messages: [{ role: 'user', content: 'hang' }],
    });
    const delayed = post('/chat/completions', chatReq());
    const settled = Promise.allSettled([hanging, delayed]);
    for (let i = 0; i < 500 && f.requests.length < 2; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(f.requests).toHaveLength(2);
    await f.stop();
    await f.stop(); // idempotent
    const results = await settled;
    expect(results.every((r) => r.status === 'rejected')).toBe(true);
    await expect(
      fetch(`${f.baseUrl}/chat/completions`, { method: 'POST', body: '{}' }),
    ).rejects.toThrow();
  });
});

describe('Ollama mimic', () => {
  const bigPrompt = (tokens: number) => 'x'.repeat(tokens * 4);
  const reported = async (path: string, prompt: string): Promise<number> => {
    if (path === '/responses') {
      const j = (await (await post(path, { model: 'm', input: prompt })).json()) as {
        usage: { input_tokens: number };
      };
      return j.usage.input_tokens;
    }
    const j = (await (
      await post(path, { model: 'm', messages: [{ role: 'user', content: prompt }] })
    ).json()) as { usage: { prompt_tokens: number } };
    return j.usage.prompt_tokens;
  };

  it.each([
    [16384, 8194],
    [8192, 4098],
    [4096, 2050],
  ])('reports floor(window/2)+2 when a prompt exceeds a window of %i', async (window, expected) => {
    await start([{ reply: { text: 'ok' } }], { window });
    expect(await reported('/chat/completions', bigPrompt(window + 500))).toBe(expected);
    expect(await reported('/responses', bigPrompt(window + 1))).toBe(expected);
    expect(fake?.requests.every((r) => r.truncated && r.reportedPromptTokens === expected)).toBe(
      true,
    );
    // the request itself was recorded in full: the server did not drop any of it
    expect(fake?.requests[0]?.promptTokens).toBeGreaterThan(window);
  });

  it('reports the real count when the prompt fits, including exactly at the window', async () => {
    await start([{ reply: { text: 'ok' } }], { window: 4096 });
    expect(await reported('/chat/completions', bigPrompt(1000))).toBe(1000);
    expect(await reported('/chat/completions', bigPrompt(4096))).toBe(4096);
    expect(fake?.requests.some((r) => r.truncated)).toBe(false);
  });

  it('counts chars/4 by default and accepts another counter', async () => {
    await start([{ reply: { text: 'ok' } }]);
    expect(await reported('/chat/completions', 'abcdefghi')).toBe(3); // ceil(9 / 4)
    await fake?.stop();
    fake = await startFakeLlm({
      scripts: [{ reply: { text: 'ok' } }],
      countTokens: (t) => t.length,
    });
    expect(await reported('/chat/completions', 'abcdefghi')).toBe(9);
  });

  it('can change or remove the window while running', async () => {
    const f = await start([{ reply: { text: 'ok' } }], { window: 100 });
    expect(await reported('/chat/completions', bigPrompt(500))).toBe(52);
    f.setWindow(undefined);
    expect(await reported('/chat/completions', bigPrompt(500))).toBe(500);
  });

  it('applies to the Ollama native endpoint through prompt_eval_count', async () => {
    await start([{ reply: { text: 'ok', mode: 'json' } }], { window: 4096 });
    const res = await post('/api/chat', {
      model: 'm',
      stream: false,
      messages: [{ role: 'user', content: bigPrompt(6000) }],
    });
    expect(((await res.json()) as { prompt_eval_count: number }).prompt_eval_count).toBe(2050);
  });
});

describe('script matching', () => {
  const user = (content: string) => ({ model: 'm', messages: [{ role: 'user', content }] });
  const text = async (body: unknown): Promise<string> => {
    const j = (await (await post('/chat/completions', body)).json()) as {
      choices?: { message: { content: string } }[];
      error?: { message: string };
    };
    return j.choices?.[0]?.message.content ?? `ERR:${j.error?.message}`;
  };

  it('drives a deterministic multi-step run: tool call, then answer from the tool result', async () => {
    await start([
      {
        name: 'ask',
        match: { lastUser: /board summary/i, hasToolResults: false },
        reply: toolCallReply('get_summary', {}, {}),
      },
      {
        name: 'answer',
        match: { lastUser: /board summary/i, toolResult: /"open":\s*4/ },
        reply: { text: 'Four open items.' },
      },
    ]);
    const step1 = (await (
      await post('/chat/completions', user('Give me a Board Summary'))
    ).json()) as {
      choices: { message: { tool_calls: { id: string }[] } }[];
    };
    const callId = step1.choices[0]?.message.tool_calls[0]?.id;
    const step2 = await text({
      model: 'm',
      messages: [
        { role: 'user', content: 'Give me a Board Summary' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: callId, type: 'function', function: { name: 'get_summary', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: callId, content: '{"open": 4}' },
      ],
    });
    expect(step2).toBe('Four open items.');
    expect(fake?.requests.map((r) => r.scriptName)).toEqual(['ask', 'answer']);
    expect(fake?.requests[1]?.toolResults).toEqual(['{"open": 4}']);
  });

  it('matches on format, stream flag, tool names, model, prompt text and predicates', async () => {
    await start([
      { match: { format: 'responses' }, reply: { text: 'R' } },
      { match: { stream: true, format: 'chat_completions' }, reply: { text: 'S', mode: 'json' } },
      { match: { tool: 'special' }, reply: { text: 'T' } },
      { match: { model: /^big/ }, reply: { text: 'M' } },
      { match: { prompt: 'needle' }, reply: { text: 'P' } },
      { match: (r) => r.lastUser === 'fn', reply: { text: 'F' } },
      { match: { where: (r) => r.promptTokens > 1000 }, reply: { text: 'W' } },
    ]);
    expect(await text(user('fn'))).toBe('F');
    expect(await text({ ...user('a'), model: 'bigger' })).toBe('M');
    expect(await text(user('has needle in it'))).toBe('P');
    expect(
      await text({ ...user('a'), tools: [{ type: 'function', function: { name: 'special' } }] }),
    ).toBe('T');
    expect(await text({ ...user('a'), stream: true })).toBe('S');
    expect(await text(user('x'.repeat(8000)))).toBe('W');
    const r = (await (await post('/responses', responsesReq())).json()) as {
      output: { content: { text: string }[] }[];
    };
    expect(r.output[0]?.content[0]?.text).toBe('R');
  });

  it('takes the first matching script, honours times, and walks reply lists and factories', async () => {
    await start([
      { match: { lastUser: 'once' }, times: 1, reply: { text: 'first' } },
      { match: { lastUser: 'seq' }, reply: [{ text: 'one' }, { text: 'two' }] },
      { match: { lastUser: 'fact' }, reply: (req, n) => ({ text: `${req.lastUser}#${n}` }) },
      { reply: { text: 'fallback' } },
    ]);
    expect(await text(user('once'))).toBe('first');
    expect(await text(user('once'))).toBe('fallback');
    expect(await text(user('seq'))).toBe('one');
    expect(await text(user('seq'))).toBe('two');
    expect(await text(user('seq'))).toBe('two');
    expect(await text(user('fact'))).toBe('fact#0');
    expect(await text(user('fact'))).toBe('fact#1');
  });

  it('matches Responses requests on last user message and function_call_output', async () => {
    await start([
      { match: { toolResult: 'RESULT-7' }, reply: { text: 'saw result' } },
      { match: { lastUser: /^hello/ }, reply: { text: 'greeting' } },
    ]);
    const greet = (await (await post('/responses', responsesReq())).json()) as {
      output: { content: { text: string }[] }[];
    };
    expect(greet.output[0]?.content[0]?.text).toBe('greeting');
    const input = [
      { role: 'user', content: 'go' },
      { type: 'function_call', call_id: 'c', name: 'f', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: 'RESULT-7' },
    ];
    const res = (await (await post('/responses', responsesReq({ input }))).json()) as {
      output: { content: { text: string }[] }[];
    };
    expect(res.output[0]?.content[0]?.text).toBe('saw result');
  });

  it('fails loudly when no script matches, naming the request', async () => {
    const f = await start([{ match: { lastUser: 'known' }, reply: { text: 'x' } }]);
    const res = await post('/chat/completions', {
      ...user('something unexpected'),
      tools: [{ type: 'function', function: { name: 'tool_a' } }],
    });
    expect(res.status).toBe(422); // never retried by clients (design 9.5)
    const msg = ((await res.json()) as { error: { message: string; type: string } }).error;
    expect(msg.type).toBe('fake_llm_unmatched');
    expect(msg.message).toContain('no script matched request #0');
    expect(msg.message).toContain('/v1/chat/completions');
    expect(msg.message).toContain('something unexpected');
    expect(msg.message).toContain('tool_a');
    expect(f.unmatched).toHaveLength(1);
    expect(f.requests[0]?.matched).toBe(false);
    expect(() => f.assertNoUnmatched()).toThrow(/no script/);
    expect(() => f.assertNoUnmatched()).toThrow(/something unexpected/);
    f.unmatched.length = 0; // expected here, so the afterEach check passes
  });

  it('setScripts, addScript and reset change behaviour and clear state', async () => {
    const f = await start([{ reply: { text: 'old' } }]);
    expect(await text(user('a'))).toBe('old');
    f.setScripts([{ reply: { text: 'new' } }]);
    expect(await text(user('a'))).toBe('new');
    f.addScript({ match: { lastUser: 'extra' }, reply: { text: 'added' } });
    expect(await text(user('extra'))).toBe('new'); // earlier script still wins
    f.reset();
    expect(f.requests).toHaveLength(0);
    expect(f.unmatched).toHaveLength(0);
  });
});

describe('review fixes', () => {
  interface Item {
    type: string;
    [key: string]: unknown;
  }
  interface RespJson {
    status: string;
    incomplete_details: { reason: string } | null;
    output: Item[];
    usage: { input_tokens: number; output_tokens: number };
  }

  it('M1: a reasoning-only reply that hit the length limit has no empty message item (JSON)', async () => {
    await start([
      {
        reply: {
          reasoning: [{ text: 'thinking hard' }],
          finish: 'length',
          usage: { promptTokens: 10, completionTokens: 99 },
        },
      },
    ]);
    const res = await post(
      '/responses',
      responsesReq({ include: ['reasoning.encrypted_content'] }),
    );
    const json = (await res.json()) as RespJson;
    expect(json.output.map((o) => o.type)).toEqual(['reasoning']);
    expect(json.status).toBe('incomplete');
    expect(json.incomplete_details).toEqual({ reason: 'max_output_tokens' });
    expect(json.usage).toMatchObject({ input_tokens: 10, output_tokens: 99 });
  });

  it('M1: the same reply over SSE carries no message item and ends response.incomplete', async () => {
    await start([{ reply: { reasoning: [{ text: 'thinking hard' }], finish: 'length' } }]);
    const res = await post('/responses', responsesReq({ stream: true }));
    const events = parseSse(await res.text()).map(
      (e) => JSON.parse(e.data) as { type: string; item?: Item; response?: RespJson },
    );
    const added = events.filter((e) => e.type === 'response.output_item.added');
    expect(added.map((e) => e.item?.type)).toEqual(['reasoning']);
    const last = events[events.length - 1];
    expect(last?.type).toBe('response.incomplete');
    expect(last?.response?.output.map((o) => o.type)).toEqual(['reasoning']);
    expect(last?.response?.status).toBe('incomplete');
    expect(last?.response?.incomplete_details).toEqual({ reason: 'max_output_tokens' });
    expect(last?.response?.usage.input_tokens).toBeGreaterThan(0);
  });

  it('M1: an empty reply with nothing else still has one message item; tool calls alone have none', async () => {
    await start([
      { match: { lastUser: 'tools' }, reply: toolCallReply('f', {}) },
      { reply: { text: '' } },
    ]);
    const a = (await (
      await post('/responses', responsesReq({ input: 'tools' }))
    ).json()) as RespJson;
    expect(a.output.map((o) => o.type)).toEqual(['function_call']);
    const b = (await (await post('/responses', responsesReq())).json()) as RespJson;
    expect(b.output.map((o) => o.type)).toEqual(['message']);
  });

  it('L1: include_usage puts usage:null on every chunk but the last, which has choices:[]', async () => {
    await start([{ reply: { text: 'abcdefgh', usage: { promptTokens: 5 } } }]);
    const res = await post(
      '/chat/completions',
      chatReq({ stream: true, stream_options: { include_usage: true } }),
    );
    const chunks = parseSse(await res.text())
      .filter((e) => e.data !== '[DONE]')
      .map(
        (e) =>
          JSON.parse(e.data) as { choices: unknown[]; usage: { prompt_tokens: number } | null },
      );
    const last = chunks[chunks.length - 1];
    expect(last?.choices).toEqual([]);
    expect(last?.usage?.prompt_tokens).toBe(5);
    for (const c of chunks.slice(0, -1)) expect(c.usage).toBeNull();
  });

  it('L2: toolCallStyle single sends the whole tool call in one delta', async () => {
    await start([
      {
        reply: {
          toolCalls: [{ id: 'c1', name: 'f', arguments: { a: 'long value' } }],
          toolCallStyle: 'single',
        },
      },
    ]);
    const res = await post('/chat/completions', chatReq({ stream: true }));
    const deltas = parseSse(await res.text())
      .filter((e) => e.data !== '[DONE]')
      .map(
        (e) =>
          JSON.parse(e.data) as {
            choices: {
              delta: {
                tool_calls?: { id?: string; function: { name?: string; arguments?: string } }[];
              };
            }[];
          },
      )
      .flatMap((c) => c.choices[0]?.delta.tool_calls ?? []);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.id).toBe('c1');
    expect(deltas[0]?.function.name).toBe('f');
    expect(JSON.parse(deltas[0]?.function.arguments ?? '')).toEqual({ a: 'long value' });
  });

  it('L2: framing crlf, comments and multilineData still parse as SSE with the same content', async () => {
    await start([
      { reply: { text: 'hello', framing: { crlf: true, comments: true, multilineData: true } } },
    ]);
    const raw = await (await post('/chat/completions', chatReq({ stream: true }))).text();
    expect(raw).toContain('\r\n');
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    expect(raw).toContain(': keep-alive\r\n\r\n');
    const blocks = raw.split('\r\n\r\n').filter((b) => b !== '' && !b.startsWith(':'));
    expect(
      blocks.some((b) => b.split('\r\n').filter((l) => l.startsWith('data: ')).length > 1),
    ).toBe(true);
    let text = '';
    for (const b of blocks) {
      const data = b
        .split('\r\n')
        .filter((l) => l.startsWith('data: '))
        .map((l) => l.slice(6))
        .join('\n');
      if (data === '[DONE]') continue;
      text +=
        (JSON.parse(data) as { choices: { delta: { content?: string } }[] }).choices[0]?.delta
          .content ?? '';
    }
    expect(text).toBe('hello');
  });

  it('L2: splitWrites sends a frame in several small writes, and random-seeded is repeatable', async () => {
    await start([
      { match: { lastUser: 'fixed' }, reply: { text: 'hello world', framing: { splitWrites: 3 } } },
      { reply: { text: 'hello world', framing: { splitWrites: 'random-seeded' } } },
    ]);
    const read = async (content: string): Promise<{ sizes: number[]; text: string }> => {
      const res = await post('/chat/completions', {
        model: 'm',
        stream: true,
        messages: [{ role: 'user', content }],
      });
      const reader = res.body?.getReader();
      const sizes: number[] = [];
      let text = '';
      const decoder = new TextDecoder();
      for (;;) {
        const r = await reader?.read();
        if (!r || r.done) break;
        sizes.push(r.value.length);
        text += decoder.decode(r.value, { stream: true });
      }
      return { sizes, text };
    };
    const fixed = await read('fixed');
    expect(fixed.text.endsWith('data: [DONE]\n\n')).toBe(true);
    const frames = parseSse(fixed.text).filter((e) => e.data !== '[DONE]');
    expect(frames.length).toBeGreaterThan(1);
    expect(
      frames
        .map(
          (e) =>
            (JSON.parse(e.data) as { choices: { delta: { content?: string } }[] }).choices[0]?.delta
              .content ?? '',
        )
        .join(''),
    ).toBe('hello world');
    const a = await read('x');
    const b = await read('x');
    const norm = (s: string): string =>
      s.replace(/fake_\d+/g, 'fake_N').replace(/"created":\d+/g, '"created":0');
    expect(norm(a.text)).toBe(norm(b.text));
    expect(parseSse(a.text).at(-1)?.data).toBe('[DONE]');
  });

  it('L2: NDJSON accepts crlf line endings', async () => {
    await start([{ reply: { text: 'hi', mode: 'ndjson', framing: { crlf: true } } }]);
    const raw = await (await post('/chat/completions', chatReq({ stream: true }))).text();
    expect(
      raw
        .split('\r\n')
        .filter((l) => l !== '')
        .every((l) => JSON.parse(l) !== undefined),
    ).toBe(true);
  });

  it('L3: Responses stream has response.in_progress and encrypted_content only on done and completed', async () => {
    await start([
      { reply: { reasoning: [{ id: 'rs', text: 'p', encryptedContent: 'ENC' }], text: 'x' } },
    ]);
    const res = await post(
      '/responses',
      responsesReq({ stream: true, include: ['reasoning.encrypted_content'] }),
    );
    const events = parseSse(await res.text()).map(
      (e) => JSON.parse(e.data) as { type: string; item?: Item; response?: RespJson },
    );
    expect(events.map((e) => e.type).slice(0, 3)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
    ]);
    const added = events.find((e) => e.type === 'response.output_item.added');
    expect(added?.item).not.toHaveProperty('encrypted_content');
    const done = events.find(
      (e) => e.type === 'response.output_item.done' && e.item?.type === 'reasoning',
    );
    expect(done?.item?.encrypted_content).toBe('ENC');
    const completed = events[events.length - 1]?.response;
    expect(completed?.output[0]?.encrypted_content).toBe('ENC');
  });

  it('L3: filtered gives incomplete with content_filter on Responses (JSON and stream)', async () => {
    await start([{ reply: { text: 'blocked', finish: 'filtered' } }]);
    const json = (await (await post('/responses', responsesReq())).json()) as RespJson;
    expect(json.status).toBe('incomplete');
    expect(json.incomplete_details).toEqual({ reason: 'content_filter' });
    const events = parseSse(
      await (await post('/responses', responsesReq({ stream: true }))).text(),
    );
    expect(events[events.length - 1]?.event).toBe('response.incomplete');
    expect(
      (JSON.parse(events[events.length - 1]?.data ?? '') as { response: RespJson }).response
        .incomplete_details,
    ).toEqual({ reason: 'content_filter' });
  });

  it('L3: streamError on Responses sends error and response.failed after N frames', async () => {
    await start([
      {
        reply: {
          text: 'abc',
          streamError: { afterFrames: 3, message: 'boom', code: 'server_error' },
        },
      },
    ]);
    const events = parseSse(
      await (await post('/responses', responsesReq({ stream: true }))).text(),
    );
    expect(events.map((e) => e.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'error',
      'response.failed',
    ]);
    expect(JSON.parse(events[3]?.data ?? '')).toMatchObject({
      type: 'error',
      code: 'server_error',
      message: 'boom',
    });
    expect(
      (JSON.parse(events[4]?.data ?? '') as { response: RespJson & { error: unknown } }).response,
    ).toMatchObject({
      status: 'failed',
      error: { code: 'server_error', message: 'boom' },
    });
  });

  it('L3: streamError on Chat Completions sends an error chunk, and on Ollama an error line', async () => {
    await start([{ reply: { text: 'abcdefgh', streamError: { message: 'bad' } } }]);
    const chat = parseSse(
      await (await post('/chat/completions', chatReq({ stream: true }))).text(),
    );
    expect(chat).toHaveLength(2);
    expect(JSON.parse(chat[1]?.data ?? '')).toMatchObject({ error: { message: 'bad' } });
    const ollama = parseNdjson(
      await (
        await post('/api/chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      ).text(),
    );
    expect(ollama[ollama.length - 1]).toEqual({ error: 'bad' });
  });

  it('L4: Ollama streams thinking pieces first, then content, then the done line', async () => {
    await start([{ reply: { text: 'answer', reasoning: [{ text: 'pondering' }] } }]);
    const lines = parseNdjson(
      await (
        await post('/api/chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      ).text(),
    );
    const msgs = lines.map((l) => l.message as { content: string; thinking?: string });
    const firstContent = msgs.findIndex((m) => m.content !== '');
    const lastThinking = msgs.map((m) => m.thinking !== undefined).lastIndexOf(true);
    expect(lastThinking).toBeGreaterThanOrEqual(0);
    expect(lastThinking).toBeLessThan(firstContent);
    expect(msgs.map((m) => m.thinking ?? '').join('')).toBe('pondering');
    expect(msgs.map((m) => m.content).join('')).toBe('answer');
    expect(lines[lines.length - 1]?.done).toBe(true);
  });

  it('L6: a body over maxBodyBytes gets 413 with a clear message and is not recorded', async () => {
    fake = await startFakeLlm({ scripts: [{ reply: { text: 'x' } }], maxBodyBytes: 1000 });
    const res = await post('/chat/completions', chatReq({ pad: 'x'.repeat(5000) }));
    expect(res.status).toBe(413);
    const err = ((await res.json()) as { error: { message: string; code: string } }).error;
    expect(err.message).toContain('1000-byte limit');
    expect(err.code).toBe('request_too_large');
    expect(fake.requests).toHaveLength(0);
    expect((await post('/chat/completions', chatReq())).status).toBe(200);
  });

  it('L7: addScript appends, or goes first with { first: true }', async () => {
    const f = await start([{ reply: { text: 'catch-all' } }]);
    const ask = async (): Promise<string> =>
      (
        (await (await post('/chat/completions', chatReq())).json()) as {
          choices: { message: { content: string } }[];
        }
      ).choices[0]?.message.content ?? '';
    f.addScript({ reply: { text: 'appended' } });
    expect(await ask()).toBe('catch-all');
    f.addScript({ reply: { text: 'first' } }, { first: true });
    expect(await ask()).toBe('first');
  });

  it('L8: default error type and code by status, and the explicit overrides', async () => {
    await start([
      { match: { lastUser: '429' }, reply: errorReply(429) },
      { match: { lastUser: '401' }, reply: errorReply(401) },
      { match: { lastUser: '404' }, reply: errorReply(404) },
      { match: { lastUser: '400' }, reply: errorReply(400) },
      { match: { lastUser: '503' }, reply: errorReply(503) },
      { match: { lastUser: 'own' }, reply: errorReply(400, { type: 't', code: 'c' }) },
    ]);
    const err = async (content: string) =>
      (
        (await (
          await post('/chat/completions', { model: 'm', messages: [{ role: 'user', content }] })
        ).json()) as {
          error: { type: string; code: string | null };
        }
      ).error;
    expect(await err('429')).toMatchObject({
      type: 'rate_limit_error',
      code: 'rate_limit_exceeded',
    });
    expect(await err('401')).toMatchObject({
      type: 'invalid_request_error',
      code: 'invalid_api_key',
    });
    expect(await err('404')).toMatchObject({
      type: 'invalid_request_error',
      code: 'model_not_found',
    });
    expect(await err('400')).toEqual(
      expect.objectContaining({ type: 'invalid_request_error', code: null }),
    );
    expect(await err('503')).toMatchObject({ type: 'server_error', code: 'server_error' });
    expect(await err('own')).toMatchObject({ type: 't', code: 'c' });
  });

  it('L8: contextOverflowReply is the real "context length exceeded" 400', async () => {
    await start([{ reply: contextOverflowReply(8192, 9000) }]);
    const res = await post('/chat/completions', chatReq());
    expect(res.status).toBe(400);
    const err = ((await res.json()) as { error: { message: string; type: string; code: string } })
      .error;
    expect(err.code).toBe('context_length_exceeded');
    expect(err.type).toBe('invalid_request_error');
    expect(err.message).toContain('maximum context length is 8192 tokens');
    expect(err.message).toContain('9000 tokens');
  });

  it('L9: GET /v1/models lists the configured ids, the model id by default', async () => {
    fake = await startFakeLlm({ model: 'm-default' });
    const one = (await (await fetch(`${fake.baseUrl}/models`)).json()) as {
      object: string;
      data: { id: string }[];
    };
    expect(one.object).toBe('list');
    expect(one.data.map((m) => m.id)).toEqual(['m-default']);
    await fake.stop();
    fake = await startFakeLlm({ models: ['a', 'b'] });
    const two = (await (await fetch(`${fake.baseUrl}/models`)).json()) as {
      data: { id: string }[];
    };
    expect(two.data.map((m) => m.id)).toEqual(['a', 'b']);
    expect(fake.requests).toHaveLength(0);
  });

  it('L11: reset() and setScripts() restart times counts and reply lists', async () => {
    const f = await start([
      { match: { lastUser: 'once' }, times: 1, reply: { text: 'first' } },
      { match: { lastUser: 'seq' }, reply: [{ text: 'one' }, { text: 'two' }] },
      { reply: { text: 'fallback' } },
    ]);
    const ask = async (content: string): Promise<string> =>
      (
        (await (
          await post('/chat/completions', { model: 'm', messages: [{ role: 'user', content }] })
        ).json()) as {
          choices: { message: { content: string } }[];
        }
      ).choices[0]?.message.content ?? '';
    expect([await ask('once'), await ask('once'), await ask('seq'), await ask('seq')]).toEqual([
      'first',
      'fallback',
      'one',
      'two',
    ]);
    f.reset();
    expect([await ask('once'), await ask('seq')]).toEqual(['first', 'one']);
    expect(f.requests[0]?.index).toBe(0);
    expect(await ask('seq')).toBe('two');
    f.setScripts([{ match: { lastUser: 'seq' }, reply: [{ text: 'one' }, { text: 'two' }] }]);
    expect(await ask('seq')).toBe('one');
  });

  it('L12: the default 429 body has the rate_limit type, and invalid JSON has a clear message', async () => {
    await start([{ reply: rateLimitedReply(1) }]);
    const err = (
      (await (await post('/chat/completions', chatReq())).json()) as {
        error: { type: string; code: string; message: string };
      }
    ).error;
    expect(err).toMatchObject({ type: 'rate_limit_error', code: 'rate_limit_exceeded' });
    const bad = await post('/chat/completions', '{nope');
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { message: string } }).error.message).toBe(
      'fake-llm: request body is not valid JSON',
    );
    expect(fake?.unmatched).toHaveLength(0); // a malformed body is not a missing script
  });

  it('L12: disconnectAfter 0 kills SSE, NDJSON and Ollama streams before any frame', async () => {
    await start([{ reply: { text: 'abc', disconnectAfter: 0 } }]);
    const tries = [
      post('/chat/completions', chatReq({ stream: true })),
      post('/responses', responsesReq({ stream: true })),
      post('/api/chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    ];
    for (const t of tries) {
      let got = '';
      let failed = false;
      try {
        got = await (await t).text();
      } catch {
        failed = true;
      }
      expect(failed || got === '').toBe(true);
    }
    fake?.setScripts([{ reply: { text: 'abc', mode: 'ndjson', disconnectAfter: 0 } }]);
    let ndjson = '';
    try {
      ndjson = await (await post('/chat/completions', chatReq({ stream: true }))).text();
    } catch {
      // killed before the first frame: expected
    }
    expect(ndjson).toBe('');
  });

  it('L12: Ollama done_reason, eval_count, JSON tool calls and the streaming truncation path', async () => {
    await start(
      [
        {
          match: { lastUser: 'tool' },
          reply: {
            toolCalls: [{ name: 'f', arguments: { a: 1 } }],
            usage: { completionTokens: 7 },
          },
        },
        { reply: { text: 'cut off', finish: 'length', usage: { completionTokens: 42 } } },
      ],
      { window: 4096 },
    );
    const tool = (await (
      await post('/api/chat', {
        model: 'm',
        stream: false,
        messages: [{ role: 'user', content: 'tool' }],
      })
    ).json()) as {
      done_reason: string;
      eval_count: number;
      message: { tool_calls: { function: { name: string; arguments: unknown } }[] };
    };
    expect(tool.done_reason).toBe('stop');
    expect(tool.eval_count).toBe(7);
    expect(tool.message.tool_calls[0]?.function).toEqual({ name: 'f', arguments: { a: 1 } });
    const lines = parseNdjson(
      await (
        await post('/api/chat', {
          model: 'm',
          messages: [{ role: 'user', content: 'x'.repeat(4 * 6000) }],
        })
      ).text(),
    );
    const last = lines[lines.length - 1];
    expect(last?.done_reason).toBe('length');
    expect(last?.eval_count).toBe(42);
    expect(last?.prompt_eval_count).toBe(2050);
  });

  it('L12: window boundaries on both formats (window+1 on Chat, exactly window on Responses)', async () => {
    await start([{ reply: { text: 'ok' } }], { window: 1000 });
    const chat = (await (
      await post('/chat/completions', {
        model: 'm',
        messages: [{ role: 'user', content: 'x'.repeat(4004) }],
      })
    ).json()) as {
      usage: { prompt_tokens: number };
    };
    expect(chat.usage.prompt_tokens).toBe(502);
    const resp = (await (
      await post('/responses', { model: 'm', input: 'x'.repeat(4000) })
    ).json()) as {
      usage: { input_tokens: number };
    };
    expect(resp.usage.input_tokens).toBe(1000);
  });
});

describe('round 2 fixes', () => {
  const TEXT = 'héllo 😀 世界 ok';

  /** POSTs through node:http and returns the raw chunks as they arrived (one per 'data' event). */
  function rawChunks(path: string, body: unknown): Promise<Buffer[]> {
    return new Promise((resolve, reject) => {
      const u = new URL(`${fake?.baseUrl}${path}`);
      const req = httpRequest(
        {
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve(chunks));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  }

  const cases = [
    { name: 'Chat SSE', path: '/chat/completions', body: chatReq({ stream: true }) },
    { name: 'Responses SSE', path: '/responses', body: responsesReq({ stream: true }) },
    {
      name: 'Ollama NDJSON',
      path: '/api/chat',
      body: { model: 'm', messages: [{ role: 'user', content: 'hi' }] },
    },
  ];

  it.each(
    cases.flatMap((c) =>
      [1, 'random-seeded' as const].map((w) => [c.name, c.path, c.body, w] as const),
    ),
  )(
    'M2: %s with splitWrites %s splits inside multi-byte characters but reassembles exactly',
    async (_name, path, body, splitWrites) => {
      const sizes: number[] = [];
      fake = await startFakeLlm({
        onWrite: (n) => sizes.push(n),
        scripts: [
          {
            reply: {
              text: TEXT,
              toolCalls: [{ name: 'f', arguments: { s: '😀' } }],
              framing: { splitWrites },
            },
          },
        ],
      });
      const chunks = await rawChunks(path, body);
      // the server really wrote small pieces
      expect(sizes.length).toBeGreaterThan(50);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(splitWrites === 1 ? 1 : 16);
      // a streaming decoder reassembles the exact bytes and text
      const decoder = new TextDecoder();
      const whole =
        chunks.map((c) => decoder.decode(c, { stream: true })).join('') + decoder.decode();
      expect(whole).not.toContain('\uFFFD');
      expect(whole).toContain('😀');
      const bytes = Buffer.concat(chunks);
      expect(bytes.toString('utf8')).toBe(whole);
      let text = '';
      if (path === '/api/chat') {
        for (const l of whole.split('\n').filter((x) => x !== '')) {
          const m = (
            JSON.parse(l) as {
              message?: {
                content?: string;
                tool_calls?: { function: { arguments: { s: string } } }[];
              };
            }
          ).message;
          text += m?.content ?? '';
          if (m?.tool_calls) expect(m.tool_calls[0]?.function.arguments.s).toBe('😀');
        }
      } else if (path === '/responses') {
        let args = '';
        for (const e of parseSse(whole)) {
          const p = JSON.parse(e.data) as { type: string; delta?: string };
          if (p.type === 'response.output_text.delta') text += p.delta ?? '';
          if (p.type === 'response.function_call_arguments.delta') args += p.delta ?? '';
        }
        expect(JSON.parse(args)).toEqual({ s: '😀' });
      } else {
        let args = '';
        for (const e of parseSse(whole).filter((x) => x.data !== '[DONE]')) {
          const c = JSON.parse(e.data) as {
            choices: {
              delta: { content?: string; tool_calls?: { function: { arguments?: string } }[] };
            }[];
          };
          text += c.choices[0]?.delta.content ?? '';
          args += c.choices[0]?.delta.tool_calls?.[0]?.function.arguments ?? '';
        }
        expect(JSON.parse(args)).toEqual({ s: '😀' });
      }
      expect(text).toBe(TEXT);
      // a client that decodes each chunk on its own is caught: a chunk ends inside a character
      const naive = chunks.map((c) => c.toString('utf8')).join('');
      expect(naive).toContain('\uFFFD');
    },
  );

  it('L15: streamError afterFrames past the end is clamped, so the error comes before [DONE]/completed/done', async () => {
    await start([{ reply: { text: 'ab', streamError: { afterFrames: 999, message: 'late' } } }]);
    const chat = parseSse(
      await (await post('/chat/completions', chatReq({ stream: true }))).text(),
    );
    expect(chat.some((e) => e.data === '[DONE]')).toBe(false);
    expect(JSON.parse(chat[chat.length - 1]?.data ?? '')).toMatchObject({
      error: { message: 'late' },
    });
    expect(chat.some((e) => e.data.includes('finish_reason":"stop'))).toBe(false);
    const resp = parseSse(await (await post('/responses', responsesReq({ stream: true }))).text());
    expect(resp.map((e) => e.event).slice(-2)).toEqual(['error', 'response.failed']);
    expect(resp.some((e) => e.event === 'response.completed')).toBe(false);
    const oll = parseNdjson(
      await (
        await post('/api/chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }] })
      ).text(),
    );
    expect(oll[oll.length - 1]).toEqual({ error: 'late' });
    expect(oll.some((l) => l.done === true)).toBe(false);
  });

  it('P3-08: a Chat streamError with include_usage and a large afterFrames drops the finish chunk and the usage chunk too', async () => {
    await start([{ reply: { text: 'ab', streamError: { afterFrames: 999, message: 'late' } } }]);
    const chat = parseSse(
      await (
        await post('/chat/completions', {
          ...chatReq({ stream: true }),
          stream_options: { include_usage: true },
        })
      ).text(),
    );
    expect(chat.some((e) => e.data === '[DONE]')).toBe(false);
    expect(JSON.parse(chat[chat.length - 1]?.data ?? '')).toMatchObject({
      error: { message: 'late' },
    });
    // Neither a finish_reason chunk nor a usage chunk: an error never follows a normal finish.
    expect(chat.some((e) => /"finish_reason":"(?:stop|length|tool_calls)"/.test(e.data))).toBe(
      false,
    );
    expect(chat.some((e) => /"usage":\{/.test(e.data))).toBe(false);
  });

  it('L16: splitWrites 1 on a big frame is fast (no timer per piece)', async () => {
    await start([
      { reply: { text: 'x'.repeat(2000), chunkSize: 2000, framing: { splitWrites: 1 } } },
    ]);
    const started = Date.now();
    const raw = await (await post('/chat/completions', chatReq({ stream: true }))).text();
    expect(parseSse(raw).length).toBeGreaterThan(3);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('L17: reasoning-only reply: message item with stop, none with length or filtered', async () => {
    await start([
      { match: { lastUser: 'stop' }, reply: { reasoning: [{ text: 't' }], finish: 'stop' } },
      { match: { lastUser: 'length' }, reply: { reasoning: [{ text: 't' }], finish: 'length' } },
      {
        match: { lastUser: 'filtered' },
        reply: { reasoning: [{ text: 't' }], finish: 'filtered' },
      },
    ]);
    const types = async (input: string, stream = false): Promise<string[]> => {
      if (!stream) {
        const j = (await (await post('/responses', responsesReq({ input }))).json()) as {
          output: { type: string }[];
        };
        return j.output.map((o) => o.type);
      }
      const ev = parseSse(
        await (await post('/responses', responsesReq({ input, stream: true }))).text(),
      );
      const last = JSON.parse(ev[ev.length - 1]?.data ?? '') as {
        response: { output: { type: string }[] };
      };
      return last.response.output.map((o) => o.type);
    };
    for (const stream of [false, true]) {
      expect(await types('stop', stream)).toEqual(['reasoning', 'message']);
      expect(await types('length', stream)).toEqual(['reasoning']);
      expect(await types('filtered', stream)).toEqual(['reasoning']);
    }
  });
});

describe('server lifecycle', () => {
  it('binds a free loopback port per instance and exposes its URLs', async () => {
    const a = await startFakeLlm();
    const b = await startFakeLlm();
    try {
      expect(a.port).not.toBe(b.port);
      expect(a.url).toBe(`http://127.0.0.1:${a.port}`);
      expect(a.baseUrl).toBe(`${a.url}/v1`);
    } finally {
      await a.stop();
      await b.stop();
    }
  });
});

describe('reply options of P3-20', () => {
  it('omitUsage leaves usage out of Chat bodies and streams and out of Responses bodies and streams', async () => {
    await start([{ reply: { text: 'hi', omitUsage: true } }]);
    const chat = (await (await post('/chat/completions', chatReq())).json()) as {
      usage?: unknown;
    };
    expect('usage' in chat).toBe(false);
    const chatStream = parseSse(
      await (
        await post(
          '/chat/completions',
          chatReq({ stream: true, stream_options: { include_usage: true } }),
        )
      ).text(),
    );
    expect(chatStream.some((e) => e.data.includes('"usage":{'))).toBe(false);
    const resp = (await (await post('/responses', responsesReq())).json()) as { usage?: unknown };
    expect('usage' in resp).toBe(false);
    const respStream = parseSse(
      await (await post('/responses', responsesReq({ stream: true }))).text(),
    );
    const last = JSON.parse(respStream[respStream.length - 1]?.data ?? '') as {
      response: { usage?: unknown };
    };
    expect('usage' in last.response).toBe(false);
  });

  it('streamError in json mode is a whole reply that says it failed (HTTP 200)', async () => {
    await start([{ reply: { text: 'x', mode: 'json', streamError: { code: 'rate_limit' } } }]);
    const responses = await post('/responses', responsesReq());
    expect(responses.status).toBe(200);
    expect(await responses.json()).toMatchObject({
      status: 'failed',
      error: { code: 'rate_limit' },
    });
    const chat = await post('/chat/completions', chatReq());
    expect(chat.status).toBe(200);
    expect(await chat.json()).toMatchObject({ error: { code: 'rate_limit' } });
  });

  it('heartbeatMs sends only keep-alive comments until the client goes away', async () => {
    await start([{ reply: { text: 'never', heartbeatMs: 10 } }]);
    const ctl = new AbortController();
    const res = await post('/chat/completions', chatReq({ stream: true }), ctl.signal);
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (text.split(': keep-alive').length < 4) {
      const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    ctl.abort();
    expect(text.startsWith(': keep-alive')).toBe(true);
    expect(text).not.toContain('data:');
  });

  it('holdOpen keeps the connection open after the last frame', async () => {
    await start([{ reply: { text: 'ok', holdOpen: true } }]);
    const ctl = new AbortController();
    const res = await post('/chat/completions', chatReq({ stream: true }), ctl.signal);
    const reader = res.body?.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('[DONE]')) {
      const { done, value } = (await reader?.read()) ?? { done: true, value: undefined };
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    expect(text).toContain('[DONE]');
    // The body has not ended: the next read stays pending.
    const next = await Promise.race([
      reader?.read().then(() => 'ended'),
      new Promise<string>((resolve) => setTimeout(() => resolve('open'), 150)),
    ]);
    expect(next).toBe('open');
    ctl.abort();
    await reader?.read().catch(() => undefined);
  });
});

describe('remote control (e2e specs in another process)', () => {
  async function control(method: string, path: string, body?: unknown): Promise<Response> {
    if (!fake) throw new Error('not started');
    return fetch(`${fake.url}/__fake/${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }

  it('is off unless asked for', async () => {
    await start([{ reply: { text: 'ok' } }]);
    const res = await control('GET', 'requests');
    expect(res.status).toBe(404);
  });

  it('replaces the scripts, lists the requests and resets them', async () => {
    fake = await startFakeLlm({ control: true });
    const put = await control('PUT', 'scripts', {
      scripts: [{ name: 'hi', match: { lastUser: 'hello' }, reply: { text: 'Hello there' } }],
    });
    expect(put.status).toBe(200);
    const res = await post('/chat/completions', chatReq({ stream: false }));
    expect(res.status).toBe(200);
    const listed = (await (await control('GET', 'requests')).json()) as {
      requests: { matched: boolean; scriptName: string }[];
    };
    expect(listed.requests).toHaveLength(1);
    expect(listed.requests[0]).toMatchObject({ matched: true, scriptName: 'hi' });
    expect((await control('POST', 'reset')).status).toBe(200);
    expect(
      ((await (await control('GET', 'requests')).json()) as { requests: [] }).requests,
    ).toEqual([]);
    const slot = (await (await control('POST', 'send-slot')).json()) as { waitMs: number };
    expect(slot.waitMs).toBe(0);
    for (let i = 0; i < 15; i += 1) await control('POST', 'send-slot');
    const full = (await (await control('POST', 'send-slot')).json()) as { waitMs: number };
    expect(full.waitMs).toBeGreaterThan(0);
    expect((await control('PUT', 'scripts', { scripts: 'no' })).status).toBe(400);
    expect((await control('GET', 'nothing')).status).toBe(404);
  });
});
