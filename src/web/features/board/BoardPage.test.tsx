import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { ReactNode } from 'react';
import { createQueryClient } from '../../api/query.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardProvider } from '../../app/boardContext.js';
import { Announcer } from '../../components/Announcer.js';
import { BoardPage } from '../../pages/BoardPage.js';
import { FakeEventSource } from '../live/streamFakes.js';
import { queryKeys } from '../live/queryKeys.js';
import { invalidationsFor } from '../live/streamEvents.js';
import { applyMove, dropTargetFor } from './boardItems.js';
import type { BoardItem } from './boardItems.js';

function item(n: number, columnId: string, extra: Partial<BoardItem> = {}): BoardItem {
  return {
    id: `i${n}`,
    key: `ANS-${n}`,
    type: 'story',
    title: `Item ${n}`,
    points: 3,
    priority: 'medium',
    labels: [],
    rank: `a${n}`,
    columnId,
    columnName: { c1: 'To Do', c2: 'In Progress', c3: 'Done' }[columnId] ?? columnId,
    assignee: null,
    blocked: false,
    blockedReason: null,
    version: 1,
    ...extra,
  };
}

const COLUMNS = [
  { id: 'c1', name: 'To Do', statusGroup: 'todo', wipLimit: null, version: 1 },
  { id: 'c2', name: 'In Progress', statusGroup: 'in_progress', wipLimit: 2, version: 1 },
  { id: 'c3', name: 'Done', statusGroup: 'done', wipLimit: null, version: 1 },
];

const SPRINT = { id: 's1', name: 'Sprint 4', goal: 'Ship the login', state: 'active' };

interface Setup {
  items?: BoardItem[];
  sprint?: unknown;
  role?: string;
  command?: (body: unknown) => Response | Promise<Response>;
  listAfterMove?: BoardItem[];
  /** Cards outside the sprint (backlog) that also sit in columns. */
  backlog?: BoardItem[];
  /** Fake the 200-card page limit of the sprint list. */
  nextCursor?: string;
  /** Lists keep the old state until the returned commit() runs (the server applies late). */
  holdList?: boolean;
  /** After commit() list reads never answer, so only the move response can fix the cache. */
  hangAfterCommit?: boolean;
  /** After this many WIP reads, the next ones fail ("fail") or never answer ("hang"). */
  wipAfter?: { reads: number; mode: 'fail' | 'hang' };
  /** Make the WIP read fail. */
  wipFails?: boolean;
  /** Pages of the WIP read: each call returns the next. */
  wipPages?: { items: BoardItem[]; nextCursor: string | null }[];
}

function install(setup: Setup = {}): {
  posts: unknown[];
  lists: () => number;
  wips: () => number;
  commit: () => void;
} {
  const posts: unknown[] = [];
  let listCalls = 0;
  let wipCalls = 0;
  let moved = false;
  let committed = false;
  const base = setup.items ?? [item(1, 'c1'), item(2, 'c2'), item(3, 'c2'), item(4, 'c3')];
  globalThis.fetch = jest.fn((url: string, init?: RequestInit) => {
    if (url === '/api/auth/session') {
      return Promise.resolve(
        fakeResponse({ csrfToken: 'tok', user: { id: 'me', role: 'member' } }),
      );
    }
    if (url === '/api/boards/ANS') {
      return Promise.resolve(
        fakeResponse({
          board: { id: 'b1', key: 'ANS', name: 'Anson', version: 1 },
          columns: COLUMNS,
          role: setup.role ?? 'member',
          membershipRole: setup.role ?? 'member',
          sprint: setup.sprint === undefined ? SPRINT : setup.sprint,
          anson: null,
        }),
      );
    }
    if (url.startsWith('/api/boards/ANS/items?')) {
      const params = new URL(url, 'http://x').searchParams;
      const applied = setup.holdList ? committed : moved;
      const items = applied && setup.listAfterMove ? setup.listAfterMove : base;
      const ids = params.get('column')?.split(',');
      if (ids) {
        wipCalls += 1;
        if (setup.wipAfter && wipCalls > setup.wipAfter.reads) {
          if (setup.wipAfter.mode === 'hang') return new Promise<Response>(() => undefined);
          return Promise.resolve(
            fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500),
          );
        }
        if (setup.wipFails)
          return Promise.resolve(
            fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500),
          );
        if (setup.wipPages) {
          const page = setup.wipPages[Math.min(wipCalls, setup.wipPages.length) - 1];
          return Promise.resolve(fakeResponse(page));
        }
        const all = [...items, ...(setup.backlog ?? [])];
        return Promise.resolve(
          fakeResponse({ items: all.filter((i) => ids.includes(i.columnId)), nextCursor: null }),
        );
      }
      listCalls += 1;
      if (setup.hangAfterCommit && committed) return new Promise<Response>(() => undefined);
      return Promise.resolve(fakeResponse({ items, nextCursor: setup.nextCursor ?? null }));
    }
    if (url === '/api/boards/ANS/commands/item.move' && init?.method === 'POST') {
      const body = JSON.parse(init.body as string) as unknown;
      posts.push({ body, csrf: (init.headers as Record<string, string>)['X-CSRF-Token'] });
      moved = true;
      return Promise.resolve(
        setup.command?.(body) ??
          fakeResponse({
            status: 'applied',
            value: { itemId: 'i1', version: 2, columnId: 'c2', rank: 'a1', wipWarning: null },
          }),
      );
    }
    return Promise.resolve(fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404));
  }) as unknown as typeof fetch;
  return {
    posts,
    lists: () => listCalls,
    wips: () => wipCalls,
    commit: () => {
      committed = true;
    },
  };
}

function Where(): ReactNode {
  const location = useLocation();
  return <output aria-label="location">{location.pathname + location.search}</output>;
}

function renderBoard(path = '/b/ANS/board'): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route
                path="/b/:key/*"
                element={
                  <BoardProvider boardKey="ANS">
                    <BoardPage />
                    <Where />
                  </BoardProvider>
                }
              />
            </Routes>
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const original = globalThis.EventSource;
beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});
afterEach(() => {
  globalThis.EventSource = original;
});

async function moveCard(key: string, columnName: string): Promise<void> {
  await userEvent.selectOptions(
    await screen.findByRole('combobox', { name: `Move ${key} to` }),
    columnName,
  );
  await userEvent.click(screen.getByRole('button', { name: `Move ${key}` }));
}

function column(name: string): HTMLElement {
  return screen.getByRole('region', { name });
}

describe('board page', () => {
  it('shows the sprint, one section per column with count and WIP, and cards in lists', async () => {
    install();
    renderBoard();
    expect(await screen.findByRole('heading', { name: 'To Do' })).toBeInTheDocument();
    expect(screen.getByText('Sprint 4').closest('p')).toHaveTextContent(
      'Sprint 4 (Active). Goal: Ship the login',
    );
    expect(within(column('To Do')).getByText('1 cards')).toBeInTheDocument();
    const progress = column('In Progress');
    expect(within(progress).getByText(/WIP 2 of 2/)).toBeInTheDocument();
    expect(within(progress).queryByText('over limit')).not.toBeInTheDocument();
    expect(within(progress).getAllByRole('listitem')).toHaveLength(2);
    expect(within(progress).getByRole('link', { name: /ANS-2 Item 2/ })).toHaveAttribute(
      'href',
      '/b/ANS/items/ANS-2',
    );
  });

  it('shows type, points, assignee, labels, blocked reason and the Anson marker on a card', async () => {
    install({
      items: [
        item(1, 'c1', {
          points: null,
          labels: ['a', 'b', 'c'],
          blocked: true,
          blockedReason: 'Waiting for design',
          assignee: { id: 'x', username: 'anson', displayName: 'Anson', kind: 'anson' },
        }),
      ],
    });
    renderBoard();
    const card = (await screen.findByRole('link', { name: /ANS-1/ })).closest('li') as HTMLElement;
    expect(within(card).getByText('No points')).toBeInTheDocument();
    expect(within(card).getByText('Blocked: Waiting for design')).toBeInTheDocument();
    expect(within(card).getAllByText('Anson')).toHaveLength(2);
    expect(within(card).getByText('b')).toBeInTheDocument();
    expect(within(card).queryByText('c')).not.toBeInTheDocument();
  });

  it('shows the Anson marker on a card, with Undo for a member and none for a viewer', async () => {
    const mark = {
      eventId: 9,
      kind: 'created' as const,
      reason: 'Captured from the chat',
      trigger: { type: 'request', ref: 'm1' },
      occurredAt: '2027-01-02T09:00:00.000Z',
      undone: false,
      superseded: false,
      undoable: true,
    };
    install({ items: [item(1, 'c1', { ansonMark: mark }), item(2, 'c1')] });
    const view = renderBoard();
    const card = (await screen.findByRole('link', { name: /ANS-1/ })).closest('li') as HTMLElement;
    const marker = within(card).getByRole('button', { name: 'Created by Anson' });
    expect(marker).toHaveClass('anson-marker');
    const other = screen.getByRole('link', { name: /ANS-2/ }).closest('li') as HTMLElement;
    expect(within(other).queryByRole('button', { name: /by Anson/ })).not.toBeInTheDocument();
    await userEvent.click(marker);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByText(/Captured from the chat/)).toBeInTheDocument();
    // Opening it neither opens the drawer nor moves the card.
    expect(screen.queryByRole('dialog', { name: /ANS-1/ })).not.toBeInTheDocument();
    view.unmount();
  });

  it('shows no Undo in the marker popover to a viewer', async () => {
    const mark = {
      eventId: 9,
      kind: 'created' as const,
      reason: 'Captured from the chat',
      trigger: { type: 'request', ref: 'm1' },
      occurredAt: '2027-01-02T09:00:00.000Z',
      undone: false,
      superseded: false,
      undoable: true,
    };
    install({ role: 'viewer', items: [item(1, 'c1', { ansonMark: mark })] });
    renderBoard();
    await userEvent.click(await screen.findByRole('button', { name: 'Created by Anson' }));
    expect(screen.getByText(/Captured from the chat/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('moves a card with the Move to menu by keyboard and sends the version', async () => {
    const { posts } = install({
      listAfterMove: [item(1, 'c2', { version: 2 }), item(2, 'c2'), item(3, 'c2'), item(4, 'c3')],
    });
    renderBoard();
    const select = await screen.findByRole('combobox', { name: 'Move ANS-1 to' });
    // Reach the menu with Tab alone, then choose with the keyboard.
    for (let i = 0; i < 40 && document.activeElement !== select; i += 1) await userEvent.tab();
    expect(select).toHaveFocus();
    await userEvent.selectOptions(select, 'In Progress');
    await userEvent.click(screen.getByRole('button', { name: 'Move ANS-1' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      body: { input: { itemId: 'i1', expectedVersion: 1, columnId: 'c2' } },
      csrf: 'tok',
    });
    expect(await screen.findByText('ANS-1 moved to In Progress.')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        within(column('In Progress')).getByRole('link', { name: /ANS-1/ }),
      ).toBeInTheDocument(),
    );
  });

  it('shows the card in the new column before the server answers', async () => {
    let release: (r: Response) => void = () => undefined;
    install({ command: () => new Promise<Response>((resolve) => (release = resolve)) });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    expect(within(column('Done')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
    release(
      fakeResponse({
        status: 'applied',
        value: { itemId: 'i1', version: 2, columnId: 'c3', rank: 'a1', wipWarning: null },
      }),
    );
    expect(await screen.findByText('ANS-1 moved to Done.')).toBeInTheDocument();
  });

  it('disables the Move button of a card while its move is running', async () => {
    let release: (r: Response) => void = () => undefined;
    const { posts } = install({
      command: () => new Promise<Response>((resolve) => (release = resolve)),
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    await userEvent.selectOptions(
      screen.getByRole('combobox', { name: 'Move ANS-1 to' }),
      'In Progress',
    );
    expect(screen.getByRole('button', { name: 'Move ANS-1' })).toBeDisabled();
    expect(posts).toHaveLength(1);
    release(
      fakeResponse({
        status: 'applied',
        value: { itemId: 'i1', version: 2, columnId: 'c3', rank: 'a1', wipWarning: null },
      }),
    );
    await screen.findByText('ANS-1 moved to Done.');
  });

  it('warns when a move goes over the WIP limit and keeps the move', async () => {
    install({
      command: () =>
        fakeResponse({
          status: 'applied',
          value: {
            itemId: 'i1',
            version: 2,
            columnId: 'c2',
            rank: 'a1',
            wipWarning: { columnId: 'c2', limit: 2, count: 3 },
          },
        }),
      listAfterMove: [item(1, 'c2', { version: 2 }), item(2, 'c2'), item(3, 'c2'), item(4, 'c3')],
    });
    renderBoard();
    await moveCard('ANS-1', 'In Progress');
    expect(
      await screen.findByText(/In Progress is over limit: 3 cards, limit 2/),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(within(column('In Progress')).getByText('over limit')).toBeInTheDocument(),
    );
    expect(within(column('In Progress')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
  });

  it('marks a column over its limit as text', async () => {
    install({ items: [item(1, 'c2'), item(2, 'c2'), item(3, 'c2')] });
    renderBoard();
    await screen.findByRole('heading', { name: 'In Progress' });
    expect(within(column('In Progress')).getByText(/WIP 3 of 2/)).toBeInTheDocument();
    expect(within(column('In Progress')).getByText('over limit')).toBeInTheDocument();
  });

  it('rolls back and says both values on a version conflict, then refetches', async () => {
    const { lists } = install({
      command: () =>
        fakeResponse(
          {
            error: {
              code: 'version_conflict',
              message: 'This was changed by someone else.',
              current: { id: 'i1', columnId: 'c2', version: 5 },
            },
          },
          409,
        ),
    });
    renderBoard();
    const before = await screen.findByRole('combobox', { name: 'Move ANS-1 to' });
    expect(before).toBeInTheDocument();
    const calls = lists();
    await userEvent.selectOptions(before, 'Done');
    await userEvent.click(screen.getByRole('button', { name: 'Move ANS-1' }));
    const alert = await screen.findByText(/was changed by someone else/);
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert).toHaveTextContent('ANS-1 was changed by someone else');
    expect(alert).toHaveTextContent('Their version: In Progress');
    expect(alert).toHaveTextContent('Your move: Done');
    await waitFor(() => expect(lists()).toBeGreaterThan(calls));
    expect(within(column('To Do')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
  });

  it('rolls back and shows the reason on another error', async () => {
    install({
      command: () =>
        fakeResponse({ error: { code: 'forbidden', message: 'You cannot move cards here.' } }, 403),
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    expect(await screen.findByText(/could not be moved to Done/)).toHaveTextContent(
      'ANS-1 could not be moved to Done. You cannot move cards here.',
    );
    expect(within(column('To Do')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Move ANS-1 to' })).toHaveValue('c1');
  });

  it('does not overwrite a newer refetch with the rollback', async () => {
    let fail: (r: Response) => void = () => undefined;
    const { lists } = install({
      command: () => new Promise<Response>((resolve) => (fail = resolve)),
      // What the server holds once another client has moved the card to Done.
      listAfterMove: [item(1, 'c3', { version: 7 }), item(2, 'c2'), item(3, 'c2'), item(4, 'c3')],
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    const calls = lists();
    act(() =>
      FakeEventSource.instances[0]?.emit('board', {
        id: 1,
        type: 'item.moved',
        entityType: 'item',
        entityId: 'i1',
        itemId: 'i1',
        entityVersion: 7,
        actorType: 'user',
        actorId: 'other',
      }),
    );
    await waitFor(() => expect(lists()).toBeGreaterThan(calls));
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Move ANS-1 to' })).toHaveValue('c3'),
    );
    fail(fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500));
    expect(await screen.findByText(/could not be moved to Done/)).toBeInTheDocument();
    // The older rollback must not put the card back in To Do over the newer server state.
    expect(within(column('Done')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
    expect(within(column('To Do')).queryByRole('link', { name: /ANS-1/ })).not.toBeInTheDocument();
  });

  it('keeps focus on the menu of the moved card after a cross-column move', async () => {
    install({
      listAfterMove: [item(1, 'c2', { version: 2 }), item(2, 'c2'), item(3, 'c2'), item(4, 'c3')],
    });
    renderBoard();
    await moveCard('ANS-1', 'In Progress');
    await screen.findByText('ANS-1 moved to In Progress.');
    const select = screen.getByRole('combobox', { name: 'Move ANS-1 to' });
    expect(within(column('In Progress')).getByRole('combobox', { name: 'Move ANS-1 to' })).toBe(
      select,
    );
    await waitFor(() => expect(select).toHaveFocus());
  });

  it('keeps focus after a failed move too', async () => {
    install({
      command: () => fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500),
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    await screen.findByText(/could not be moved to Done/);
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Move ANS-1 to' })).toHaveFocus(),
    );
  });

  it('does not move the card on arrow keys alone', async () => {
    const { posts } = install();
    renderBoard();
    const select = await screen.findByRole('combobox', { name: 'Move ANS-1 to' });
    select.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
    // Picking an option only chooses; nothing is sent until the Move button is used.
    await userEvent.selectOptions(select, 'Done');
    expect(posts).toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Move ANS-1' })).toBeEnabled();
    expect(within(column('To Do')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
  });

  it('keeps the move on screen when a refetch lands while the command is still running', async () => {
    let release: (r: Response) => void = () => undefined;
    const { lists } = install({
      command: () => new Promise<Response>((resolve) => (release = resolve)),
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    const calls = lists();
    // Another person's change makes the page refetch; the server still has the old column.
    act(() =>
      FakeEventSource.instances[0]?.emit('board', {
        id: 1,
        type: 'item.updated',
        entityType: 'item',
        entityId: 'i2',
        itemId: 'i2',
        entityVersion: 2,
        actorType: 'user',
        actorId: 'other',
      }),
    );
    await waitFor(() => expect(lists()).toBeGreaterThan(calls));
    await new Promise((r) => setTimeout(r, 20));
    expect(within(column('Done')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
    expect(within(column('To Do')).queryByRole('link', { name: /ANS-1/ })).not.toBeInTheDocument();
    release(
      fakeResponse({
        status: 'applied',
        value: { itemId: 'i1', version: 2, columnId: 'c3', rank: 'a1', wipWarning: null },
      }),
    );
    await screen.findByText('ANS-1 moved to Done.');
  });

  it('patches the moved card on success even when a stale refetch put it back in its old column', async () => {
    let release: (r: Response) => void = () => undefined;
    const { lists, commit } = install({
      command: () => new Promise<Response>((resolve) => (release = resolve)),
      holdList: true,
      hangAfterCommit: true,
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    const calls = lists();
    act(() =>
      FakeEventSource.instances[0]?.emit('board', {
        id: 1,
        type: 'item.updated',
        entityType: 'item',
        entityId: 'i2',
        itemId: 'i2',
        entityVersion: 2,
        actorType: 'user',
        actorId: 'other',
      }),
    );
    await waitFor(() => expect(lists()).toBeGreaterThan(calls));
    await new Promise((r) => setTimeout(r, 20));
    // The server applies the move only now; the refetch that landed meanwhile showed To Do.
    commit();
    release(
      fakeResponse({
        status: 'applied',
        value: { itemId: 'i1', version: 2, columnId: 'c3', rank: 'a1', wipWarning: null },
      }),
    );
    await screen.findByText('ANS-1 moved to Done.');
    expect(within(column('Done')).getByRole('link', { name: /ANS-1/ })).toBeInTheDocument();
    expect(within(column('To Do')).queryByRole('link', { name: /ANS-1/ })).not.toBeInTheDocument();
  });

  it('drops the pending focus target when the moved card is not on the page', async () => {
    let release: (r: Response) => void = () => undefined;
    const { commit } = install({
      command: () => new Promise<Response>((resolve) => (release = resolve)),
      holdList: true,
      listAfterMove: [item(2, 'c2'), item(3, 'c2'), item(4, 'c3')],
    });
    renderBoard();
    await moveCard('ANS-1', 'Done');
    commit();
    release(
      fakeResponse({
        status: 'applied',
        value: { itemId: 'i1', version: 2, columnId: 'c3', rank: 'a1', wipWarning: null },
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: /ANS-1/ })).not.toBeInTheDocument(),
    );
    const search = screen.getByRole('searchbox', { name: 'Search' });
    search.focus();
    await new Promise((r) => setTimeout(r, 20));
    expect(search).toHaveFocus();
  });

  it('shows n or more when the WIP count passes the pages read', async () => {
    const page = (from: number, next: string | null) => ({
      items: Array.from({ length: 2 }, (_, i) => item(from + i, 'c2')),
      nextCursor: next,
    });
    install({
      items: [item(1, 'c2')],
      wipPages: [page(10, 'p2'), page(20, 'p3'), page(30, 'p4'), page(40, null)],
    });
    renderBoard();
    const progress = await screen.findByRole('region', { name: 'In Progress' });
    expect(await within(progress).findByText(/WIP 6 or more of 2/)).toBeInTheDocument();
  });

  it('says so when the WIP count cannot be read', async () => {
    install({ wipFails: true });
    renderBoard();
    const progress = await screen.findByRole('region', { name: 'In Progress' });
    expect(await within(progress).findByText(/WIP count could not be read/)).toBeInTheDocument();
  });

  it('says the WIP count may be out of date when a refresh fails but old data remains', async () => {
    install({
      items: [item(1, 'c1'), item(2, 'c2')],
      wipAfter: { reads: 1, mode: 'fail' },
    });
    renderBoard();
    const progress = await screen.findByRole('region', { name: 'In Progress' });
    await within(progress).findByText(/WIP 1 of 2/);
    await moveCard('ANS-1', 'In Progress');
    expect(
      await within(column('In Progress')).findByText(/may be out of date/),
    ).toBeInTheDocument();
    expect(within(column('In Progress')).getByText(/WIP 1 of 2/)).toBeInTheDocument();
  });

  it('shows the move notice after a few seconds even if the WIP refresh hangs', async () => {
    install({
      items: [item(1, 'c1'), item(2, 'c2')],
      wipAfter: { reads: 1, mode: 'hang' },
    });
    renderBoard();
    await within(await screen.findByRole('region', { name: 'In Progress' })).findByText(
      /WIP 1 of 2/,
    );
    await moveCard('ANS-1', 'In Progress');
    expect(
      await screen.findByText('ANS-1 moved to In Progress.', {}, { timeout: 5000 }),
    ).toBeInTheDocument();
  }, 10000);

  it('refreshes WIP counts only for column-changing frames', () => {
    expect(invalidationsFor('ANS', 'item.updated')).not.toContainEqual(queryKeys.wip('ANS'));
    expect(invalidationsFor('ANS', 'item.assigned')).not.toContainEqual(queryKeys.wip('ANS'));
    for (const type of ['item.moved', 'item.created', 'item.archived', 'item.unarchived']) {
      expect(invalidationsFor('ANS', type)).toContainEqual(queryKeys.wip('ANS'));
    }
    expect(invalidationsFor('ANS', 'board.columnUpdated')).toContainEqual(queryKeys.wip('ANS'));
    expect(invalidationsFor('ANS', 'resync')).toEqual([queryKeys.boardAll('ANS')]);
  });

  it('counts WIP like the server: backlog cards in a column count too', async () => {
    // The sprint has one card in In Progress (limit 2); two backlog cards sit there as well.
    install({
      items: [item(1, 'c1'), item(2, 'c2')],
      backlog: [item(8, 'c2', { sprintId: null }), item(9, 'c2', { sprintId: null })],
    });
    renderBoard();
    await screen.findByRole('heading', { name: 'In Progress' });
    const progress = column('In Progress');
    expect(within(progress).getByText('1 cards')).toBeInTheDocument();
    expect(await within(progress).findByText(/WIP 3 of 2/)).toBeInTheDocument();
    expect(within(progress).getByText('over limit')).toBeInTheDocument();
  });

  it('shows the same count in the notice and in the column after a move', async () => {
    install({
      items: [item(1, 'c1'), item(2, 'c2')],
      backlog: [item(8, 'c2')],
      command: () =>
        fakeResponse({
          status: 'applied',
          value: {
            itemId: 'i1',
            version: 2,
            columnId: 'c2',
            rank: 'a1',
            wipWarning: { columnId: 'c2', limit: 2, count: 3 },
          },
        }),
      listAfterMove: [item(1, 'c2', { version: 2 }), item(2, 'c2')],
    });
    renderBoard();
    await moveCard('ANS-1', 'In Progress');
    expect(await screen.findByText(/over limit: 3 cards, limit 2/)).toBeInTheDocument();
    expect(await within(column('In Progress')).findByText(/WIP 3 of 2/)).toBeInTheDocument();
  });

  it('renders the status region before any message arrives', async () => {
    install();
    renderBoard();
    await screen.findByRole('heading', { name: 'To Do' });
    const statuses = screen.getAllByRole('status');
    expect(statuses.some((el) => el.textContent === '' && el.className === '')).toBe(true);
  });

  it('names each card list apart from its section', async () => {
    install();
    renderBoard();
    await screen.findByRole('heading', { name: 'To Do' });
    expect(within(column('To Do')).getByRole('list', { name: 'To Do cards' })).toBeInTheDocument();
  });

  it('filters by assignee me and none, and by blocked', async () => {
    const mine = { id: 'me', username: 'm', displayName: 'Me', kind: 'human' };
    install({
      items: [
        item(1, 'c1', { assignee: mine }),
        item(2, 'c1'),
        item(3, 'c1', { blocked: true, blockedReason: 'x' }),
      ],
    });
    renderBoard('/b/ANS/board?assignee=me');
    expect(await screen.findByRole('link', { name: /ANS-1 Item 1/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /ANS-2 Item 2/ })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assignee' }), 'none');
    expect(await screen.findByRole('link', { name: /ANS-2 Item 2/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /ANS-1 Item 1/ })).not.toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Assignee' }), 'Anyone');
    await userEvent.click(screen.getByRole('checkbox', { name: 'Blocked only' }));
    expect(await screen.findByRole('link', { name: /ANS-3 Item 3/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /ANS-2 Item 2/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('location')).toHaveTextContent('blocked=true');
  });

  it('lets the drag handle take keyboard focus', async () => {
    install();
    renderBoard();
    const handle = await screen.findByRole('button', { name: 'Drag ANS-1' });
    handle.focus();
    expect(handle).toHaveFocus();
  });

  it('says when only the first 200 cards are shown', async () => {
    install({ nextCursor: 'more' });
    renderBoard();
    expect(
      await screen.findByText('Showing the first 200 cards of this sprint.'),
    ).toBeInTheDocument();
  });

  it('shows an empty state with a next step when the sprint has no cards', async () => {
    install({ items: [] });
    renderBoard();
    expect(await screen.findByText(/This sprint has no cards/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Backlog page' })).toBeInTheDocument();
  });

  it('shows a next step when there is no sprint', async () => {
    install({ sprint: null });
    renderBoard();
    expect(await screen.findByText(/There is no sprint to show yet/)).toBeInTheDocument();
  });

  it('shows an error with retry when the cards cannot be loaded', async () => {
    install();
    const real = globalThis.fetch;
    let fail = true;
    globalThis.fetch = jest.fn((url: string, init?: RequestInit) =>
      fail && url.startsWith('/api/boards/ANS/items?')
        ? Promise.resolve(fakeResponse({ error: { code: 'internal', message: 'x' } }, 500))
        : real(url, init),
    ) as unknown as typeof fetch;
    renderBoard();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fail = false;
    await userEvent.click(retry);
    expect(await screen.findByRole('heading', { name: 'To Do' })).toBeInTheDocument();
  });

  it('reads and writes filters in the URL query string', async () => {
    install();
    renderBoard('/b/ANS/board?q=item%202&blocked=false');
    expect(await screen.findByRole('searchbox', { name: 'Search' })).toHaveValue('item 2');
    expect(await screen.findByRole('link', { name: /ANS-2 Item 2/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /ANS-1 Item 1/ })).not.toBeInTheDocument();
    expect(within(column('In Progress')).getByText('1 of 2 cards')).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Type' }), 'bug');
    expect(screen.getByLabelText('location')).toHaveTextContent('type=bug');
    await userEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByLabelText('location')).toHaveTextContent(/^\/b\/ANS\/board$/);
  });

  it('shows no Move to menu to a viewer', async () => {
    install({ role: 'viewer' });
    renderBoard();
    await screen.findByRole('heading', { name: 'To Do' });
    expect(screen.queryByRole('combobox', { name: /Move ANS-1 to/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Drag ANS-1' })).not.toBeInTheDocument();
  });

  it('offers a keyboard drag handle for each card', async () => {
    install();
    renderBoard();
    expect(await screen.findByRole('button', { name: 'Drag ANS-1' })).toBeInTheDocument();
  });

  it('shows Not found without a Loading or error screen first when access is lost', async () => {
    install();
    const real = globalThis.fetch;
    let lost = false;
    globalThis.fetch = jest.fn((url: string, init?: RequestInit) =>
      lost && url === '/api/boards/ANS'
        ? Promise.resolve(fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404))
        : real(url, init),
    ) as unknown as typeof fetch;
    renderBoard();
    await screen.findByRole('heading', { name: 'To Do' });
    const seen: string[] = [];
    const watcher = new MutationObserver(() => {
      const text = document.body.textContent ?? '';
      if (text.includes('Loading board') || text.includes('Cannot load this board'))
        seen.push(text);
    });
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    lost = true;
    act(() => FakeEventSource.instances[0]?.fail());
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    watcher.disconnect();
    expect(seen).toEqual([]);
  });
});

describe('move helpers', () => {
  const items = [item(1, 'c1'), item(2, 'c1'), item(3, 'c2')];

  it('applyMove changes the column and, with a position, the place', () => {
    const column = { id: 'c2', name: 'In Progress' };
    expect(applyMove(items, 'i1', column).map((i) => [i.key, i.columnId])).toEqual([
      ['ANS-1', 'c2'],
      ['ANS-2', 'c1'],
      ['ANS-3', 'c2'],
    ]);
    expect(applyMove(items, 'i1', column, { afterItemId: 'i3' }).map((i) => i.key)).toEqual([
      'ANS-2',
      'ANS-3',
      'ANS-1',
    ]);
    expect(applyMove(items, 'i3', column, { beforeItemId: 'i1' }).map((i) => i.key)).toEqual([
      'ANS-3',
      'ANS-1',
      'ANS-2',
    ]);
    expect(applyMove(items, 'nope', column)).toEqual(items);
  });

  it('dropTargetFor picks the column and the neighbour', () => {
    expect(dropTargetFor(items, 'i1', 'i3')).toEqual({
      columnId: 'c2',
      position: { beforeItemId: 'i3' },
    });
    expect(dropTargetFor(items, 'i1', 'i2')).toEqual({
      columnId: 'c1',
      position: { afterItemId: 'i2' },
    });
    expect(dropTargetFor(items, 'i2', 'i1')).toEqual({
      columnId: 'c1',
      position: { beforeItemId: 'i1' },
    });
    expect(dropTargetFor(items, 'i1', 'column:c2')).toEqual({
      columnId: 'c2',
      position: { afterItemId: 'i3' },
    });
    expect(dropTargetFor(items, 'i1', 'column:c3')).toEqual({ columnId: 'c3' });
    expect(dropTargetFor(items, 'i1', 'i1')).toBeUndefined();
  });
});
