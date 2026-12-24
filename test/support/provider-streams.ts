/**
 * Helpers for the stream tests (P3-08): collect the events of `ModelClient.stream`, build a
 * `ProviderStream` from scripted chunks (no network), and a tiny raw HTTP server that sends exact
 * bytes (for framing the fake LLM does not produce: a frame without its last blank line, an odd
 * content type).
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import { Headers } from 'undici';
import { err, ok } from '../../src/shared/index';
import type { ProviderStream } from '../../src/server/providers/client';
import type { ModelError } from '../../src/server/providers/errors';
import type { ModelStreamEvent } from '../../src/server/providers/types';

export async function collectEvents(
  events: AsyncIterable<ModelStreamEvent>,
): Promise<ModelStreamEvent[]> {
  const out: ModelStreamEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

/** The text of all `text` events. */
export function textOf(events: readonly ModelStreamEvent[]): string {
  return events.map((e) => (e.type === 'text' ? e.delta : '')).join('');
}

/** What a scripted stream does on a read: send these bytes (a string is UTF-8 encoded), or fail. */
/** `{ hang: true }`: the read never returns, until `cancel()` ends it. */
export type StreamStep = string | Uint8Array | { error: ModelError } | { hang: true };

export interface ScriptedStream extends ProviderStream {
  /** True once `cancel()` was called. */
  readonly cancelled: boolean;
  /** Reads that were asked for. */
  readonly reads: number;
}

export function scriptedStream(steps: readonly StreamStep[], contentType?: string): ScriptedStream {
  const queue = [...steps];
  let cancelled = false;
  let reads = 0;
  let release: (() => void) | undefined;
  return {
    status: 200,
    headers: new Headers(contentType === undefined ? {} : { 'content-type': contentType }),
    attempts: 1,
    get cancelled() {
      return cancelled;
    },
    get reads() {
      return reads;
    },
    read() {
      reads++;
      const step = cancelled ? undefined : queue.shift();
      if (step === undefined) return Promise.resolve(ok(null));
      if (typeof step === 'object' && 'hang' in step) {
        return new Promise((resolve) => {
          release = () => resolve(ok(null));
        });
      }
      if (typeof step === 'string') return Promise.resolve(ok(new TextEncoder().encode(step)));
      if (step instanceof Uint8Array) return Promise.resolve(ok(step));
      return Promise.resolve(err(step.error));
    },
    cancel() {
      cancelled = true;
      release?.();
      return Promise.resolve();
    },
  };
}

/** Cuts `bytes` into pieces of the given sizes (cycled), so a cut can fall inside a character. */
export function splitBytes(bytes: Uint8Array, sizes: readonly number[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  let at = 0;
  for (let i = 0; at < bytes.length; i++) {
    const size = Math.max(1, sizes[i % sizes.length] ?? 1);
    out.push(bytes.subarray(at, at + size));
    at += size;
  }
  return out;
}

export interface RawServer {
  /** `http://127.0.0.1:PORT/v1`. */
  baseUrl: string;
  requests: number;
  /** Resolves when the connection of the first request closes (the client hung up, or the reply ended). */
  closed: Promise<void>;
  /** TCP connections accepted so far (two calls on one keep-alive connection count 1). */
  connections: number;
  stop(): Promise<void>;
}

export interface RawReply {
  contentType?: string;
  /** Bytes written one after the other, then the response ends. */
  chunks: readonly (string | Uint8Array)[];
  status?: number;
  /** Wait this long before each chunk after the first (default: the next tick). */
  pauseMs?: number;
  /** Do not end the response after the last chunk: the connection stays open until the client or `stop()` closes it. */
  hold?: boolean;
}

/** Answers every POST with exactly this reply (the body of the request is read and ignored). */
export async function startRawServer(reply: RawReply): Promise<RawServer> {
  const sockets = new Set<Socket>();
  const state = { requests: 0, connections: 0 };
  let markClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      state.requests++;
      res.on('close', markClosed);
      res.writeHead(reply.status ?? 200, {
        ...(reply.contentType === undefined ? {} : { 'Content-Type': reply.contentType }),
      });
      let i = 0;
      const next = (): void => {
        const chunk = reply.chunks[i++];
        if (chunk === undefined) {
          if (reply.hold !== true) res.end();
          return;
        }
        const pause = i > 1 && reply.pauseMs !== undefined ? reply.pauseMs : 0;
        res.write(chunk, () => {
          if (pause > 0) setTimeout(next, reply.pauseMs);
          else setImmediate(next);
        });
      };
      next();
    });
  });
  server.on('connection', (socket) => {
    state.connections++;
    socket.setNoDelay(true);
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('raw server: no address');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get requests() {
      return state.requests;
    },
    closed,
    get connections() {
      return state.connections;
    },
    async stop() {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const s of sockets) s.destroy();
      await closed;
    },
  };
}
