// Test helpers for the wizard steps: a fetch stub keyed by "METHOD url" and a hand-driven
// `text/event-stream` body (jsdom has no streaming fetch).
import { act } from '@testing-library/react';
import { fakeResponse } from '../../api/fakeResponse.js';

export interface Call {
  method: string;
  url: string;
  body: unknown;
  signal: AbortSignal | undefined;
}

export type Handler = (call: Call) => Response | Promise<Response>;

/** Installs a fetch stub; an unmatched request answers 404. Returns the recorded calls. */
export function stubFetch(handlers: Record<string, Handler>): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const call: Call = {
      method,
      url,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init?.signal ?? undefined,
    };
    calls.push(call);
    const handler = handlers[`${method} ${url}`];
    return Promise.resolve(
      handler ? handler(call) : fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404),
    );
  }) as typeof fetch;
  return calls;
}

export interface LiveStream {
  response: Response;
  /** Sends one frame (event name and JSON data). */
  frame: (event: string, data: unknown) => void;
  /** Sends raw text (a comment, half a frame). */
  raw: (text: string) => void;
  /** Sends raw bytes (to split a multibyte character). */
  bytes: (data: Uint8Array) => void;
  end: () => void;
  fail: () => void;
  cancelled: () => boolean;
}

/** A streamed 200 response whose chunks the test pushes. */
export function liveStream(): LiveStream {
  const encoder = new TextEncoder();
  const queue: Array<Uint8Array | 'end' | 'fail'> = [];
  let waiting: ((r: { done: boolean; value?: Uint8Array }, fail?: boolean) => void) | undefined;
  let waitingFail: ((e: Error) => void) | undefined;
  let cancelled = false;
  const wake = (): void => {
    const next = queue.shift();
    if (next === undefined || waiting === undefined) {
      if (next !== undefined) queue.unshift(next);
      return;
    }
    const resolve = waiting;
    const reject = waitingFail;
    waiting = undefined;
    waitingFail = undefined;
    if (next === 'end') resolve({ done: true });
    else if (next === 'fail') reject?.(new Error('connection reset'));
    else resolve({ done: false, value: next });
  };
  const reader = {
    read: () =>
      new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
        waiting = resolve;
        waitingFail = reject;
        wake();
      }),
    cancel: () => {
      cancelled = true;
      queue.push('end');
      wake();
      return Promise.resolve();
    },
  };
  const response = {
    ok: true,
    status: 200,
    body: { getReader: () => reader },
    text: () => Promise.resolve(''),
  } as unknown as Response;
  const push = (item: Uint8Array | 'end' | 'fail'): void => {
    queue.push(item);
    wake();
  };
  return {
    response,
    frame: (event, data) =>
      push(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)),
    raw: (text) => push(encoder.encode(text)),
    bytes: (data) => push(data),
    end: () => push('end'),
    fail: () => push('fail'),
    cancelled: () => cancelled,
  };
}

export const errorResponse = (code: string, status: number, extra: object = {}): Response =>
  fakeResponse({ error: { code, message: 'x', ...extra } }, status);

/** Lets every pending promise callback (and the state updates they cause) run, with no timer. */
export async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });
}

/** `act` for a plain synchronous step (a frame pushed into a stream) that also lets promises settle. */
export function actSync(step: () => void): Promise<void> {
  return act(async () => {
    step();
    await Promise.resolve();
  });
}
