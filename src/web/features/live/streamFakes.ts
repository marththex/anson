// Small fakes for the browser APIs the live-updates transport uses (EventSource, Web Locks,
// BroadcastChannel). jsdom has none of them. Used by tests only.
import type {
  ChannelLike,
  EventSourceLike,
  LockManagerLike,
  TransportDeps,
} from './streamTransport.js';

type Listener = (event: { data?: unknown; lastEventId?: string }) => void;

export class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  readonly listeners = new Map<string, Set<Listener>>();

  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  listenerCount(): number {
    let n = 0;
    for (const set of this.listeners.values()) n += set.size;
    return n;
  }

  emit(type: string, data?: unknown, lastEventId?: string): void {
    const event: { data?: unknown; lastEventId?: string } =
      data === undefined ? {} : { data: JSON.stringify(data) };
    if (lastEventId !== undefined) event.lastEventId = lastEventId;
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  /** The browser gave up (a non-200 answer): readyState CLOSED, then an `error` event. */
  fail(): void {
    this.readyState = 2;
    this.emit('error');
  }
}

export class FakeLocks implements LockManagerLike {
  held = new Set<string>();
  private readonly waiting = new Map<
    string,
    { run: () => void; reject: (reason: unknown) => void }[]
  >();

  request(
    name: string,
    options: { signal?: AbortSignal; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<unknown>,
  ): Promise<unknown> {
    if (options.ifAvailable && this.held.has(name)) {
      return callback(null).then(() => undefined);
    }
    return new Promise((resolve, reject) => {
      const run = (): void => {
        this.held.add(name);
        void callback({ name }).then(
          (value) => {
            this.release(name);
            resolve(value);
          },
          (cause: unknown) => {
            this.release(name);
            reject(cause instanceof Error ? cause : new Error(String(cause)));
          },
        );
      };
      if (!this.held.has(name)) {
        run();
        return;
      }
      const entry = { run, reject };
      const queue = this.waiting.get(name) ?? [];
      queue.push(entry);
      this.waiting.set(name, queue);
      options.signal?.addEventListener('abort', () => {
        const index = queue.indexOf(entry);
        if (index >= 0) {
          queue.splice(index, 1);
          reject(new Error('AbortError'));
        }
      });
    });
  }

  private release(name: string): void {
    this.held.delete(name);
    this.waiting.get(name)?.shift()?.run();
  }
}

/** Channels with the same name deliver to each other, never to themselves. */
export class FakeChannelBus {
  private readonly open = new Set<FakeChannel>();
  created = 0;

  create(name: string): ChannelLike {
    this.created += 1;
    const channel = new FakeChannel(name, this);
    this.open.add(channel);
    return channel;
  }

  openCount(): number {
    return this.open.size;
  }

  deliver(from: FakeChannel, message: unknown): void {
    for (const channel of this.open) {
      if (channel !== from && channel.name === from.name) channel.onmessage?.({ data: message });
    }
  }

  remove(channel: FakeChannel): void {
    this.open.delete(channel);
  }
}

class FakeChannel implements ChannelLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;

  constructor(
    readonly name: string,
    private readonly bus: FakeChannelBus,
  ) {}

  postMessage(message: unknown): void {
    this.bus.deliver(this, message);
  }

  close(): void {
    this.bus.remove(this);
  }
}

export function fakeDeps(overrides: Partial<TransportDeps> = {}): TransportDeps {
  return {
    createEventSource: (url) => new FakeEventSource(url),
    locks: undefined,
    createChannel: undefined,
    checkAccess: () => Promise.resolve('ok'),
    reconnectDelayMs: 1000,
    reconnectMaxDelayMs: 8000,
    ...overrides,
  };
}
