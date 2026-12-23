import { api } from '../../api/client.js';
import { isBoardFrameData } from './streamEvents.js';
import type { StreamFrame } from './streamEvents.js';

/** The slices of the browser APIs this file uses. Tests pass small fakes. */
export interface EventSourceLike {
  readyState: number;
  addEventListener: (
    type: string,
    listener: (event: { data?: unknown; lastEventId?: string }) => void,
  ) => void;
  removeEventListener: (
    type: string,
    listener: (event: { data?: unknown; lastEventId?: string }) => void,
  ) => void;
  close: () => void;
}

export interface LockManagerLike {
  /** `ifAvailable` and `signal` are mutually exclusive; `callback` gets null when not available. */
  request: (
    name: string,
    options: { signal?: AbortSignal; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown>,
  ) => Promise<unknown>;
}

export interface ChannelLike {
  postMessage: (message: unknown) => void;
  close: () => void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface TransportDeps {
  createEventSource: (url: string) => EventSourceLike;
  /** Missing in jsdom and old browsers; then each tab opens its own stream. */
  locks: LockManagerLike | undefined;
  createChannel: ((name: string) => ChannelLike) | undefined;
  /** Follow-up read after the browser gave up on the stream: `lost` for 401 and 404. */
  checkAccess: (boardKey: string, signal: AbortSignal) => Promise<'lost' | 'ok'>;
  /** Reconnect delay after a refused stream: starts here, doubles per failure up to the maximum. */
  reconnectDelayMs: number;
  reconnectMaxDelayMs: number;
}

const CLOSED = 2;

export function browserDeps(): TransportDeps {
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  const locks = nav && 'locks' in nav ? (nav.locks as unknown as LockManagerLike) : undefined;
  const channelCtor = typeof BroadcastChannel === 'undefined' ? undefined : BroadcastChannel;
  return {
    createEventSource: (url) => new EventSource(url),
    locks,
    createChannel: channelCtor
      ? (name) => new channelCtor(name) as unknown as ChannelLike
      : undefined,
    checkAccess: async (boardKey, signal) => {
      const result = await api.get(`/api/boards/${encodeURIComponent(boardKey)}`, signal);
      if (result.ok) return 'ok';
      // 401 and 404 only. A 429, 5xx or outage is not a loss of access.
      return result.error.code === 'unauthenticated' || result.error.code === 'not_found'
        ? 'lost'
        : 'ok';
    },
    reconnectDelayMs: 1000,
    reconnectMaxDelayMs: 30_000,
  };
}

function parseData(event: { data?: unknown }): unknown {
  if (typeof event.data !== 'string') return undefined;
  try {
    return JSON.parse(event.data);
  } catch {
    return undefined;
  }
}

function isFrame(value: unknown): value is StreamFrame {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as { kind?: unknown; data?: unknown };
  if (v.kind === 'board') return isBoardFrameData(v.data);
  return v.kind === 'resync' || v.kind === 'retro' || v.kind === 'lost';
}

function resyncFrame(event: { lastEventId?: string }): StreamFrame {
  // A resync with an id tells EventSource where to resume; the hook resets its last seen id.
  const id = event.lastEventId ? Number(event.lastEventId) : Number.NaN;
  return Number.isFinite(id) ? { kind: 'resync', id } : { kind: 'resync' };
}

/**
 * Owns one `EventSource` for a board. It listens to the named events (`board`, `resync`, `retro`),
 * and when the browser gives up (readyState CLOSED, which EventSource reports without a status)
 * it reads `GET /api/boards/:key`: 401 or 404 emits `lost`; anything else reconnects with capped
 * exponential backoff. A reconnect or a takeover (`resyncOnOpen`) emits a `resync` from the new
 * source's `open` event, so the refetch happens after the subscription is live (a new
 * EventSource has no Last-Event-ID). Returns a stop function.
 */
function startSource(
  boardKey: string,
  deps: TransportDeps,
  emit: (frame: StreamFrame) => void,
  resyncOnOpen: boolean,
): () => void {
  const abort = new AbortController();
  let stopped = false;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let detach: (() => void) | undefined;

  const open = (resync: boolean): void => {
    const source = deps.createEventSource(`/api/boards/${encodeURIComponent(boardKey)}/stream`);
    let announceResync = resync;
    const onOpen = (): void => {
      failures = 0;
      if (announceResync) {
        announceResync = false;
        emit({ kind: 'resync' });
      }
    };
    const onBoard = (event: { data?: unknown }): void => {
      const data = parseData(event);
      if (isBoardFrameData(data)) emit({ kind: 'board', data });
    };
    const onResync = (event: { lastEventId?: string }): void => emit(resyncFrame(event));
    const onRetro = (): void => emit({ kind: 'retro' });
    const onError = (): void => {
      if (source.readyState !== CLOSED) return; // the browser is reconnecting by itself
      detach?.();
      void deps.checkAccess(boardKey, abort.signal).then(
        (verdict) => {
          if (stopped) return;
          if (verdict === 'lost') {
            emit({ kind: 'lost' });
            return;
          }
          const delay = Math.min(deps.reconnectMaxDelayMs, deps.reconnectDelayMs * 2 ** failures);
          failures += 1;
          timer = setTimeout(() => {
            timer = undefined;
            if (!stopped) open(true);
          }, delay);
        },
        () => undefined, // aborted on stop
      );
    };
    source.addEventListener('open', onOpen);
    source.addEventListener('board', onBoard);
    source.addEventListener('resync', onResync);
    source.addEventListener('retro', onRetro);
    source.addEventListener('error', onError);
    detach = () => {
      source.removeEventListener('open', onOpen);
      source.removeEventListener('board', onBoard);
      source.removeEventListener('resync', onResync);
      source.removeEventListener('retro', onRetro);
      source.removeEventListener('error', onError);
      source.close();
      detach = undefined;
    };
  };

  open(resyncOnOpen);
  return () => {
    stopped = true;
    abort.abort();
    if (timer !== undefined) clearTimeout(timer);
    detach?.();
  };
}

/**
 * One stream per board per browser. With Web Locks and BroadcastChannel, the tab holding the lock
 * `anson-board-stream:<key>` owns the `EventSource` and posts every frame to the channel; the
 * other tabs only listen. A tab that finds the lock taken (`ifAvailable` gives a null lock) and later gets it is taking
 * over, so it emits a `resync` once its stream is open. Without either API every tab opens its own
 * stream. The returned function releases everything.
 */
export function openBoardStream(
  boardKey: string,
  onFrame: (frame: StreamFrame) => void,
  deps: TransportDeps,
): () => void {
  const { locks, createChannel } = deps;
  if (!locks || !createChannel) return startSource(boardKey, deps, onFrame, false);

  const name = `anson-board-stream:${encodeURIComponent(boardKey)}`;
  const channel = createChannel(name);
  const abort = new AbortController();
  let disposed = false;
  let isOwner = false;
  let release: (() => void) | undefined;
  let stopSource: (() => void) | undefined;

  channel.onmessage = (event) => {
    if (disposed) return;
    if (!isFrame(event.data)) return;
    onFrame(event.data);
  };
  const emit = (frame: StreamFrame): void => {
    onFrame(frame);
    channel.postMessage(frame);
  };

  // Holding the lock means owning the stream until released.
  const own = (resync: boolean): Promise<void> => {
    if (disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      release = resolve;
      isOwner = true;
      stopSource = startSource(boardKey, deps, emit, resync);
    });
  };
  // Without a signal this resolves at once: a null lock means another tab owns the stream, so a
  // later takeover always resyncs (messages between tabs alone race when tabs open together).
  // Then wait for the lock; getting it after waiting is a takeover. A failure other than an abort
  // (no lock service, a blocked request) falls back to this tab's own stream.
  const fallback = (): void => {
    if (disposed || isOwner || stopSource) return;
    stopSource = startSource(boardKey, deps, onFrame, false);
  };
  const acquire = async (): Promise<void> => {
    await locks.request(name, { ifAvailable: true }, (lock) =>
      lock === null ? Promise.resolve() : own(false),
    );
    if (disposed || isOwner) return;
    await locks.request(name, { signal: abort.signal }, () => own(true));
  };
  acquire().catch((cause: unknown) => {
    if (disposed || (cause instanceof Error && cause.name === 'AbortError')) return;
    fallback();
  });

  return () => {
    disposed = true;
    abort.abort();
    stopSource?.();
    release?.();
    channel.onmessage = null;
    channel.close();
  };
}
