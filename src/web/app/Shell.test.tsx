import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useNavigate } from 'react-router';
import type { ReactNode } from 'react';
import { FakeEventSource } from '../features/live/streamFakes.js';
import { createQueryClient } from '../api/query.js';
import { fakeResponse } from '../api/fakeResponse.js';
import { Announcer } from '../components/Announcer.js';
import { AuthProvider, useAuth } from './auth.js';
import { OPEN_PALETTE_EVENT, Shell } from './Shell.js';

const BOARDS = {
  items: [
    {
      id: 'b1',
      key: 'ANS',
      name: 'Anson',
      archived: false,
      role: 'owner',
      membershipRole: 'owner',
    },
    {
      id: 'b2',
      key: 'DEV',
      name: 'Dev',
      archived: false,
      role: 'member',
      membershipRole: 'member',
    },
    { id: 'b3', key: 'OLD', name: 'Old', archived: true, role: 'member', membershipRole: 'member' },
  ],
  nextCursor: null,
};

function view(key: string, name: string): unknown {
  return {
    board: { id: `id-${key}`, key, name, version: 1 },
    columns: [],
    role: 'owner',
    membershipRole: 'owner',
    sprint: null,
    anson: null,
  };
}

const notFound = (): Response =>
  fakeResponse({ error: { code: 'not_found', message: 'Not found.', requestId: 'r' } }, 404);

type Handler = (url: string) => Response | Promise<Response> | undefined;

function mockApi(role: string, extra: Handler = () => undefined): jest.Mock {
  const mock = jest.fn((url: string) => {
    const custom = extra(url);
    if (custom) return Promise.resolve(custom);
    if (url === '/api/auth/session') {
      return Promise.resolve(fakeResponse({ csrfToken: 't', user: { id: 'me', role } }));
    }
    if (url.startsWith('/api/boards?') || url === '/api/boards') {
      return Promise.resolve(fakeResponse(BOARDS));
    }
    // The right panel of Home reads these; an empty answer keeps its error states out of the way.
    if (/^\/api\/boards\/[A-Z]+\/(proposals|activity|notices)(\?|$)/.test(url)) {
      return Promise.resolve(fakeResponse({ items: [], nextCursor: null }));
    }
    const m = /^\/api\/boards\/([A-Z]+)$/.exec(url);
    if (m?.[1] === 'ANS') return Promise.resolve(fakeResponse(view('ANS', 'Anson')));
    if (m?.[1] === 'DEV') return Promise.resolve(fakeResponse(view('DEV', 'Dev')));
    return Promise.resolve(notFound());
  });
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

function renderAt(path: string, extra?: ReactNode): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <AuthProvider>
            <Shell />
            {extra}
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

function storeBoard(key: string, userId = 'me'): void {
  window.localStorage.setItem('anson.lastBoard', JSON.stringify({ userId, key }));
}

function storedKey(): string | undefined {
  const raw = window.localStorage.getItem('anson.lastBoard');
  return raw === null ? undefined : (JSON.parse(raw) as { key: string }).key;
}

beforeEach(() => {
  window.localStorage.clear();
  FakeEventSource.instances = [];
});

function Controls(): ReactNode {
  const { refresh } = useAuth();
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => void refresh()}>
        Reload session
      </button>
      <button type="button" onClick={() => void navigate('/b/ANS')}>
        Open Anson board
      </button>
      <button type="button" onClick={() => void navigate('/')}>
        Go to start
      </button>
    </>
  );
}

function useFakeStream(): () => void {
  const original = globalThis.EventSource;
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  return () => {
    globalThis.EventSource = original;
  };
}

describe('Shell', () => {
  it('has header, main navigation, main and aside landmarks with a board switcher', async () => {
    mockApi('member');
    renderAt('/b/ANS/board');
    expect(await screen.findByRole('heading', { name: 'Board' })).toBeInTheDocument();
    expect(screen.getByRole('banner')).toBeInTheDocument();
    expect(screen.getByRole('main')).toBeInTheDocument();
    expect(screen.getByRole('complementary')).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Home', 'Board', 'Backlog', 'Retro', 'Settings']);
    const select = await screen.findByRole('combobox', { name: 'Board' });
    // Archived boards are hidden unless current.
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Anson (ANS)', 'Dev (DEV)']);
  });

  it('has a top bar with the sprint status line placeholder and the ⌘K box button', async () => {
    mockApi('member');
    renderAt('/b/ANS/board');
    const box = await screen.findByRole('button', { name: /Search or ask Anson/ });
    const banner = screen.getByRole('banner');
    expect(within(banner).getByRole('status')).toHaveTextContent(/Sprint status/);
    expect(box).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
    const opened = jest.fn();
    window.addEventListener(OPEN_PALETTE_EVENT, opened);
    await userEvent.click(box);
    window.removeEventListener(OPEN_PALETTE_EVENT, opened);
    expect(opened).toHaveBeenCalledTimes(1);
  });

  it('asks an Admin for every board', async () => {
    const mock = mockApi('admin');
    renderAt('/b/ANS');
    await screen.findByRole('combobox', { name: 'Board' });
    expect(mock).toHaveBeenCalledWith('/api/boards?all=1', expect.anything());
  });

  it('opens the board chosen in the switcher and remembers it for /', async () => {
    mockApi('member');
    renderAt('/b/ANS');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Board' }), 'DEV');
    expect(await screen.findByText('Dev')).toBeInTheDocument();
    expect(storedKey()).toBe('DEV');
  });

  it('redirects / to the last board, else the first board', async () => {
    mockApi('member');
    storeBoard('DEV');
    renderAt('/');
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
    expect(await screen.findByText('Dev')).toBeInTheDocument();
  });

  it('redirects / to the first board when nothing is remembered', async () => {
    mockApi('member');
    renderAt('/');
    expect(await screen.findByText('Anson')).toBeInTheDocument();
  });

  it('shows the same Not found page for an unknown board and a non-member board', async () => {
    // The API answers both with the same 404, so both must render the same page.
    mockApi('member');
    renderAt('/b/NOPE');
    const first = (await screen.findByRole('heading', { name: 'Not found' })).closest('main');
    const firstHtml = first?.innerHTML;
    document.body.innerHTML = '';
    mockApi('member');
    renderAt('/b/SECRET');
    const second = (await screen.findByRole('heading', { name: 'Not found' })).closest('main');
    expect(second?.innerHTML).toBe(firstHtml);
  });

  it('shows a retry when the board cannot be loaded', async () => {
    let fail = true;
    mockApi('member', (url) =>
      url === '/api/boards/ANS' && fail
        ? fakeResponse({ error: { code: 'internal', message: 'x' } }, 500)
        : undefined,
    );
    renderAt('/b/ANS');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    fail = false;
    await userEvent.click(retry);
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
  });

  it('ignores a slow response for a board the user has already left', async () => {
    let releaseAns: (r: Response) => void = () => undefined;
    const slowAns = new Promise<Response>((resolve) => (releaseAns = resolve));
    mockApi('member', (url) => (url === '/api/boards/ANS' ? slowAns : undefined));
    renderAt('/b/ANS');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Board' }), 'DEV');
    expect(await screen.findByText('Dev')).toBeInTheDocument();
    releaseAns(fakeResponse(view('ANS', 'Anson')));
    await waitFor(() => expect(screen.queryByText('Anson', { selector: 'p' })).toBeNull());
    expect(screen.getByText('Dev', { selector: 'p' })).toBeInTheDocument();
  });

  it('offers to create the first board when the user has none', async () => {
    mockApi('member', (url) =>
      url === '/api/boards' ? fakeResponse({ items: [], nextCursor: null }) : undefined,
    );
    renderAt('/');
    expect(
      await screen.findByRole('heading', { name: 'Create your first board' }),
    ).toBeInTheDocument();
  });

  it('shows an error with retry when the board list fails', async () => {
    mockApi('member', (url) =>
      url === '/api/boards'
        ? fakeResponse({ error: { code: 'internal', message: 'x' } }, 500)
        : undefined,
    );
    renderAt('/');
    expect(await screen.findByRole('heading', { name: 'Cannot load boards' })).toBeInTheDocument();
  });
  it('lists all five links on pages without a board once a last board is known', async () => {
    mockApi('member');
    storeBoard('DEV');
    renderAt('/settings/account');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.getAttribute('href')),
    ).toEqual(['/', '/b/DEV/board', '/b/DEV/backlog', '/b/DEV/retro', '/settings/account']);
  });

  it('shows only Home and Settings when no board is known', async () => {
    mockApi('member');
    renderAt('/settings/account');
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    expect(
      within(nav)
        .getAllByRole('link')
        .map((a) => a.textContent),
    ).toEqual(['Home', 'Settings']);
  });

  it('falls back to the first board when the remembered board is gone', async () => {
    mockApi('member');
    storeBoard('GONE');
    renderAt('/');
    expect(await screen.findByText('Anson', { selector: 'p' })).toBeInTheDocument();
  });

  it('keeps the current page when switching boards, and goes home from an item', async () => {
    mockApi('member');
    renderAt('/b/ANS/backlog');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Board' }), 'DEV');
    expect(await screen.findByRole('heading', { name: 'Backlog' })).toBeInTheDocument();
    expect(await screen.findByText('Dev', { selector: 'p' })).toBeInTheDocument();
  });

  it('goes to the board home when switching boards from an item route', async () => {
    mockApi('member');
    renderAt('/b/ANS/items/ANS-1');
    await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Board' }), 'DEV');
    expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
  });

  it('opens no stream for a board the user left before it loaded', async () => {
    const restore = useFakeStream();
    try {
      let releaseAns: (r: Response) => void = () => undefined;
      const slowAns = new Promise<Response>((resolve) => (releaseAns = resolve));
      mockApi('member', (url) => (url === '/api/boards/ANS' ? slowAns : undefined));
      renderAt('/b/ANS');
      await userEvent.selectOptions(await screen.findByRole('combobox', { name: 'Board' }), 'DEV');
      expect(await screen.findByText('Dev', { selector: 'p' })).toBeInTheDocument();
      releaseAns(fakeResponse(view('ANS', 'Anson')));
      await new Promise((r) => setTimeout(r, 20));
      expect(FakeEventSource.instances.map((i) => i.url)).toEqual(['/api/boards/DEV/stream']);
    } finally {
      restore();
    }
  });

  it('keeps the board and its stream when a background refresh fails', async () => {
    const restore = useFakeStream();
    try {
      let fail = false;
      const mock = mockApi('member', (url) =>
        url === '/api/boards/ANS' && fail
          ? fakeResponse({ error: { code: 'internal', message: 'x' } }, 500)
          : undefined,
      );
      renderAt('/b/ANS');
      expect(await screen.findByRole('heading', { name: 'Home' })).toBeInTheDocument();
      const source = FakeEventSource.instances[0] as FakeEventSource;
      const calls = mock.mock.calls.length;
      fail = true;
      act(() =>
        source.emit('board', {
          id: 1,
          type: 'board.updated',
          entityType: 'board',
          entityId: 'b',
          itemId: null,
          entityVersion: 2,
          actorType: 'user',
          actorId: 'other',
        }),
      );
      await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(calls));
      await new Promise((r) => setTimeout(r, 30));
      expect(screen.getByRole('heading', { name: 'Home' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
      expect(source.closed).toBe(false);
    } finally {
      restore();
    }
  });

  it('never shows the previous user their boards after sign-out and another sign-in', async () => {
    let session: { id: string } | null = { id: 'A' };
    mockApi('member', (url) => {
      if (url === '/api/auth/session') {
        return session
          ? fakeResponse({ csrfToken: 't', user: { id: session.id, role: 'member' } })
          : fakeResponse({ error: { code: 'unauthenticated', message: 'No' } }, 401);
      }
      const asA = session?.id === 'A';
      if (url === '/api/boards') {
        return fakeResponse({
          items: asA ? [BOARDS.items[0]] : [BOARDS.items[1]],
          nextCursor: null,
        });
      }
      if (url === '/api/boards/ANS' && !asA) return notFound();
      return undefined;
    });
    renderAt('/b/ANS', <Controls />);
    expect(await screen.findByText('Anson', { selector: 'p' })).toBeInTheDocument();

    session = null;
    await userEvent.click(screen.getByRole('button', { name: 'Reload session' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    // An expired session does not forget the board; a different user signing in does.
    expect(storedKey()).toBe('ANS');

    let leaked = false;
    const watcher = new MutationObserver(() => {
      const text = document.body.textContent ?? '';
      if (
        text.includes('(ANS)') ||
        document.querySelector('main .home-board')?.textContent?.includes('Anson')
      ) {
        leaked = true;
      }
    });
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    session = { id: 'B' };
    await userEvent.click(screen.getByRole('button', { name: 'Reload session' }));
    // Wait for the sign-in redirect (login, then Home, then B's own board) to finish first: a click
    // on Open Anson board before it ends is overridden by that redirect.
    expect(await screen.findByText('Dev', { selector: 'p' })).toBeInTheDocument();
    // A's board is still addressable by URL; B must get Not found without a flash of A's data.
    await userEvent.click(await screen.findByRole('button', { name: 'Open Anson board' }));
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Go to start' }));
    expect(await screen.findByText('Dev', { selector: 'p' })).toBeInTheDocument();
    watcher.disconnect();
    expect(leaked).toBe(false);
    expect(storedKey()).not.toBe('ANS');
  });

  it('keeps the remembered board when the session has expired on load', async () => {
    storeBoard('DEV');
    mockApi('member', (url) =>
      url === '/api/auth/session'
        ? fakeResponse({ error: { code: 'unauthenticated', message: 'No' } }, 401)
        : undefined,
    );
    renderAt('/b/DEV');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(storedKey()).toBe('DEV');
  });

  it("never renders the previous user's board on a direct swap with no signed-out state", async () => {
    let userId = 'A';
    // Home keeps loading its own data, so only what shows once B's session is served counts.
    let swapped = false;
    mockApi('member', (url) => {
      if (url === '/api/auth/session') {
        if (userId === 'B') swapped = true;
        return fakeResponse({ csrfToken: 't', user: { id: userId, role: 'member' } });
      }
      if (url === '/api/boards/ANS' && userId === 'B') return notFound();
      return undefined;
    });
    renderAt('/b/ANS', <Controls />);
    expect(await screen.findByText('Anson', { selector: 'p' })).toBeInTheDocument();

    const seen: string[] = [];
    const watcher = new MutationObserver(() => {
      if (swapped && document.querySelector('main .home-board')?.textContent?.includes('Anson'))
        seen.push('leak');
    });
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    userId = 'B';
    await userEvent.click(screen.getByRole('button', { name: 'Reload session' }));
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    watcher.disconnect();
    expect(seen).toEqual([]);
    expect(screen.queryByText('Anson', { selector: 'p' })).not.toBeInTheDocument();
  });

  it("never lets a request of the previous user finish into the next user's cache", async () => {
    let userId = 'A';
    let release: (r: Response) => void = () => undefined;
    const slowItems = new Promise<Response>((resolve) => (release = resolve));
    mockApi('member', (url) => {
      if (url === '/api/auth/session') {
        return fakeResponse({ csrfToken: 't', user: { id: userId, role: 'member' } });
      }
      if (url === '/api/boards/ANS') {
        return userId === 'A'
          ? fakeResponse({
              ...(view('ANS', 'Anson') as object),
              sprint: { id: 's1', name: 'Sprint', goal: null, state: 'active' },
            })
          : notFound();
      }
      if (url.startsWith('/api/boards/ANS/items?') && userId === 'A') return slowItems;
      return undefined;
    });
    renderAt('/b/ANS/board', <Controls />);
    expect(await screen.findByText('Loading cards')).toBeInTheDocument();
    userId = 'B';
    await userEvent.click(screen.getByRole('button', { name: 'Reload session' }));
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
    release(
      fakeResponse({
        items: [{ id: 'i1', key: 'ANS-1', title: 'Secret of A', columnId: 'c1', labels: [] }],
        nextCursor: null,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/Secret of A/)).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Not found' })).toBeInTheDocument();
  });

  it("does not link the next user to the previous user's last board on a direct swap", async () => {
    let userId = 'A';
    mockApi('member', (url) =>
      url === '/api/auth/session'
        ? fakeResponse({ csrfToken: 't', user: { id: userId, role: 'member' } })
        : undefined,
    );
    renderAt('/settings/account', <Controls />);
    storeBoard('ANS', 'A');
    await userEvent.click(screen.getByRole('button', { name: 'Reload session' }));
    userId = 'B';
    await userEvent.click(screen.getByRole('button', { name: 'Reload session' }));
    const nav = await screen.findByRole('navigation', { name: 'Main' });
    await waitFor(() =>
      expect(
        within(nav)
          .getAllByRole('link')
          .map((a) => a.textContent),
      ).toEqual(['Home', 'Settings']),
    );
  });
});
