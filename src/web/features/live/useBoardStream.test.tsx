import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { fakeResponse } from '../../api/fakeResponse.js';
import { AuthProvider, useAuth } from '../../app/auth.js';
import { Announcer } from '../../components/Announcer.js';
import { queryKeys } from './queryKeys.js';
import { invalidationsFor } from './streamEvents.js';
import type { BoardFrameData } from './streamEvents.js';
import { FakeChannelBus, FakeEventSource, FakeLocks, fakeDeps } from './streamFakes.js';
import type { ChannelLike, TransportDeps } from './streamTransport.js';
import { useBoardStream } from './useBoardStream.js';

const reads = { items: 0, view: 0, members: 0, retro: 0, sprints: 0 };
let itemsData: unknown = { items: [] };

function frame(type: string, extra: Partial<BoardFrameData> = {}): BoardFrameData {
  return {
    id: 1,
    type,
    entityType: 'item',
    entityId: 'e1',
    itemId: 'i1',
    entityVersion: 2,
    actorType: 'user',
    actorId: 'other',
    ...extra,
  };
}

function useRead(name: keyof typeof reads, key: readonly unknown[], data: () => unknown): void {
  useQuery({
    queryKey: key,
    queryFn: () => {
      reads[name] += 1;
      return Promise.resolve(data());
    },
  });
}

function Probe({ boardKey, deps }: { boardKey: string; deps: TransportDeps }): ReactNode {
  const { accessLost } = useBoardStream(boardKey, deps, { flushMs: 10 });
  const { state } = useAuth();
  const read = useRead;
  read('items', queryKeys.items(boardKey), () => itemsData);
  read('view', queryKeys.view(boardKey), () => ({ columns: [] }));
  read('members', queryKeys.members(boardKey), () => ({ items: [] }));
  read('retro', queryKeys.retro(boardKey), () => ({}));
  read('sprints', queryKeys.sprints(boardKey), () => ({ items: [] }));
  return (
    <p>
      {state.status} {accessLost ? 'lost' : 'access ok'}
    </p>
  );
}

function Tab({ boardKey, deps }: { boardKey: string; deps: TransportDeps }): ReactNode {
  return <Probe boardKey={boardKey} deps={deps} />;
}

let client: QueryClient;

function mount(boardKey: string, deps: TransportDeps): ReturnType<typeof render> {
  const result = render(
    <QueryClientProvider client={client}>
      <Announcer>
        <AuthProvider>
          <Tab boardKey={boardKey} deps={deps} />
        </AuthProvider>
      </Announcer>
    </QueryClientProvider>,
  );
  return result;
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  FakeEventSource.instances = [];
  Object.assign(reads, { items: 0, view: 0, members: 0, retro: 0, sprints: 0 });
  itemsData = { items: [] };
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  globalThis.fetch = jest.fn(() =>
    Promise.resolve(fakeResponse({ csrfToken: 't', user: { id: 'me' } })),
  );
});

afterEach(() => {
  jest.useRealTimers();
});

describe('invalidation map', () => {
  it('maps event types to query-key prefixes', () => {
    expect(invalidationsFor('ANS', 'board.ranksRebalanced')).toEqual([queryKeys.items('ANS')]);
    expect(invalidationsFor('ANS', 'item.moved')).toEqual(
      expect.arrayContaining([queryKeys.items('ANS'), queryKeys.sprints('ANS')]),
    );
    expect(invalidationsFor('ANS', 'comment.added')).toEqual(
      expect.arrayContaining([queryKeys.itemDetails('ANS'), queryKeys.history('ANS')]),
    );
    expect(invalidationsFor('ANS', 'board.memberRemoved')).toEqual(
      expect.arrayContaining([queryKeys.members('ANS'), queryKeys.view('ANS')]),
    );
    expect(invalidationsFor('ANS', 'sprint.started')).toEqual(
      expect.arrayContaining([queryKeys.sprints('ANS'), queryKeys.view('ANS')]),
    );
    expect(invalidationsFor('ANS', 'something.new')).toEqual([queryKeys.boardAll('ANS')]);
  });

  it('refetches only the mapped queries for a board frame', async () => {
    const source = () => FakeEventSource.instances[0] as FakeEventSource;
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const before = { ...reads };
    act(() => source().emit('board', frame('comment.added')));
    await settle();
    expect(reads.items).toBe(before.items);
    expect(reads.members).toBe(before.members);
    act(() => source().emit('board', frame('item.moved', { id: 2 })));
    await waitFor(() => expect(reads.items).toBe(before.items + 1));
    expect(reads.members).toBe(before.members);
  });

  it('refetches item ranks on board.ranksRebalanced and nothing else', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const before = { ...reads };
    act(() =>
      FakeEventSource.instances[0]?.emit(
        'board',
        frame('board.ranksRebalanced', { entityType: 'board', itemId: null }),
      ),
    );
    await waitFor(() => expect(reads.items).toBe(before.items + 1));
    expect(reads.view).toBe(before.view);
    expect(reads.members).toBe(before.members);
  });

  it('refetches everything for the board on resync and the retro on a retro frame', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const before = { ...reads };
    act(() => FakeEventSource.instances[0]?.emit('retro', { retroId: 'r1' }));
    await waitFor(() => expect(reads.retro).toBe(before.retro + 1));
    expect(reads.items).toBe(before.items);
    act(() => FakeEventSource.instances[0]?.emit('resync', {}));
    await waitFor(() => {
      expect(reads.items).toBe(before.items + 1);
      expect(reads.view).toBe(before.view + 1);
      expect(reads.members).toBe(before.members + 1);
      expect(reads.sprints).toBe(before.sprints + 1);
    });
  });

  it('drops frames whose id is not above the last seen', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const source = FakeEventSource.instances[0];
    act(() => source?.emit('board', frame('item.updated', { id: 5 })));
    await waitFor(() => expect(reads.items).toBe(2));
    act(() => source?.emit('board', frame('item.updated', { id: 5 })));
    act(() => source?.emit('board', frame('item.updated', { id: 4 })));
    await settle();
    expect(reads.items).toBe(2);
  });
});

describe('transport without Web Locks or BroadcastChannel', () => {
  it('opens one EventSource per tab and cleans up on unmount', async () => {
    const { unmount } = mount('ANS', fakeDeps());
    await settle();
    expect(FakeEventSource.instances).toHaveLength(1);
    const source = FakeEventSource.instances[0] as FakeEventSource;
    expect(source.url).toBe('/api/boards/ANS/stream');
    expect(source.listenerCount()).toBe(5);
    unmount();
    expect(source.closed).toBe(true);
    expect(source.listenerCount()).toBe(0);
  });

  it('closes the old stream and opens a new one when the board changes', async () => {
    const deps = fakeDeps();
    const { rerender } = mount('ANS', deps);
    await settle();
    rerender(
      <QueryClientProvider client={client}>
        <Announcer>
          <AuthProvider>
            <Tab boardKey="DEV" deps={deps} />
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>,
    );
    await settle();
    expect(FakeEventSource.instances.map((s) => [s.url, s.closed])).toEqual([
      ['/api/boards/ANS/stream', true],
      ['/api/boards/DEV/stream', false],
    ]);
  });
});

describe('transport with Web Locks and BroadcastChannel', () => {
  it('opens one EventSource for two tabs and relays frames to the other tab', async () => {
    const locks = new FakeLocks();
    const bus = new FakeChannelBus();
    const deps = fakeDeps({ locks, createChannel: (n) => bus.create(n) });
    const clientB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const clientA = client;
    const a = mount('ANS', deps);
    await settle();
    client = clientB;
    const b = mount('ANS', deps);
    await settle();
    expect(FakeEventSource.instances).toHaveLength(1);

    // The relayed frame reaches the second tab's query cache.
    const spyB = jest.spyOn(clientB, 'invalidateQueries');
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved')));
    await waitFor(() => expect(spyB).toHaveBeenCalled());
    await settle();

    // The owner tab closes: the waiting tab takes the lock and opens its own stream. The resync
    // comes only once that stream is open, so the refetch happens after the subscription exists.
    const resyncCalls = (): number =>
      spyB.mock.calls.filter(([f]) => JSON.stringify(f?.queryKey) === '["board","ANS"]').length;
    expect(resyncCalls()).toBe(0);
    a.unmount();
    await settle();
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[0]?.closed).toBe(true);
    expect(FakeEventSource.instances[1]?.closed).toBe(false);
    await new Promise((r) => setTimeout(r, 30));
    expect(resyncCalls()).toBe(0);
    act(() => FakeEventSource.instances[1]?.emit('open'));
    await waitFor(() => expect(resyncCalls()).toBe(1));

    b.unmount();
    expect(FakeEventSource.instances[1]?.closed).toBe(true);
    await settle();
    expect(bus.openCount()).toBe(0);
    expect(locks.held.size).toBe(0);
    clientA.clear();
  });

  it('a follower that never heard a frame still resyncs when it takes over', async () => {
    const locks = new FakeLocks();
    const bus = new FakeChannelBus();
    const deps = fakeDeps({ locks, createChannel: (n) => bus.create(n) });
    const a = mount('ANS', deps);
    await settle();
    mount('ANS', deps);
    await settle();
    const before = reads.items;
    a.unmount();
    await settle();
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => FakeEventSource.instances[1]?.emit('open'));
    await waitFor(() => expect(reads.items).toBe(before + 1));
  });

  it('detects an existing owner by the lock, not by messages, so a takeover always resyncs', async () => {
    // Two tabs opening at once can miss each other's hello: the channel here delivers nothing.
    const locks = new FakeLocks();
    const deaf = (): ChannelLike => ({
      postMessage: () => undefined,
      close: () => undefined,
      onmessage: null,
    });
    const deps = fakeDeps({ locks, createChannel: deaf });
    const a = mount('ANS', deps);
    await settle();
    mount('ANS', deps);
    await settle();
    expect(FakeEventSource.instances).toHaveLength(1);
    const before = reads.items;
    a.unmount();
    await settle();
    expect(FakeEventSource.instances).toHaveLength(2);
    act(() => FakeEventSource.instances[1]?.emit('open'));
    await waitFor(() => expect(reads.items).toBe(before + 1));
  });

  it('falls back to a stream of its own when the lock request fails', async () => {
    const locks = new FakeLocks();
    jest.spyOn(locks, 'request').mockRejectedValue(new Error('SecurityError'));
    const bus = new FakeChannelBus();
    const deps = fakeDeps({ locks, createChannel: (n) => bus.create(n) });
    mount('ANS', deps);
    await settle();
    expect(FakeEventSource.instances).toHaveLength(1);
    const before = reads.items;
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved')));
    await waitFor(() => expect(reads.items).toBe(before + 1));
  });

  it('a tab that unmounts while waiting for the lock never opens a stream', async () => {
    const locks = new FakeLocks();
    const bus = new FakeChannelBus();
    const deps = fakeDeps({ locks, createChannel: (n) => bus.create(n) });
    const a = mount('ANS', deps);
    await settle();
    const b = mount('ANS', deps);
    await settle();
    b.unmount();
    a.unmount();
    await settle();
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(bus.openCount()).toBe(0);
    expect(locks.held.size).toBe(0);
  });
});

describe('unmount and access lost', () => {
  it('flushes frames still waiting for the flush window when the hook unmounts', async () => {
    const spy = jest.spyOn(client, 'invalidateQueries');
    const view = mount('ANS', fakeDeps());
    await settle();
    spy.mockClear();
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved')));
    // Unmount before the 10 ms flush window ends.
    view.unmount();
    expect(spy).toHaveBeenCalledWith({ queryKey: ['board', 'ANS', 'items'] });
  });

  it('keeps the view query when access is lost, so no Loading or error screen shows first', async () => {
    const checkAccess = jest.fn(() => Promise.resolve('lost' as const));
    mount('ANS', fakeDeps({ checkAccess }));
    await screen.findByText(/signed-in/);
    await settle();
    client.setQueryData(['board', 'ANS', 'view'], { columns: [] });
    client.setQueryData(['board', 'ANS', 'items', 'backlog'], { items: [] });
    act(() => FakeEventSource.instances[0]?.fail());
    await screen.findByText(/\blost\b/);
    expect(client.getQueryData(['board', 'ANS', 'view'])).toBeDefined();
    expect(client.getQueryData(['board', 'ANS', 'items', 'backlog'])).toBeUndefined();
  });
});

describe('access lost and stale results', () => {
  it('reads the board after the stream closes and shows access lost on 401 or 404', async () => {
    const checkAccess = jest.fn(() => Promise.resolve('lost' as const));
    mount('ANS', fakeDeps({ checkAccess }));
    await screen.findByText(/signed-in/);
    act(() => FakeEventSource.instances[0]?.emit('error')); // still reconnecting: no check
    expect(checkAccess).not.toHaveBeenCalled();
    act(() => FakeEventSource.instances[0]?.fail());
    expect(await screen.findByText(/\blost\b/)).toBeInTheDocument();
    expect(checkAccess).toHaveBeenCalledWith('ANS', expect.any(AbortSignal));
  });

  it('reconnects with capped exponential backoff and resyncs once the new stream is open', async () => {
    jest.useFakeTimers();
    mount('ANS', fakeDeps({ reconnectDelayMs: 1000, reconnectMaxDelayMs: 3000 }));
    await settle();
    const before = reads.items;
    act(() => FakeEventSource.instances[0]?.fail());
    await settle();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(999);
    });
    expect(FakeEventSource.instances).toHaveLength(1);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1);
    });
    expect(FakeEventSource.instances).toHaveLength(2);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(reads.items).toBe(before); // not before the stream is open
    // The second attempt fails too: the delay doubles, then stays at the cap.
    act(() => FakeEventSource.instances[1]?.fail());
    await settle();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    expect(FakeEventSource.instances).toHaveLength(3);
    act(() => FakeEventSource.instances[2]?.fail());
    await settle();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(3000);
    });
    expect(FakeEventSource.instances).toHaveLength(4);
    act(() => FakeEventSource.instances[3]?.emit('open'));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(reads.items).toBe(before + 1);
    expect(screen.getByText(/access ok/)).toBeInTheDocument();
  });

  it('ignores an access check that finishes after unmount', async () => {
    let finish: (v: 'lost' | 'ok') => void = () => undefined;
    const checkAccess = jest.fn(() => new Promise<'lost' | 'ok'>((resolve) => (finish = resolve)));
    const { unmount } = mount('ANS', fakeDeps({ checkAccess }));
    await settle();
    act(() => FakeEventSource.instances[0]?.fail());
    const spy = jest.spyOn(client, 'invalidateQueries');
    unmount();
    await act(async () => {
      finish('lost');
      await Promise.resolve();
    });
    expect(spy).not.toHaveBeenCalled();
    expect(FakeEventSource.instances).toHaveLength(1);
  });
});

describe('announcements', () => {
  beforeEach(() => jest.useFakeTimers());

  async function ready(): Promise<FakeEventSource> {
    mount('ANS', fakeDeps());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    await screen.findByText(/signed-in/);
    return FakeEventSource.instances[0] as FakeEventSource;
  }

  it("says other people's changes with names from the cache and skips the user's own", async () => {
    itemsData = { items: [{ id: 'i1', key: 'ANS-12', columnName: 'Review' }] };
    const source = await ready();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    act(() => source.emit('board', frame('item.moved', { id: 1, actorId: 'me' })));
    act(() => source.emit('board', frame('item.moved', { id: 2 })));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2100);
    });
    const region = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(region.textContent).toBe('ANS-12 moved to Review');
  });

  it('uses generic wording when the item is not cached and never announces retro frames', async () => {
    const source = await ready();
    act(() => source.emit('board', frame('item.updated', { itemId: 'unknown' })));
    act(() => source.emit('retro', { retroId: 'r1' }));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2100);
    });
    const region = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(region.textContent).toBe('An item was updated');
  });

  it('coalesces a burst into three lines and "N more updates"', async () => {
    const source = await ready();
    for (let id = 1; id <= 5; id += 1) {
      act(() => source.emit('board', frame('item.created', { id })));
    }
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2100);
    });
    const region = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(Array.from(region.querySelectorAll('p')).map((p) => p.textContent)).toEqual([
      'An item was created',
      'An item was created',
      'An item was created',
      '2 more updates',
    ]);
  });
});

describe('coalescing, stale names, resume ids and lost access', () => {
  it('flushes a burst of frames once with de-duplicated key prefixes', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const spy = jest.spyOn(client, 'invalidateQueries');
    const before = reads.items;
    act(() => {
      for (let id = 1; id <= 30; id += 1) {
        FakeEventSource.instances[0]?.emit('board', frame('item.sprintSet', { id }));
      }
    });
    await waitFor(() => expect(reads.items).toBe(before + 1));
    await settle();
    const keys = spy.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
    expect(keys).toHaveLength(new Set(keys).size);
    expect(keys).toHaveLength(invalidationsFor('ANS', 'item.sprintSet').length);
    expect(reads.items).toBe(before + 1);
  });

  it('drops a prefix that a broader one covers', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const spy = jest.spyOn(client, 'invalidateQueries');
    act(() => {
      FakeEventSource.instances[0]?.emit('board', frame('item.moved', { id: 1 }));
      FakeEventSource.instances[0]?.emit('resync', {});
    });
    await settle();
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy.mock.calls.map(([f]) => f?.queryKey)).toEqual([['board', 'ANS']]);
  });

  it('resets the last seen id on a resync that carries one', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    const source = FakeEventSource.instances[0];
    act(() => source?.emit('board', frame('item.updated', { id: 500 })));
    await waitFor(() => expect(reads.items).toBe(2));
    // After a database restore the stream resumes from a lower id.
    act(() => source?.emit('resync', {}, '10'));
    await waitFor(() => expect(reads.items).toBe(3));
    act(() => source?.emit('board', frame('item.updated', { id: 11 })));
    await waitFor(() => expect(reads.items).toBe(4));
  });

  it('names an item from the fresh active cache, not from a stale inactive list', async () => {
    jest.useFakeTimers();
    itemsData = { items: [{ id: 'i1', key: 'ANS-1', columnName: 'Done' }] };
    mount('ANS', fakeDeps());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    // A Backlog list nobody is looking at still says To Do.
    client.setQueryData(['board', 'ANS', 'items', 'backlog'], {
      items: [{ id: 'i1', key: 'ANS-1', columnName: 'To Do' }],
    });
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved')));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2100);
    });
    const region = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(region.textContent).toBe('ANS-1 moved to Done');
  });

  it('falls back to generic wording when only a stale cache knows the item', async () => {
    jest.useFakeTimers();
    mount('ANS', fakeDeps());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(10);
    });
    client.setQueryData(['board', 'ANS', 'items', 'backlog'], {
      items: [{ id: 'i1', key: 'ANS-1', columnName: 'To Do' }],
    });
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved')));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2100);
    });
    const region = document.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(region.textContent).toBe('An item was moved');
  });

  it('removes the board from the cache and refreshes the board list when access is lost', async () => {
    const checkAccess = jest.fn(() => Promise.resolve('lost' as const));
    mount('ANS', fakeDeps({ checkAccess }));
    await screen.findByText(/signed-in/);
    await settle();
    client.setQueryData(['boards', 'me', 'mine'], { items: [] });
    client.setQueryData(['board', 'ANS', 'items', 'backlog'], { items: [] });
    act(() => FakeEventSource.instances[0]?.fail());
    await screen.findByText(/\blost\b/);
    expect(client.getQueryData(['board', 'ANS', 'items', 'backlog'])).toBeUndefined();
    expect(client.getQueryState(['boards', 'me', 'mine'])?.isInvalidated).toBe(true);
  });

  it('refreshes the board list when a board is renamed, archived or restored', async () => {
    mount('ANS', fakeDeps());
    await screen.findByText(/signed-in/);
    await settle();
    client.setQueryData(['boards', 'me', 'mine'], { items: [] });
    act(() =>
      FakeEventSource.instances[0]?.emit('board', frame('board.updated', { entityType: 'board' })),
    );
    await waitFor(() =>
      expect(client.getQueryState(['boards', 'me', 'mine'])?.isInvalidated).toBe(true),
    );
  });

  it('applies a frame relayed from another tab only once', async () => {
    const locks = new FakeLocks();
    const bus = new FakeChannelBus();
    const deps = fakeDeps({ locks, createChannel: (n) => bus.create(n) });
    const clientB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mount('ANS', deps);
    await settle();
    client = clientB;
    mount('ANS', deps);
    await settle();
    const spyB = jest.spyOn(clientB, 'invalidateQueries');
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved', { id: 7 })));
    await waitFor(() => expect(spyB).toHaveBeenCalled());
    await settle();
    const once = spyB.mock.calls.length;
    act(() => FakeEventSource.instances[0]?.emit('board', frame('item.moved', { id: 7 })));
    await new Promise((r) => setTimeout(r, 40));
    expect(spyB.mock.calls.length).toBe(once);
  });
});
