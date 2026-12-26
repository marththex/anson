import { liveStream } from '../features/wizard/wizardTestKit.js';
import { readSseFrames } from './sse.js';
import type { SseFrame } from './sse.js';

async function collect(iter: AsyncGenerator<SseFrame>): Promise<SseFrame[]> {
  const out: SseFrame[] = [];
  for await (const frame of iter) out.push(frame);
  return out;
}

describe('readSseFrames', () => {
  it('parses frames split across chunks, skips comments and bad JSON, handles CRLF', async () => {
    const stream = liveStream();
    const done = collect(readSseFrames(stream.response, new AbortController().signal));
    stream.raw(': ping\n\n');
    stream.raw('event: run\ndata: {"runId"');
    stream.raw(':"r1"}\r\n\r\n');
    stream.raw('event: broken\ndata: {nope\n\n');
    stream.raw('data: {"a":1}\n\n');
    stream.raw('event: nodata\n\n');
    stream.end();
    expect(await done).toEqual([
      { event: 'run', data: { runId: 'r1' } },
      { event: 'message', data: { a: 1 } },
    ]);
  });

  it('stops and cancels the body when the signal aborts', async () => {
    const stream = liveStream();
    const controller = new AbortController();
    const frames = readSseFrames(stream.response, controller.signal);
    stream.frame('run', { runId: 'r1' });
    expect((await frames.next()).value).toEqual({ event: 'run', data: { runId: 'r1' } });
    const next = frames.next();
    controller.abort();
    expect((await next).done).toBe(true);
    expect(stream.cancelled()).toBe(true);
  });

  it('handles a CRLF split between chunks at every position, and bare CR line endings', async () => {
    const text = 'event: run\r\ndata: {"a":1}\r\n\r\nevent: x\rdata: {"b":2}\r\r';
    for (let cut = 1; cut < text.length; cut += 1) {
      const stream = liveStream();
      const done = collect(readSseFrames(stream.response, new AbortController().signal));
      stream.raw(text.slice(0, cut));
      stream.raw(text.slice(cut));
      stream.raw('\n\n'); // a closing blank line, so a trailing CR is never left waiting
      stream.end();
      expect(await done).toEqual([
        { event: 'run', data: { a: 1 } },
        { event: 'x', data: { b: 2 } },
      ]);
    }
  });

  it('joins multi-line data and keeps a multibyte character split between chunks', async () => {
    const bytes = new TextEncoder().encode('data: {"t":\ndata: "é€"}\n\n');
    const stream = liveStream();
    const done = collect(readSseFrames(stream.response, new AbortController().signal));
    const at = bytes.indexOf(0xe2) + 1; // inside the three-byte euro sign
    stream.bytes(bytes.slice(0, at));
    stream.bytes(bytes.slice(at));
    stream.end();
    expect(await done).toEqual([{ event: 'message', data: { t: 'é€' } }]);
  });

  it('yields nothing for a response with no body', async () => {
    const response = { body: null } as unknown as Response;
    expect(await collect(readSseFrames(response, new AbortController().signal))).toEqual([]);
  });
});
