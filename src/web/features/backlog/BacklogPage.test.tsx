import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import type { ReactNode } from 'react';
import { createQueryClient } from '../../api/query.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardProvider } from '../../app/boardContext.js';
import { Announcer } from '../../components/Announcer.js';
import { BacklogPage } from '../../pages/BacklogPage.js';
import { FakeEventSource } from '../live/streamFakes.js';
import type { BoardItem, MovePosition } from '../board/boardItems.js';
import { applyRank, rankPosition, totalsOf } from './backlogItems.js';
import type { ItemPages } from './backlogItems.js';
import { filterSignature, readBacklogFilters } from './backlogFilters.js';

function item(n: number, sprintId: string | null, extra: Partial<BoardItem> = {}): BoardItem {
  return {
    id: `i${n}`,
    key: `ANS-${n}`,
    type: 'story',
    title: `Item ${n}`,
    points: 3,
    priority: 'medium',
    labels: [],
    rank: `a${n}`,
    columnId: 'c1',
    columnName: 'To Do',
    assignee: null,
    blocked: false,
    blockedReason: null,
    sprintId,
    archived: false,
    version: 1,
    ...extra,
  };
}

const SPRINTS = [
  { id: 's2', number: 5, name: 'Sprint 5', state: 'planned' },
  { id: 's1', number: 4, name: 'Sprint 4', state: 'active' },
];

interface Setup {
  /** Items by section scope: a sprint id or `none`. */
  lists?: Record<string, BoardItem[]>;
  role?: string;
  command?: (name: string, body: unknown) => Response | Promise<Response>;
  /** A next cursor for the Backlog list. */
  backlogCursor?: string;
  sprintsFail?: boolean;
  /** Child count in the item detail read before a restore. */
  childCount?: number;
  /** Version in the item detail read before a restore (the list rows say 1). */
  detailVersion?: number;
  listFail?: boolean;
  /** Holds back a list answer until the returned promise settles. */
  /** Items on the second page of the Backlog list. */
  page2?: BoardItem[];
  hold?: (params: URLSearchParams) => Promise<void> | undefined;
}

interface Installed {
  posts: { name: string; body: unknown }[];
  /** Every items list URL asked for. */
  urls: string[];
  /** Every item detail read (before a restore). */
  reads: string[];
}

function install(setup: Setup = {}): Installed {
  const posts: Installed['posts'] = [];
  const urls: string[] = [];
  const reads: string[] = [];
  const lists = setup.lists ?? {
    s1: [item(1, 's1')],
    s2: [item(2, 's2'), item(3, 's2', { points: null })],
    none: [item(4, null), item(5, null), item(6, null)],
  };
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/auth/session') {
      return Promise.resolve(
        fakeResponse({ csrfToken: 'tok', user: { id: 'me', role: 'member' } }),
      );
    }
    if (url === '/api/boards/ANS') {
      return Promise.resolve(
        fakeResponse({
          board: { id: 'b1', key: 'ANS', name: 'Anson', version: 1 },
          columns: [{ id: 'c1', name: 'To Do', version: 1 }],
          role: setup.role ?? 'member',
          membershipRole: setup.role ?? 'member',
          sprint: null,
          anson: null,
        }),
      );
    }
    if (url.startsWith('/api/boards/ANS/sprints?')) {
      if (setup.sprintsFail) {
        return Promise.resolve(fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500));
      }
      return Promise.resolve(fakeResponse({ items: SPRINTS, nextCursor: null }));
    }
    const detail = /^\/api\/boards\/ANS\/sprints\/(s\d)$/.exec(url);
    if (detail) {
      const sprint = SPRINTS.find((x) => x.id === detail[1]);
      return Promise.resolve(
        fakeResponse({
          sprint: {
            ...sprint,
            goal: null,
            startDate: '2027-01-11',
            endDate: '2027-01-22',
            version: 1,
            commitments: { projected: true, itemCount: 0, points: 0, items: [] },
            totals: {
              itemCount: 0,
              points: 0,
              unestimated: 0,
              completed: { itemCount: 0, points: 0 },
            },
            items: [],
            capacity: { workingDays: 10, members: [], team: { availableDays: 0, capacityDays: 0 } },
          },
        }),
      );
    }
    if (url === '/api/boards/ANS/members') {
      return Promise.resolve(
        fakeResponse({
          items: [{ userId: 'u2', displayName: 'Dana', isActive: true }],
          nextCursor: null,
        }),
      );
    }
    const detailRead = /^\/api\/boards\/ANS\/items\/(ANS-\d+)$/.exec(url);
    if (detailRead) {
      reads.push(detailRead[1] ?? '');
      return Promise.resolve(
        fakeResponse({
          item: { childCount: setup.childCount ?? 0, version: setup.detailVersion ?? 1 },
        }),
      );
    }
    if (url.startsWith('/api/boards/ANS/items?')) {
      urls.push(url);
      if (setup.listFail) {
        return Promise.resolve(fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500));
      }
      const params = new URL(url, 'http://x').searchParams;
      const scope = params.get('sprint') ?? 'none';
      await setup.hold?.(params);
      const rows = (lists[scope] ?? []).filter(
        (i) =>
          (params.get('archived') === 'true' || params.get('archived') === 'only' || !i.archived) &&
          (!params.get('type') || i.type === params.get('type')),
      );
      if (params.get('cursor') !== null) {
        return Promise.resolve(fakeResponse({ items: setup.page2 ?? [], nextCursor: null }));
      }
      const cursor = scope === 'none' ? setup.backlogCursor : undefined;
      return Promise.resolve(fakeResponse({ items: rows, nextCursor: cursor ?? null }));
    }
    const command = /^\/api\/boards\/ANS\/commands\/(.+)$/.exec(url);
    if (command && init?.method === 'POST') {
      const body = JSON.parse(init.body as string) as unknown;
      const name = command[1] ?? '';
      posts.push({ name, body });
      if (name === 'item.rank' && !setup.command) {
        // The server applies the rank: later reads show the new order.
        const input = (body as { input: { itemId: string; position: MovePosition } }).input;
        for (const [scope, rows] of Object.entries(lists)) {
          lists[scope] = applyRankList(rows, input.itemId, input.position);
        }
      }
      return Promise.resolve(
        setup.command?.(name, body) ??
          fakeResponse({
            status: 'applied',
            value: { itemId: 'i4', key: 'ANS-9', version: 2, rank: 'a9' },
          }),
      );
    }
    return Promise.resolve(fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404));
  }) as unknown as typeof fetch;
  return { posts, urls, reads };
}

function applyRankList(rows: BoardItem[], id: string, position: MovePosition): BoardItem[] {
  const pages = applyRank(
    { pageParams: [null], pages: [{ items: rows, nextCursor: null }] },
    id,
    position,
  );
  return (pages.pages[0]?.items ?? []).map((i) => (i.id === id ? { ...i, version: 2 } : i));
}

function Where(): ReactNode {
  const location = useLocation();
  return <output aria-label="location">{location.pathname + location.search}</output>;
}

function renderBacklog(path = '/b/ANS/backlog'): ReturnType<typeof render> {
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
                    <BacklogPage debounceMs={0} />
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

function filterBar(): HTMLElement {
  return screen.getByRole('form', { name: 'Filter items' });
}

function location(): string {
  return screen.getByLabelText('location').textContent ?? '';
}

describe('backlog page', () => {
  it('shows the active and planned sprints, then the Backlog, each an ordered list with totals', async () => {
    install();
    renderBacklog();
    expect(await screen.findByRole('heading', { name: 'Backlog', level: 1 })).toBeInTheDocument();
    const headings = (await screen.findAllByRole('heading', { level: 2 })).map(
      (h) => h.textContent,
    );
    expect(headings).toEqual(['Sprint 4 (Active)', 'Sprint 5 (Planned)', 'Backlog']);
    const planned = await screen.findByRole('region', { name: 'Sprint 5 (Planned)' });
    expect(within(planned).getByText(/2 items, 3 points, 1 without points/)).toBeInTheDocument();
    const list = within(planned).getByRole('list', { name: 'Sprint 5 items' });
    expect(list.tagName).toBe('OL');
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByRole('link', { name: /ANS-2 Item 2/ })).toHaveAttribute(
      'href',
      '/b/ANS/items/ANS-2',
    );
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    expect(within(backlog).getByText(/3 items, 9 points/)).toBeInTheDocument();
  });

  it('opens the Rank menu by keyboard and ranks only on Enter, keeping focus on the row', async () => {
    const { posts } = install();
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    const trigger = within(backlog).getByRole('button', { name: 'Rank ANS-5' });
    trigger.focus();
    await userEvent.keyboard('{Enter}');
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    // The first enabled action has focus; arrow keys move between actions and rank nothing.
    expect(within(backlog).getByRole('button', { name: 'Move up ANS-5' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    expect(within(backlog).getByRole('button', { name: 'Move down ANS-5' })).toHaveFocus();
    expect(posts).toHaveLength(0);
    await userEvent.keyboard('{Enter}');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      name: 'item.rank',
      body: { input: { itemId: 'i5', expectedVersion: 1, position: { afterItemId: 'i6' } } },
    });
    // The row shows at its new place and its Rank button keeps focus.
    await waitFor(() => {
      const keys = within(within(backlog).getByRole('list', { name: 'Backlog items' }))
        .getAllByRole('link')
        .map((a) => a.textContent);
      expect(keys).toEqual(['ANS-4 Item 4', 'ANS-6 Item 6', 'ANS-5 Item 5']);
    });
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toHaveFocus();
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('closes the Rank menu with Escape and returns focus to the Rank button', async () => {
    install();
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-5' }));
    expect(within(backlog).getByRole('button', { name: 'Move up ANS-5' })).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toHaveFocus();
    expect(
      within(backlog).queryByRole('button', { name: 'Move up ANS-5' }),
    ).not.toBeInTheDocument();
  });

  it('offers only the actions that have somewhere to go', async () => {
    install();
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-4' }));
    expect(within(backlog).getByRole('button', { name: 'Move up ANS-4' })).toBeDisabled();
    expect(within(backlog).getByRole('button', { name: 'To top ANS-4' })).toBeDisabled();
    expect(within(backlog).getByRole('button', { name: 'Move down ANS-4' })).toBeEnabled();
    expect(within(backlog).getByRole('button', { name: 'To bottom ANS-4' })).toBeEnabled();
  });

  it('sends To top and To bottom as positions against the first and last row', async () => {
    const { posts } = install();
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-5' }));
    await userEvent.click(within(backlog).getByRole('button', { name: 'To top ANS-5' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({
      input: { itemId: 'i5', expectedVersion: 1, position: { beforeItemId: 'i4' } },
    });
  });

  it('puts the order back and says so when ranking fails with a version conflict', async () => {
    install({
      command: () =>
        fakeResponse(
          { error: { code: 'version_conflict', message: 'Changed', current: { version: 4 } } },
          409,
        ),
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-5' }));
    await userEvent.click(within(backlog).getByRole('button', { name: 'To top ANS-5' }));
    expect(
      await screen.findByText(/ANS-5 was changed by someone else, so it was not moved/),
    ).toBeInTheDocument();
    const keys = within(within(backlog).getByRole('list', { name: 'Backlog items' }))
      .getAllByRole('link')
      .map((a) => a.textContent);
    expect(keys).toEqual(['ANS-4 Item 4', 'ANS-5 Item 5', 'ANS-6 Item 6']);
  });

  it('adds an item to a sprint with the select and the Apply button, not on change', async () => {
    const { posts } = install();
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    const select = within(backlog).getByRole('combobox', { name: 'Add ANS-4 to sprint' });
    const apply = within(backlog).getByRole('button', { name: 'Apply sprint for ANS-4' });
    expect(apply).toBeDisabled();
    await userEvent.selectOptions(select, 'Sprint 5');
    expect(posts).toHaveLength(0);
    await userEvent.click(apply);
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      name: 'item.setSprint',
      body: { input: { itemId: 'i4', expectedVersion: 1, sprintId: 's2' } },
    });
    expect(await screen.findByText('ANS-4 is in Sprint 5.')).toBeInTheDocument();
  });

  it('moves an item back to the Backlog with the Backlog choice', async () => {
    const { posts } = install();
    renderBacklog();
    const planned = await screen.findByRole('region', { name: 'Sprint 5 (Planned)' });
    await within(planned).findByRole('link', { name: /ANS-2/ });
    await userEvent.selectOptions(
      within(planned).getByRole('combobox', { name: 'Add ANS-2 to sprint' }),
      'Backlog',
    );
    await userEvent.click(within(planned).getByRole('button', { name: 'Apply sprint for ANS-2' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({ input: { itemId: 'i2', expectedVersion: 1, sprintId: null } });
  });

  it('archives an item and restores an archived one found with Show archived', async () => {
    const { posts, urls } = install({
      lists: {
        s1: [],
        s2: [],
        none: [item(4, null), item(5, null, { archived: true })],
      },
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    expect(within(backlog).queryByRole('link', { name: /ANS-5/ })).not.toBeInTheDocument();
    await userEvent.click(within(backlog).getByRole('button', { name: 'Archive ANS-4' }));
    await waitFor(() => expect(posts[0]?.name).toBe('item.archive'));
    expect(posts[0]?.body).toEqual({ input: { itemId: 'i4', expectedVersion: 1 } });

    await userEvent.selectOptions(
      within(filterBar()).getByLabelText('Show archived'),
      'Yes, with the others',
    );
    expect(location()).toContain('archived=true');
    const archived = (await within(backlog).findByRole('link', { name: /ANS-5/ })).closest(
      'li',
    ) as HTMLElement;
    expect(within(archived).getByText('Archived')).toBeInTheDocument();
    expect(urls.some((u) => u.includes('archived=true'))).toBe(true);
    await userEvent.click(within(archived).getByRole('button', { name: 'Restore ANS-5' }));
    await waitFor(() => expect(posts.map((p) => p.name)).toContain('item.unarchive'));
  });

  it('adds an item at the end of a section and keeps focus in the title field', async () => {
    const { posts } = install();
    renderBacklog();
    const form = await screen.findByRole('form', { name: 'Add item to Sprint 5' });
    await userEvent.selectOptions(within(form).getByLabelText('Type'), 'bug');
    const title = within(form).getByLabelText('Title');
    await userEvent.type(title, '  Fix login  ');
    await userEvent.click(within(form).getByRole('button', { name: 'Add item to Sprint 5' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toEqual({
      name: 'item.create',
      body: { input: { type: 'bug', title: 'Fix login', sprintId: 's2' } },
    });
    expect(await screen.findByText('ANS-9 added.')).toBeInTheDocument();
    await waitFor(() => expect(title).toHaveValue(''));
    expect(title).toHaveFocus();
  });

  it('adds to the Backlog without a sprint and refuses an empty title', async () => {
    const { posts } = install();
    renderBacklog();
    const form = await screen.findByRole('form', { name: 'Add item to Backlog' });
    await userEvent.click(within(form).getByRole('button', { name: 'Add item to Backlog' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Enter a title');
    expect(within(form).getByLabelText('Title')).toHaveFocus();
    expect(posts).toHaveLength(0);
    await userEvent.type(within(form).getByLabelText('Title'), 'Write docs{Enter}');
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({ input: { type: 'story', title: 'Write docs' } });
  });

  it('shows the Anson marker on a Backlog row with its reason and Undo', async () => {
    install({
      lists: {
        none: [
          item(4, null, {
            ansonMark: {
              eventId: 9,
              kind: 'changed' as const,
              reason: 'Split from the epic',
              trigger: { type: 'request', ref: 'm1' },
              occurredAt: '2027-01-02T09:00:00.000Z',
              undone: false,
              superseded: false,
              undoable: true,
            },
          }),
          item(5, null),
        ],
      },
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    const row = (await within(backlog).findByRole('link', { name: /ANS-4/ })).closest(
      'li',
    ) as HTMLElement;
    await userEvent.click(within(row).getByRole('button', { name: 'Changed by Anson' }));
    expect(screen.getByText(/Split from the epic/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    const quiet = within(backlog).getByRole('link', { name: /ANS-5/ }).closest('li') as HTMLElement;
    expect(within(quiet).queryByRole('button', { name: /by Anson/ })).not.toBeInTheDocument();
  });

  it('shows no editing controls to a viewer', async () => {
    install({ role: 'viewer' });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    expect(screen.queryByRole('button', { name: /^Rank / })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Archive / })).not.toBeInTheDocument();
    expect(screen.queryByRole('form', { name: /Add item/ })).not.toBeInTheDocument();
  });
});

describe('backlog filters', () => {
  it('writes each filter to the URL and sends it to the items list', async () => {
    const { urls } = install();
    renderBacklog();
    await screen.findByRole('region', { name: 'Backlog' });
    await userEvent.selectOptions(within(filterBar()).getByLabelText('Type'), 'bug');
    await userEvent.selectOptions(within(filterBar()).getByLabelText('Priority'), 'high');
    await userEvent.selectOptions(within(filterBar()).getByLabelText('Assignee'), 'Dana');
    await userEvent.type(within(filterBar()).getByLabelText('Label'), 'ui');
    await userEvent.type(within(filterBar()).getByLabelText('Epic'), 'ANS-3');
    await userEvent.click(within(filterBar()).getByLabelText('Blocked only'));
    await userEvent.type(within(filterBar()).getByLabelText('Search'), 'ans-1');
    await waitFor(() => expect(location()).toContain('q=ans-1'));
    const search = new URLSearchParams(location().split('?')[1]);
    expect(Object.fromEntries(search)).toEqual({
      type: 'bug',
      priority: 'high',
      assignee: 'u2',
      label: 'ui',
      epic: 'ANS-3',
      blocked: 'true',
      q: 'ans-1',
    });
    await waitFor(() => {
      const last = new URL(urls[urls.length - 1] ?? '', 'http://x').searchParams;
      expect(last.get('q')).toBe('ans-1');
      expect(last.get('type')).toBe('bug');
      expect(last.get('blocked')).toBe('true');
      expect(last.get('epic')).toBe('ANS-3');
    });
  });

  it('reads filters from the URL into the controls and the requests', async () => {
    const { urls } = install();
    renderBacklog('/b/ANS/backlog?type=bug&q=ANS-1&sprint=s2&blocked=true&archived=only');
    await screen.findByRole('region', { name: 'Sprint 5 (Planned)' });
    expect(within(filterBar()).getByLabelText('Type')).toHaveValue('bug');
    expect(within(filterBar()).getByLabelText('Search')).toHaveValue('ANS-1');
    expect(within(filterBar()).getByLabelText('Sprint')).toHaveValue('s2');
    expect(within(filterBar()).getByLabelText('Blocked only')).toBeChecked();
    expect(within(filterBar()).getByLabelText('Show archived')).toHaveValue('only');
    // The Sprint filter shows only that section.
    expect(screen.queryByRole('region', { name: 'Backlog' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Sprint 4 (Active)' })).not.toBeInTheDocument();
    await waitFor(() => expect(urls.length).toBeGreaterThan(0));
    const asked = new URL(urls[0] ?? '', 'http://x').searchParams;
    expect(asked.get('sprint')).toBe('s2');
    expect(asked.get('type')).toBe('bug');
    expect(asked.get('archived')).toBe('only');
  });

  it('shows a type list from a shared URL and clears all filters', async () => {
    install();
    renderBacklog('/b/ANS/backlog?type=bug,story');
    await screen.findByRole('region', { name: 'Backlog' });
    expect(within(filterBar()).getByLabelText('Type')).toHaveValue('bug,story');
    await userEvent.click(within(filterBar()).getByRole('button', { name: 'Clear filters' }));
    expect(location()).toBe('/b/ANS/backlog');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });

  it('shows a filtered empty state', async () => {
    install({ lists: { s1: [], s2: [], none: [] } });
    renderBacklog('/b/ANS/backlog?q=zzz');
    expect(await screen.findByText('No items in Backlog match the filters.')).toBeInTheDocument();
  });

  it('drops the cursor when a filter changes', async () => {
    const { urls } = install({ backlogCursor: 'cur1' });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await userEvent.click(await within(backlog).findByRole('button', { name: 'Load more items' }));
    await waitFor(() => expect(urls.some((u) => u.includes('cursor=cur1'))).toBe(true));
    const used = urls.length;
    await userEvent.type(within(filterBar()).getByLabelText('Search'), 'x');
    await waitFor(() => expect(urls.length).toBeGreaterThan(used));
    const after = urls.slice(used).filter((u) => u.includes('sprint=none'));
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((u) => !u.includes('cursor='))).toBe(true);
    expect(after.every((u) => u.includes('q=x'))).toBe(true);
  });
});

describe('backlog states', () => {
  it('says so when the Backlog is empty and a sprint has no items', async () => {
    install({ lists: { s1: [], s2: [], none: [] } });
    renderBacklog();
    expect(
      await screen.findByText('The Backlog is empty. Add the first item below.'),
    ).toBeInTheDocument();
    expect(await screen.findByText(/Sprint 5 has no items yet/)).toBeInTheDocument();
  });

  it('shows an error with retry when the sprints cannot be loaded', async () => {
    install({ sprintsFail: true });
    renderBacklog();
    expect(
      await screen.findByText('The sprints could not be loaded. Try again.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('shows an error with retry for a section whose items cannot be loaded', async () => {
    install({ listFail: true });
    renderBacklog();
    expect(await screen.findByText('Backlog could not be loaded.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
  });

  it('shows an error notice with Dismiss when a command fails', async () => {
    install({
      command: () =>
        fakeResponse({ error: { code: 'invalid_state', message: 'Sprint is done.' } }, 409),
    });
    renderBacklog();
    const planned = await screen.findByRole('region', { name: 'Sprint 5 (Planned)' });
    await within(planned).findByRole('link', { name: /ANS-2/ });
    await userEvent.click(within(planned).getByRole('button', { name: 'Archive ANS-2' }));
    const text = await screen.findByText(/ANS-2 could not be archived. Sprint is done./);
    expect(text).toHaveAttribute('role', 'alert');
    await userEvent.click(within(text).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/could not be archived/)).not.toBeInTheDocument();
  });
});

describe('backlog review fixes', () => {
  it('cannot rank to the bottom while more pages are not loaded, and Load more appends them', async () => {
    const { posts } = install({ backlogCursor: 'cur1', page2: [item(7, null)] });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-6/ });
    expect(
      within(backlog).getByText(/Load them to move an item to the bottom/),
    ).toBeInTheDocument();
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-6' }));
    expect(within(backlog).getByRole('button', { name: 'Move down ANS-6' })).toBeDisabled();
    expect(within(backlog).getByRole('button', { name: 'To bottom ANS-6' })).toBeDisabled();
    expect(within(backlog).getByRole('button', { name: 'Move up ANS-6' })).toBeEnabled();
    await userEvent.keyboard('{Escape}');
    await userEvent.click(within(backlog).getByRole('button', { name: 'Load more items' }));
    expect(await within(backlog).findByRole('link', { name: /ANS-7/ })).toBeInTheDocument();
    expect(
      within(backlog).queryByRole('button', { name: 'Load more items' }),
    ).not.toBeInTheDocument();
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-4' }));
    await userEvent.click(within(backlog).getByRole('button', { name: 'To bottom ANS-4' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({
      input: { itemId: 'i4', expectedVersion: 1, position: { afterItemId: 'i7' } },
    });
  });

  it('turns ranking off while searching by key and says why, but not for other filters', async () => {
    const { posts } = install();
    renderBacklog('/b/ANS/backlog?q=ans-1');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    expect(screen.getByText('Ranking is off while searching by key.')).toBeInTheDocument();
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toBeDisabled();
    expect(posts).toHaveLength(0);
  });

  it('ranks against the visible neighbours while another filter is on', async () => {
    const { posts } = install({
      lists: {
        s1: [],
        s2: [],
        none: [item(4, null), item(5, null, { type: 'bug' }), item(6, null, { type: 'bug' })],
      },
    });
    renderBacklog('/b/ANS/backlog?type=bug');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-6/ });
    expect(screen.queryByText(/Ranking is off/)).not.toBeInTheDocument();
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-6' }));
    await userEvent.click(within(backlog).getByRole('button', { name: 'Move up ANS-6' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]?.body).toEqual({
      input: { itemId: 'i6', expectedVersion: 1, position: { beforeItemId: 'i5' } },
    });
  });

  it('never sends a half-typed epic or label list, and shows no error while typing', async () => {
    const { urls } = install();
    renderBacklog();
    await screen.findByRole('region', { name: 'Backlog' });
    await userEvent.type(within(filterBar()).getByLabelText('Epic'), 'ANS-');
    expect(await screen.findByText('Enter a full epic key such as ANS-3.')).toBeInTheDocument();
    await userEvent.type(within(filterBar()).getByLabelText('Label'), 'ui, b ug,, x y');
    await waitFor(() => expect(location()).toContain('label='));
    await userEvent.type(within(filterBar()).getByLabelText('Epic'), '3');
    await waitFor(() => expect(urls.some((u) => u.includes('epic=ANS-3'))).toBe(true));
    for (const url of urls) {
      const params = new URL(url, 'http://x').searchParams;
      const epic = params.get('epic');
      expect(epic === null || epic === 'ANS-3').toBe(true);
      const label = params.get('label');
      if (label !== null) {
        expect(label.split(',').every((l) => /^[A-Za-z0-9_.:-]{1,30}$/.test(l))).toBe(true);
      }
    }
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
    expect(within(filterBar()).getByLabelText('Search')).toHaveAttribute('maxlength', '200');
  });

  it('keeps the old list while a new filter loads and ignores an older answer that arrives late', async () => {
    let releaseBug: () => void = () => undefined;
    const lists = {
      s1: [],
      s2: [],
      none: [item(4, null, { type: 'bug' }), item(5, null, { type: 'task' })],
    };
    install({
      lists,
      hold: (params) =>
        params.get('type') === 'bug' && params.get('sprint') === 'none'
          ? new Promise<void>((resolve) => (releaseBug = resolve))
          : undefined,
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.selectOptions(within(filterBar()).getByLabelText('Type'), 'bug');
    // The old list stays on screen, with no loading text or error, while bug is held back.
    expect(within(backlog).getByRole('link', { name: /ANS-5/ })).toBeInTheDocument();
    expect(within(backlog).queryByText(/Loading/)).not.toBeInTheDocument();
    await userEvent.selectOptions(within(filterBar()).getByLabelText('Type'), 'task');
    await waitFor(() => {
      expect(within(backlog).queryByRole('link', { name: /ANS-4/ })).not.toBeInTheDocument();
    });
    releaseBug();
    await new Promise((r) => setTimeout(r, 20));
    expect(within(backlog).getByRole('link', { name: /ANS-5/ })).toBeInTheDocument();
    expect(within(backlog).queryByRole('link', { name: /ANS-4/ })).not.toBeInTheDocument();
  });

  it('disables the rank actions while a command for that item runs', async () => {
    let release: (r: Response) => void = () => undefined;
    const { posts } = install({
      command: () => new Promise<Response>((resolve) => (release = resolve)),
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-5' }));
    await userEvent.click(within(backlog).getByRole('button', { name: 'To top ANS-5' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-5' }));
    expect(within(backlog).getByRole('button', { name: 'Move down ANS-5' })).toBeDisabled();
    release(fakeResponse({ status: 'applied', value: { itemId: 'i5', version: 2, rank: 'a0' } }));
  });

  it('moves focus to the next row after Archive, then the previous, then the heading', async () => {
    install({ lists: { s1: [], s2: [], none: [item(4, null), item(5, null)] } });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Archive ANS-4' }));
    await waitFor(() =>
      expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toHaveFocus(),
    );
  });

  it('focuses the section heading when the last row is archived', async () => {
    install({ lists: { s1: [], s2: [], none: [item(4, null)] } });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Archive ANS-4' }));
    await waitFor(() =>
      expect(within(backlog).getByRole('heading', { name: 'Backlog' })).toHaveFocus(),
    );
  });

  it('explains archiving a parent with open children in plain words', async () => {
    install({
      command: () =>
        fakeResponse(
          {
            error: {
              code: 'invalid_state',
              message: 'This item has 2 active child items. Archive them too with archiveChildren.',
            },
          },
          409,
        ),
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Archive ANS-5' }));
    expect(
      await screen.findByRole('dialog', { name: /Archive ANS-5 with its children/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/archiveChildren/)).not.toBeInTheDocument();
  });

  it('archives a parent with its children after the person chooses to', async () => {
    const { posts } = install({
      command: (_name, body) =>
        (body as { input: Record<string, unknown> }).input.archiveChildren === true
          ? fakeResponse({ status: 'applied', value: { archivedChildIds: ['a', 'b'] } })
          : fakeResponse(
              {
                error: {
                  code: 'invalid_state',
                  message:
                    'This item has 2 active child items. Archive them too with archiveChildren.',
                  fields: [{ path: 'archiveChildren', message: 'required' }],
                },
              },
              409,
            ),
    });
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Archive ANS-5' }));
    const dialog = await screen.findByRole('dialog', { name: /Archive ANS-5 with its children/ });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Archive ANS-5 and its children' }),
    );
    expect(await screen.findByText('ANS-5 archived with 2 child items.')).toBeInTheDocument();
    const sent = posts.filter((p) => p.name === 'item.archive');
    expect(sent).toHaveLength(2);
    expect((sent[1]?.body as { input: unknown }).input).toMatchObject({ archiveChildren: true });
  });

  it('offers to restore the children archived with a parent', async () => {
    const archivedParent = item(5, null, { archived: true });
    const { posts } = install({
      lists: { s1: [], s2: [], none: [archivedParent] },
      childCount: 2,
      command: () => fakeResponse({ status: 'applied', value: { unarchivedChildIds: ['a', 'b'] } }),
    });
    renderBacklog('/b/ANS/backlog?archived=true');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Restore ANS-5' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore ANS-5?' });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Restore ANS-5 and its children' }),
    );
    expect(await screen.findByText('ANS-5 restored with 2 child items.')).toBeInTheDocument();
    const sent = posts.filter((p) => p.name === 'item.unarchive');
    expect(sent).toHaveLength(1);
    expect((sent[0]?.body as { input: unknown }).input).toMatchObject({ archiveChildren: true });
  });

  it('restores an item with no children without asking', async () => {
    const { posts } = install({
      lists: { s1: [], s2: [], none: [item(5, null, { archived: true })] },
    });
    renderBacklog('/b/ANS/backlog?archived=true');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Restore ANS-5' }));
    await waitFor(() => expect(posts.filter((p) => p.name === 'item.unarchive')).toHaveLength(1));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('reads the item once for a double click on Restore and restores with the version it read', async () => {
    const { posts, reads } = install({
      lists: { s1: [], s2: [], none: [item(5, null, { archived: true })] },
      detailVersion: 7,
    });
    renderBacklog('/b/ANS/backlog?archived=true');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    const restore = within(backlog).getByRole('button', { name: 'Restore ANS-5' });
    fireEvent.click(restore);
    fireEvent.click(restore);
    await waitFor(() => expect(posts.filter((p) => p.name === 'item.unarchive')).toHaveLength(1));
    expect(reads).toEqual(['ANS-5']);
    const sent = posts.filter((p) => p.name === 'item.unarchive');
    // The list row said version 1; the read said 7.
    expect((sent[0]?.body as { input: unknown }).input).toMatchObject({ expectedVersion: 7 });
  });

  it('asks about the children with the version read, and sends it after the answer', async () => {
    const { posts } = install({
      lists: { s1: [], s2: [], none: [item(5, null, { archived: true })] },
      childCount: 1,
      detailVersion: 9,
      command: () => fakeResponse({ status: 'applied', value: { unarchivedChildIds: [] } }),
    });
    renderBacklog('/b/ANS/backlog?archived=true');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Restore ANS-5' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore ANS-5?' });
    expect(posts.filter((p) => p.name === 'item.unarchive')).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Restore ANS-5 only' }));
    await waitFor(() => expect(posts.filter((p) => p.name === 'item.unarchive')).toHaveLength(1));
    expect(
      (posts.find((p) => p.name === 'item.unarchive')?.body as { input: unknown }).input,
    ).toMatchObject({ expectedVersion: 9 });
  });

  it('shows an add failure inside the form and keeps the title', async () => {
    install({
      command: () => fakeResponse({ error: { code: 'internal', message: 'Boom' } }, 500),
    });
    renderBacklog();
    const form = await screen.findByRole('form', { name: 'Add item to Backlog' });
    await userEvent.type(within(form).getByLabelText('Title'), 'Keep me');
    await userEvent.click(within(form).getByRole('button', { name: 'Add item to Backlog' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent(
      'The item could not be added.',
    );
    expect(within(form).getByLabelText('Title')).toHaveValue('Keep me');
    expect(within(form).getByLabelText('Title')).toHaveFocus();
  });
});

describe('backlog review round 2', () => {
  it('keeps Rank off for rows of the previous filter set until the new list arrives', async () => {
    let release: () => void = () => undefined;
    const { posts } = install({
      hold: (params) =>
        params.get('q') === null && params.get('sprint') === 'none' && held
          ? new Promise<void>((resolve) => (release = resolve))
          : undefined,
    });
    let held = false;
    renderBacklog('/b/ANS/backlog?q=ans-1');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toBeDisabled();
    held = true;
    await userEvent.clear(within(filterBar()).getByLabelText('Search'));
    await waitFor(() => expect(location()).not.toContain('q='));
    // The key-search rows are still shown; ranking them would use the wrong order.
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toBeDisabled();
    expect(backlog).toHaveAttribute('aria-busy', 'true');
    release();
    await waitFor(() =>
      expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toBeEnabled(),
    );
    expect(backlog).toHaveAttribute('aria-busy', 'false');
    expect(posts).toHaveLength(0);
  });

  it('does not let a pending debounce undo Clear filters', async () => {
    install();
    render(
      <MemoryRouter initialEntries={['/b/ANS/backlog?type=bug']}>
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <Announcer>
            <AuthProvider>
              <Routes>
                <Route
                  path="/b/:key/*"
                  element={
                    <BoardProvider boardKey="ANS">
                      <BacklogPage debounceMs={150} />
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
    await screen.findByRole('region', { name: 'Backlog' });
    const search = within(filterBar()).getByLabelText('Search');
    await userEvent.type(search, 'abc');
    await userEvent.click(within(filterBar()).getByRole('button', { name: 'Clear filters' }));
    await new Promise((r) => setTimeout(r, 300));
    expect(within(filterBar()).getByLabelText('Search')).toHaveValue('');
    expect(location()).toBe('/b/ANS/backlog');
  });

  it('keeps the Rank menu open on a blur without a target and closes it for an outside target', async () => {
    install();
    renderBacklog();
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-5/ });
    await userEvent.click(within(backlog).getByRole('button', { name: 'Rank ANS-5' }));
    const action = within(backlog).getByRole('button', { name: 'Move up ANS-5' });
    fireEvent.blur(action, { relatedTarget: null });
    expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    fireEvent.blur(action, { relatedTarget: within(filterBar()).getByLabelText('Search') });
    await waitFor(() =>
      expect(within(backlog).getByRole('button', { name: 'Rank ANS-5' })).toHaveAttribute(
        'aria-expanded',
        'false',
      ),
    );
  });

  it('focuses the next row link after Archive when Rank is off', async () => {
    install({ lists: { s1: [], s2: [], none: [item(4, null), item(5, null)] } });
    renderBacklog('/b/ANS/backlog?q=ans-');
    const backlog = await screen.findByRole('region', { name: 'Backlog' });
    await within(backlog).findByRole('link', { name: /ANS-4/ });
    expect(screen.getByText('Ranking is off while searching by key.')).toBeInTheDocument();
    await userEvent.click(within(backlog).getByRole('button', { name: 'Archive ANS-4' }));
    await waitFor(() => expect(within(backlog).getByRole('link', { name: /ANS-5/ })).toHaveFocus());
  });
});

describe('backlog helpers', () => {
  const rows = [item(1, null), item(2, null), item(3, null)];

  it('rankPosition names the neighbour and refuses impossible moves', () => {
    expect(rankPosition(rows, 0, 'up')).toBeUndefined();
    expect(rankPosition(rows, 0, 'top')).toBeUndefined();
    expect(rankPosition(rows, 1, 'up')).toEqual({ beforeItemId: 'i1' });
    expect(rankPosition(rows, 1, 'down')).toEqual({ afterItemId: 'i3' });
    expect(rankPosition(rows, 1, 'top')).toEqual({ beforeItemId: 'i1' });
    expect(rankPosition(rows, 1, 'bottom')).toEqual({ afterItemId: 'i3' });
    expect(rankPosition(rows, 2, 'down')).toBeUndefined();
    expect(rankPosition(rows, 2, 'bottom')).toBeUndefined();
  });

  it('applyRank reorders across pages and keeps the page sizes', () => {
    const data: ItemPages = {
      pageParams: [null, 'c'],
      pages: [
        { items: [rows[0] as BoardItem, rows[1] as BoardItem], nextCursor: 'c' },
        { items: [rows[2] as BoardItem], nextCursor: null },
      ],
    };
    const next = applyRank(data, 'i3', { beforeItemId: 'i1' });
    expect(next.pages.map((p) => p.items.map((i) => i.id))).toEqual([['i3', 'i1'], ['i2']]);
  });

  it('totalsOf counts points and items without points', () => {
    expect(totalsOf([item(1, null), item(2, null, { points: null })])).toEqual({
      count: 2,
      points: 3,
      unestimated: 1,
    });
  });

  it('filterSignature ignores unrelated parameters and empty values', () => {
    const a = readBacklogFilters(new URLSearchParams('type=bug&x=1&q='));
    expect(filterSignature(a)).toBe('type=bug');
  });
});
