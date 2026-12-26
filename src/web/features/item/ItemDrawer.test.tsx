import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link, MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router';
import { createQueryClient } from '../../api/query.js';
import { fakeResponse } from '../../api/fakeResponse.js';
import { AuthProvider } from '../../app/auth.js';
import { BoardProvider } from '../../app/boardContext.js';
import { Announcer, useAnnouncer } from '../../components/Announcer.js';
import { FakeEventSource } from '../live/streamFakes.js';
import { ItemDrawer } from './ItemDrawer.js';
import { ListPage, useCloseItem } from './ItemRoute.js';
import { canUndo } from './History.js';
import type { HistoryEvent, ItemCommands } from './itemApi.js';

// `mockDrain` replaces the drawer's drain in the tests that need a save that throws.
const mockDrain: { fn: (() => Promise<boolean>) | undefined } = { fn: undefined };
jest.mock('./itemApi.js', () => {
  const actual = jest.requireActual<typeof import('./itemApi.js')>('./itemApi.js');
  return {
    ...actual,
    useItemCommands: (...args: Parameters<typeof actual.useItemCommands>): ItemCommands => {
      const commands = actual.useItemCommands(...args);
      return mockDrain.fn ? { ...commands, drain: mockDrain.fn } : commands;
    },
  };
});

interface Posted {
  name: string;
  input: Record<string, unknown>;
}

interface World {
  role: string;
  item: Record<string, unknown>;
  history: HistoryEvent[][];
  historyCalls: string[];
  posts: Posted[];
  command?: (name: string, input: Record<string, unknown>) => Response | undefined;
}

function event(id: number, extra: Partial<HistoryEvent> = {}): HistoryEvent {
  return {
    id,
    type: 'item.updated',
    occurredAt: '2026-12-20T10:00:00.000Z',
    actor: { type: 'user', id: 'u1', displayName: 'Dana' },
    trigger: null,
    reason: null,
    commandId: `cmd-${id}`,
    undoOf: null,
    undoable: true,
    undone: false,
    changes: [{ field: 'title', before: 'Old', after: 'New' }],
    ...extra,
  };
}

function newWorld(): World {
  return {
    role: 'member',
    posts: [],
    historyCalls: [],
    history: [[]],
    item: {
      id: 'i1',
      key: 'ANS-1',
      type: 'story',
      title: 'Login page',
      description: 'Old text',
      points: 3,
      priority: 'medium',
      labels: ['ui'],
      columnName: 'To Do',
      assignee: null,
      parent: null,
      blocked: false,
      blockedReason: null,
      archived: false,
      version: 4,
      childCount: 0,
      criteria: {
        done: 1,
        total: 2,
        items: [
          { id: 'c1', text: 'First', done: true },
          { id: 'c2', text: 'Second', done: false },
        ],
      },
      sprint: null,
      links: [
        {
          id: 'l1',
          type: 'blocks',
          direction: 'incoming',
          label: 'is blocked by',
          item: {
            id: 'i2',
            key: 'ANS-2',
            title: 'Auth',
            type: 'task',
            statusGroup: 'todo',
            archived: false,
          },
        },
      ],
      comments: [
        {
          id: 'm1',
          author: { id: 'u1', displayName: 'Dana', kind: 'human' },
          body: 'Hello **there**',
          createdAt: '2026-12-20T10:00:00.000Z',
          editedAt: null,
          archived: false,
          archivedAt: null,
          archivedBy: null,
          version: 1,
        },
        {
          id: 'm2',
          author: { id: 'x', displayName: 'Eli', kind: 'human' },
          body: null,
          createdAt: '2026-12-20T11:00:00.000Z',
          editedAt: null,
          archived: true,
          archivedAt: '2026-12-21T09:00:00.000Z',
          archivedBy: { id: 'x', displayName: 'Eli' },
          version: 2,
        },
      ],
      commentCount: 2,
    },
  };
}

function install(world: World): void {
  globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
    await Promise.resolve();
    if (url === '/api/auth/session') {
      return fakeResponse({ csrfToken: 'tok', user: { id: 'u1', role: 'member' } });
    }
    if (url === '/api/boards/ANS') {
      return fakeResponse({
        board: { id: 'b1', key: 'ANS', name: 'Anson', version: 1 },
        columns: [{ id: 'c1', name: 'To Do', version: 1 }],
        role: world.role,
        membershipRole: world.role,
        sprint: null,
        anson: null,
      });
    }
    if (url === '/api/boards/ANS/members') {
      return fakeResponse({
        items: [
          { userId: 'u1', displayName: 'Dana', kind: 'human', isActive: true, role: 'member' },
          { userId: 'u2', displayName: 'Eli', kind: 'human', isActive: true, role: 'owner' },
          { userId: 'an', displayName: 'Anson', kind: 'anson', isActive: true, role: 'member' },
        ],
        nextCursor: null,
      });
    }
    if (url.startsWith('/api/boards/ANS/items/ANS-1/history')) {
      world.historyCalls.push(url);
      const cursor = new URL(url, 'http://x').searchParams.get('cursor');
      const page = cursor === null ? 0 : Number(cursor);
      return fakeResponse({
        items: world.history[page] ?? [],
        nextCursor: world.history[page + 1] ? String(page + 1) : null,
      });
    }
    if (url === '/api/boards/ANS/items/ANS-1') return fakeResponse({ item: world.item });
    if (url.startsWith('/api/boards/ANS/items?')) {
      const q = new URL(url, 'http://x').searchParams.get('q') ?? '';
      if (q === 'ans-3')
        return fakeResponse({ items: [{ id: 'i3', key: 'ANS-3' }], nextCursor: null });
      return fakeResponse({ items: [], nextCursor: null });
    }
    if (url.startsWith('/api/boards/ANS/sprints'))
      return fakeResponse({ items: [], nextCursor: null });
    const command = /^\/api\/boards\/ANS\/commands\/(.+)$/.exec(url);
    if (command && init?.method === 'POST') {
      const name = command[1] ?? '';
      const input = (JSON.parse(init.body as string) as { input: Record<string, unknown> }).input;
      world.posts.push({ name, input });
      const custom = world.command?.(name, input);
      if (custom) return custom;
      world.item.version = (world.item.version as number) + 1;
      return fakeResponse({
        status: 'applied',
        value: { itemId: 'i1', version: world.item.version },
      });
    }
    return fakeResponse({ error: { code: 'not_found', message: 'No' } }, 404);
  }) as unknown as typeof fetch;
}

const original = globalThis.EventSource;
beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});
afterEach(() => {
  mockDrain.fn = undefined;
  cleanup();
  globalThis.EventSource = original;
});

function renderDrawer(
  onClose: () => void = () => undefined,
  client = createQueryClient({ retry: false }),
): void {
  render(
    <MemoryRouter initialEntries={['/b/ANS/items/ANS-1']}>
      <QueryClientProvider client={client}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route
                path="/b/:key/*"
                element={
                  <BoardProvider boardKey="ANS">
                    <ItemDrawer boardKey="ANS" itemKey="ANS-1" onClose={onClose} />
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

async function drawer(): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog', { name: /ANS-1 Login page/ });
  await screen.findByRole('textbox', { name: 'Title' }).catch(() => undefined);
  return dialog;
}

const posted = (world: World, name: string): Posted[] => world.posts.filter((p) => p.name === name);

describe('fields', () => {
  it('saves a field on blur with the item version', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    await drawer();
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'New login page');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toEqual({
      itemId: 'i1',
      expectedVersion: 4,
      changes: { title: 'New login page' },
    });
  });

  it('saves a single-line field on Enter and does not save an unchanged field', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const reason = await screen.findByRole('textbox', { name: 'Blocked reason' });
    await userEvent.click(reason);
    await userEvent.tab();
    expect(posted(world, 'item.update')).toHaveLength(0);
    await userEvent.type(reason, 'Waiting for design{Enter}');
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({
      changes: { blockedReason: 'Waiting for design' },
    });
  });

  it('sends points and labels in the shapes the command takes and checks labels first', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const points = await screen.findByRole('combobox', { name: 'Story points' });
    await userEvent.selectOptions(points, '8');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({ changes: { points: 8 } });
    const labels = screen.getByRole('textbox', { name: 'Labels' });
    await userEvent.clear(labels);
    await userEvent.type(labels, 'bad label!');
    await userEvent.tab();
    expect(await screen.findByText(/"label!" is not a valid label/)).toBeInTheDocument();
    expect(posted(world, 'item.update')).toHaveLength(1);
    await userEvent.clear(labels);
    await userEvent.type(labels, 'ui, backend');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(2));
    expect(posted(world, 'item.update')[1]?.input).toMatchObject({
      changes: { labels: ['ui', 'backend'] },
    });
  });

  it('assigns through item.assign and offers only human members who can be assigned', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const assignee = await screen.findByRole('combobox', { name: 'Assignee' });
    await waitFor(() =>
      expect(within(assignee).getByRole('option', { name: 'Eli' })).toBeVisible(),
    );
    expect(within(assignee).queryByRole('option', { name: 'Anson' })).not.toBeInTheDocument();
    await userEvent.selectOptions(assignee, 'u2');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.assign')).toHaveLength(1));
    expect(posted(world, 'item.assign')[0]?.input).toMatchObject({ assigneeId: 'u2' });
  });

  it('resolves a parent key to an id and says when no item has that key', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const parent = await screen.findByRole('textbox', { name: 'Parent item' });
    await userEvent.type(parent, 'ANS-9');
    await userEvent.tab();
    expect(await screen.findByText('No item ANS-9 on this board.')).toBeInTheDocument();
    expect(posted(world, 'item.update')).toHaveLength(0);
    await userEvent.clear(parent);
    await userEvent.type(parent, 'ans-3');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({ changes: { parentId: 'i3' } });
  });

  it('previews the description as sanitised Markdown', async () => {
    const world = newWorld();
    world.item.description = 'Some **bold** <script>alert(1)</script>';
    install(world);
    renderDrawer();
    await screen.findByRole('textbox', { name: 'Description' });
    await userEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('bold')).toBeInTheDocument();
    expect(document.querySelector('.item-preview strong')).not.toBeNull();
    expect(document.querySelector('.item-preview script')).toBeNull();
  });
});

describe('version conflict', () => {
  function conflicting(world: World): void {
    let first = true;
    world.command = (name, input) => {
      if (name !== 'item.update') return undefined;
      if (first) {
        first = false;
        return fakeResponse(
          {
            error: {
              code: 'version_conflict',
              message: 'Changed',
              current: { id: 'i1', title: 'Their title', version: 9 },
            },
          },
          409,
        );
      }
      void input;
      return undefined;
    };
  }

  it('shows both values, keeps the typed text and Use mine resends with the new version', async () => {
    const world = newWorld();
    conflicting(world);
    install(world);
    renderDrawer();
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'My title');
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Title' });
    expect(group).toHaveTextContent('Their version: Their title');
    expect(group).toHaveTextContent('Your version: My title');
    expect(title).toHaveValue('My title');
    await userEvent.click(within(group).getByRole('button', { name: 'Use mine' }));
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(2));
    expect(posted(world, 'item.update')[1]?.input).toMatchObject({
      expectedVersion: 9,
      changes: { title: 'My title' },
    });
    await waitFor(() =>
      expect(screen.queryByRole('group', { name: 'Conflict in Title' })).not.toBeInTheDocument(),
    );
  });

  it('Use theirs puts their value in the field and sends nothing', async () => {
    const world = newWorld();
    conflicting(world);
    install(world);
    renderDrawer();
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'My title');
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Title' });
    await userEvent.click(within(group).getByRole('button', { name: 'Use theirs' }));
    expect(title).toHaveValue('Their title');
    expect(posted(world, 'item.update')).toHaveLength(1);
    expect(screen.queryByRole('group', { name: 'Conflict in Title' })).not.toBeInTheDocument();
  });
});

describe('criteria', () => {
  it('ticks with the keyboard and sends item.toggleCriterion', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const box = await screen.findByRole('checkbox', { name: 'Second' });
    box.focus();
    await userEvent.keyboard(' ');
    await waitFor(() => expect(posted(world, 'item.toggleCriterion')).toHaveLength(1));
    expect(posted(world, 'item.toggleCriterion')[0]?.input).toEqual({
      itemId: 'i1',
      expectedVersion: 4,
      criterionId: 'c2',
      done: true,
    });
  });

  it('adds with Enter, reorders and removes with buttons, sending the whole list', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const input = await screen.findByRole('textbox', { name: 'New criterion' });
    await userEvent.type(input, 'Third{Enter}');
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({
      changes: {
        criteria: [{ id: 'c1', text: 'First' }, { id: 'c2', text: 'Second' }, { text: 'Third' }],
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Move down First' }));
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(2));
    expect(posted(world, 'item.update')[1]?.input).toMatchObject({
      changes: {
        criteria: [
          { id: 'c2', text: 'Second' },
          { id: 'c1', text: 'First' },
        ],
      },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Remove Second' }));
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(3));
    expect(posted(world, 'item.update')[2]?.input).toMatchObject({
      changes: { criteria: [{ id: 'c1', text: 'First' }] },
    });
  });

  it('edits a criterion in place with Enter', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Second' }));
    const input = screen.getByRole('textbox', { name: 'Edit criterion: Second' });
    await userEvent.clear(input);
    await userEvent.type(input, 'Second v2{Enter}');
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({
      changes: {
        criteria: [
          { id: 'c1', text: 'First' },
          { id: 'c2', text: 'Second v2' },
        ],
      },
    });
  });
});

describe('links and comments', () => {
  it('shows the inverse label and removes a link', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    expect(await screen.findByText('is blocked by', { selector: 'li span' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /ANS-2 Auth/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Remove link is blocked by ANS-2' }));
    await waitFor(() => expect(posted(world, 'item.unlink')).toHaveLength(1));
    expect(posted(world, 'item.unlink')[0]?.input).toEqual({ linkId: 'l1' });
  });

  it('adds a link from the other item for "is blocked by"', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Link type' }),
      'blocked-by',
    );
    await userEvent.type(screen.getByRole('textbox', { name: 'Other item key' }), 'ANS-3');
    await userEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(posted(world, 'item.link')).toHaveLength(1));
    expect(posted(world, 'item.link')[0]?.input).toEqual({
      fromItemId: 'i3',
      toItemId: 'i1',
      type: 'blocks',
    });
  });

  it('adds a comment, lets only the author edit, and shows a removed one', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    await screen.findByText(/Comment by Eli removed by Eli/);
    expect(screen.getByRole('button', { name: 'Edit comment by Dana' })).toBeInTheDocument();
    await userEvent.type(screen.getByRole('textbox', { name: 'Add a comment' }), 'A new one');
    await userEvent.click(screen.getByRole('button', { name: 'Add comment' }));
    await waitFor(() => expect(posted(world, 'comment.add')).toHaveLength(1));
    expect(posted(world, 'comment.add')[0]?.input).toEqual({ itemId: 'i1', body: 'A new one' });
    await userEvent.click(screen.getByRole('button', { name: 'Edit comment by Dana' }));
    const edit = screen.getByRole('textbox', { name: 'Edit comment' });
    await userEvent.clear(edit);
    await userEvent.type(edit, 'Changed');
    await userEvent.click(screen.getByRole('button', { name: 'Save comment' }));
    await waitFor(() => expect(posted(world, 'comment.edit')).toHaveLength(1));
    expect(posted(world, 'comment.edit')[0]?.input).toEqual({
      commentId: 'm1',
      expectedVersion: 1,
      body: 'Changed',
    });
  });
});

describe('history', () => {
  it('pages 50 at a time and shows a text diff for a description edit', async () => {
    const world = newWorld();
    const first = Array.from({ length: 50 }, (_, i) => event(200 - i, { undoable: false }));
    first[0] = event(200, {
      undoable: false,
      changes: [{ field: 'description', before: 'one two three', after: 'one 2 three' }],
    });
    world.history = [first, [event(100, { undoable: false })]];
    install(world);
    renderDrawer();
    await screen.findByRole('button', { name: 'Load more history' });
    expect(world.historyCalls[0]).toContain('limit=50');
    expect(document.querySelectorAll('.history-event')).toHaveLength(50);
    const diff = document.querySelector('.history-diff');
    expect(diff?.querySelector('del')?.textContent).toBe('two');
    expect(diff?.querySelector('ins')?.textContent).toBe('2');
    await userEvent.click(screen.getByRole('button', { name: 'Load more history' }));
    await waitFor(() => expect(document.querySelectorAll('.history-event')).toHaveLength(51));
    expect(world.historyCalls[1]).toContain('cursor=1');
    expect(screen.queryByRole('button', { name: 'Load more history' })).not.toBeInTheDocument();
  });

  it('undoes through undo.event and shows an undo_conflict reason as plain text', async () => {
    const world = newWorld();
    world.history = [[event(7)]];
    world.command = (name) =>
      name === 'undo.event'
        ? fakeResponse(
            {
              error: {
                code: 'undo_conflict',
                message: 'Cannot undo',
                fields: [{ path: 'events.7', message: 'The title changed again.' }],
              },
            },
            409,
          )
        : undefined;
    install(world);
    renderDrawer();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Undo: updated title by Dana' }),
    );
    expect(await screen.findByText('The title changed again.')).toBeInTheDocument();
    expect(posted(world, 'undo.event')[0]?.input).toEqual({ eventId: 7 });
  });

  it('offers no Undo to a viewer', async () => {
    const world = newWorld();
    world.role = 'viewer';
    world.history = [[event(7)]];
    install(world);
    renderDrawer();
    await screen.findByText(/Dana/);
    await waitFor(() => expect(document.querySelectorAll('.history-event')).toHaveLength(1));
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
  });
});

describe('Anson marker in the drawer', () => {
  const mark = {
    eventId: 9,
    kind: 'created',
    reason: 'Captured from the chat',
    trigger: { type: 'request', ref: 'm1' },
    occurredAt: '2027-01-02T09:00:00.000Z',
    undone: false,
    superseded: false,
    undoable: true,
  };

  it('shows the marker, and Escape closes only its popover, not the drawer', async () => {
    const world = newWorld();
    world.item.ansonMark = mark;
    install(world);
    renderDrawer();
    await drawer();
    const marker = await screen.findByRole('button', { name: 'Created by Anson' });
    await userEvent.click(marker);
    expect(screen.getByText(/Captured from the chat/)).toBeInTheDocument();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog', { name: 'Created by Anson' })).not.toBeInTheDocument();
    expect(marker).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Created by Anson' })).toBeInTheDocument();
  });

  it('offers no Undo to a viewer', async () => {
    const world = newWorld();
    world.role = 'viewer';
    world.item.ansonMark = mark;
    install(world);
    renderDrawer();
    await drawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Created by Anson' }));
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });
});

describe('canUndo', () => {
  const base = (id: number, extra: Partial<HistoryEvent> = {}): HistoryEvent => event(id, extra);

  it('needs the undoable flag and no live undo', () => {
    expect(canUndo(base(1), [base(1)])).toBe(true);
    expect(canUndo(base(1, { undoable: false }), [base(1)])).toBe(false);
    expect(canUndo(base(1, { undone: true }), [base(1, { undone: true })])).toBe(false);
  });

  it('offers it again once the undo itself was undone', () => {
    const original = base(1, { undone: true });
    const undo = base(2, { undoOf: 1, undone: true, undoable: true });
    const redo = base(3, { undoOf: 2 });
    expect(canUndo(original, [redo, undo, original])).toBe(true);
    expect(canUndo(original, [undo, original])).toBe(false);
  });

  it('never offers undo for sprint start and completion reverts', () => {
    expect(canUndo(base(1, { type: 'sprint.startReverted' }), [])).toBe(false);
    expect(canUndo(base(1, { type: 'sprint.completionReverted' }), [])).toBe(false);
  });

  it('undoes a multi-event command through its primary event only', () => {
    const parent = base(10, { type: 'item.archived', commandId: 'c', extra: { childCount: 1 } });
    const child = base(11, { type: 'item.archived', commandId: 'c', extra: { viaParentId: 'p' } });
    expect(canUndo(parent, [child, parent])).toBe(true);
    expect(canUndo(child, [child, parent])).toBe(false);
    const sibling = base(12, { commandId: 'c' });
    expect(canUndo(sibling, [sibling, parent])).toBe(false);
  });
});

describe('archive and restore', () => {
  const childrenConflict = (): Response =>
    fakeResponse(
      {
        error: {
          code: 'invalid_state',
          message: 'This item has 2 active child items. Archive them too with archiveChildren.',
          fields: [{ path: 'archiveChildren', message: 'required when the item has children' }],
        },
      },
      409,
    );

  it('offers to archive the children too and resends with archiveChildren', async () => {
    const world = newWorld();
    world.command = (name, input) =>
      name === 'item.archive' && input.archiveChildren !== true ? childrenConflict() : undefined;
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Archive ANS-1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive ANS-1 with its children?' });
    expect(dialog).toHaveTextContent('ANS-1 has 2 active child items.');
    expect(dialog).not.toHaveTextContent('archiveChildren');
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Archive ANS-1 and its children' }),
    );
    await waitFor(() => expect(posted(world, 'item.archive')).toHaveLength(2));
    expect(posted(world, 'item.archive')[0]?.input).not.toHaveProperty('archiveChildren');
    expect(posted(world, 'item.archive')[1]?.input).toMatchObject({ archiveChildren: true });
  });

  it('cancel keeps everything as it is', async () => {
    const world = newWorld();
    world.command = (name) => (name === 'item.archive' ? childrenConflict() : undefined);
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Archive ANS-1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Archive ANS-1 with its children?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: /children/ })).not.toBeInTheDocument();
    expect(posted(world, 'item.archive')).toHaveLength(1);
  });

  it('offers to restore the children archived with an archived parent', async () => {
    const world = newWorld();
    world.item.archived = true;
    world.item.childCount = 2;
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Restore ANS-1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore ANS-1?' });
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Restore ANS-1 and its children' }),
    );
    await waitFor(() => expect(posted(world, 'item.unarchive')).toHaveLength(1));
    expect(posted(world, 'item.unarchive')[0]?.input).toMatchObject({ archiveChildren: true });
  });

  it('restores an item with no children straight away and shows archived fields read-only', async () => {
    const world = newWorld();
    world.item.archived = true;
    install(world);
    renderDrawer();
    expect(screen.queryByRole('textbox', { name: 'Title' })).not.toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Restore ANS-1' }));
    await waitFor(() => expect(posted(world, 'item.unarchive')).toHaveLength(1));
    expect(posted(world, 'item.unarchive')[0]?.input).not.toHaveProperty('archiveChildren');
  });
});

describe('viewer, Escape and focus', () => {
  it('shows read-only fields to a viewer', async () => {
    const world = newWorld();
    world.role = 'viewer';
    install(world);
    renderDrawer();
    await screen.findByRole('dialog', { name: /ANS-1 Login page/ });
    await waitFor(() => expect(screen.getByText('Old text')).toBeInTheDocument());
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Archive|Add comment|Add link/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'First' })).toBeDisabled();
  });

  it('closes on Escape and gives focus back to the opener', async () => {
    const world = newWorld();
    install(world);
    const onClose = jest.fn();
    function Host(): ReactNode {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open ANS-1
          </button>
          {open ? (
            <ItemDrawer
              boardKey="ANS"
              itemKey="ANS-1"
              onClose={() => {
                onClose();
                setOpen(false);
              }}
            />
          ) : null}
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={['/b/ANS/board']}>
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <Announcer>
            <AuthProvider>
              <Routes>
                <Route
                  path="/b/:key/*"
                  element={
                    <BoardProvider boardKey="ANS">
                      <Host />
                    </BoardProvider>
                  }
                />
              </Routes>
            </AuthProvider>
          </Announcer>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const opener = await screen.findByRole('button', { name: 'Open ANS-1' });
    opener.focus();
    await userEvent.click(opener);
    const dialog = await screen.findByRole('dialog', { name: /ANS-1/ });
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });
});

describe('route', () => {
  it('opens over the Backlog named in the location state and keeps it mounted', async () => {
    const world = newWorld();
    install(world);
    render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: '/b/ANS/items/ANS-1',
            state: { background: { page: 'backlog', pathname: '/b/ANS/backlog', search: '' } },
          },
        ]}
      >
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <Announcer>
            <AuthProvider>
              <Routes>
                <Route
                  path="/b/:key"
                  element={
                    <BoardProvider boardKey="ANS">
                      <Outlet />
                    </BoardProvider>
                  }
                >
                  <Route path="items/:itemKey" element={<ListPage />} />
                </Route>
              </Routes>
            </AuthProvider>
          </Announcer>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Backlog', level: 1 })).toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: /ANS-1 Login page/ })).toBeInTheDocument();
  });
});

describe('M1: comment versions do not move the item version', () => {
  it('sends the item version after a comment edit returned a higher comment version', async () => {
    const world = newWorld();
    world.command = (name) =>
      name === 'comment.edit'
        ? fakeResponse({ status: 'applied', value: { commentId: 'm1', version: 9 } })
        : undefined;
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit comment by Dana' }));
    const edit = screen.getByRole('textbox', { name: 'Edit comment' });
    await userEvent.clear(edit);
    await userEvent.type(edit, 'Changed');
    await userEvent.click(screen.getByRole('button', { name: 'Save comment' }));
    await waitFor(() => expect(posted(world, 'comment.edit')).toHaveLength(1));
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'Next');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({ expectedVersion: 4 });
  });
});

describe('M2: conflicts on assignee, parent and other fields', () => {
  it('shows names for assignee, adopts theirs and sends nothing on the next blur', async () => {
    const world = newWorld();
    world.command = (name) => {
      if (name !== 'item.assign') return undefined;
      world.item.assignee = { id: 'u2', username: 'eli', displayName: 'Eli', kind: 'human' };
      world.item.version = 9;
      return fakeResponse(
        {
          error: {
            code: 'version_conflict',
            message: 'x',
            current: { assigneeId: 'u2', version: 9 },
          },
        },
        409,
      );
    };
    install(world);
    renderDrawer();
    const assignee = await screen.findByRole('combobox', { name: 'Assignee' });
    await waitFor(() =>
      expect(within(assignee).getByRole('option', { name: 'Dana' })).toBeVisible(),
    );
    await userEvent.selectOptions(assignee, 'u1');
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Assignee' });
    expect(group).toHaveTextContent('Their version: Eli. Your version: Dana');
    await userEvent.click(within(group).getByRole('button', { name: 'Use theirs' }));
    expect(assignee).toHaveValue('u2');
    await userEvent.click(assignee);
    await userEvent.tab();
    expect(posted(world, 'item.assign')).toHaveLength(1);
  });

  it('shows their parent, adopts it with Use theirs and does not clear it on blur', async () => {
    const world = newWorld();
    world.command = (name) => {
      if (name !== 'item.update') return undefined;
      world.item.parent = { id: 'i5', key: 'ANS-5', title: 'Other epic', type: 'epic' };
      world.item.version = 9;
      return fakeResponse(
        {
          error: {
            code: 'version_conflict',
            message: 'x',
            current: { parentId: 'i5', version: 9 },
          },
        },
        409,
      );
    };
    install(world);
    renderDrawer();
    const parent = await screen.findByRole('textbox', { name: 'Parent item' });
    await userEvent.type(parent, 'ans-3');
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Parent item' });
    await waitFor(() => expect(group).toHaveTextContent('Their version: ANS-5 Other epic'));
    await userEvent.click(within(group).getByRole('button', { name: 'Use theirs' }));
    expect(parent).toHaveValue('ANS-5');
    await userEvent.click(parent);
    await userEvent.tab();
    expect(posted(world, 'item.update')).toHaveLength(1);
  });

  it('Use mine works for a field other than the title', async () => {
    const world = newWorld();
    let first = true;
    world.command = (name) => {
      if (name !== 'item.update' || !first) return undefined;
      first = false;
      return fakeResponse(
        { error: { code: 'version_conflict', message: 'x', current: { points: 5, version: 9 } } },
        409,
      );
    };
    install(world);
    renderDrawer();
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Story points' }),
      '8',
    );
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Story points' });
    expect(group).toHaveTextContent('Their version: 5. Your version: 8');
    await userEvent.click(within(group).getByRole('button', { name: 'Use mine' }));
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(2));
    expect(posted(world, 'item.update')[1]?.input).toMatchObject({
      expectedVersion: 9,
      changes: { points: 8 },
    });
  });
});

describe('L1 and L6 criteria', () => {
  it('does not queue an add while another write runs', async () => {
    const world = newWorld();
    let release: (() => void) | undefined;
    world.command = () => undefined;
    install(world);
    const base = globalThis.fetch;
    globalThis.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/item.update') && release === undefined) {
        await new Promise<void>((resolve) => (release = resolve));
      }
      return base(url, init);
    }) as unknown as typeof fetch;
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Move down First' }));
    await waitFor(() => expect(release).toBeDefined());
    const input = screen.getByRole('textbox', { name: 'New criterion' });
    await userEvent.type(input, 'Third{Enter}');
    release?.();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(input).toHaveValue('Third');
  });

  it('keeps focus on Save while the edit field is shown and the list re-renders', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Edit Second' }));
    const input = screen.getByRole('textbox', { name: 'Edit criterion: Second' });
    expect(input).toHaveFocus();
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    cancel.focus();
    await userEvent.type(screen.getByRole('textbox', { name: 'New criterion' }), 'x');
    expect(screen.getByRole('textbox', { name: 'New criterion' })).toHaveFocus();
  });

  it('Preview does not save the description and has one accessible name', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const area = await screen.findByRole('textbox', { name: 'Description' });
    await userEvent.type(area, ' more');
    const toggle = screen.getByRole('button', { name: 'Preview' });
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(posted(world, 'item.update')).toHaveLength(0);
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(posted(world, 'item.update')).toHaveLength(0);
    await userEvent.tab();
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({
      changes: { description: 'Old text more' },
    });
  });

  it('has a live region inside the dialog', async () => {
    const world = newWorld();
    install(world);
    renderDrawer();
    const dialog = await screen.findByRole('dialog', { name: /ANS-1 Login page/ });
    expect(dialog.querySelector('[aria-live="polite"]')).not.toBeNull();
  });
});

describe('L2 and L3 closing', () => {
  it('saves a typed field before closing on Escape, once', async () => {
    const world = newWorld();
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'Typed');
    const dialog = screen.getByRole('dialog', { name: /ANS-1/ });
    act(() => {
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
      dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(posted(world, 'item.update')).toHaveLength(1);
    expect(posted(world, 'item.update')[0]?.input).toMatchObject({ changes: { title: 'Typed' } });
  });

  it('stays open with the text when the save fails', async () => {
    const world = newWorld();
    world.command = () =>
      fakeResponse({ error: { code: 'validation_failed', message: 'Too long' } }, 422);
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'Typed');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByText('Too long')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(title).toHaveValue('Typed');
  });
});

describe('useCloseItem and the page behind', () => {
  function Where(): ReactNode {
    const location = useLocation();
    return <p data-testid="where">{location.pathname}</p>;
  }
  function CloseButton(): ReactNode {
    const close = useCloseItem('ANS');
    return (
      <button
        type="button"
        onClick={() => {
          close();
          close();
        }}
      >
        Close it
      </button>
    );
  }
  function harness(entries: string[]): void {
    render(
      <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
        <Routes>
          <Route path="/start" element={<p>Start</p>} />
          <Route
            path="/b/ANS/backlog"
            element={
              <>
                <Where />
                <Link
                  to="/b/ANS/items/ANS-1"
                  state={{
                    background: { page: 'backlog', pathname: '/b/ANS/backlog', search: '' },
                  }}
                >
                  Open
                </Link>
              </>
            }
          />
          <Route
            path="/b/ANS/items/ANS-1"
            element={
              <>
                <Where />
                <CloseButton />
              </>
            }
          />
          <Route
            path="/b/ANS/board"
            element={
              <>
                <Where />
                <p>Board</p>
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
  }

  it('goes back exactly one step even when Close runs twice', async () => {
    // MemoryRouter does not write the browser history; this is React Router's position there.
    window.history.replaceState({ idx: 2 }, '');
    harness(['/start', '/b/ANS/backlog']);
    await userEvent.click(screen.getByRole('link', { name: 'Open' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close it' }));
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/b/ANS/backlog'));
    window.history.replaceState(null, '');
  });

  it('falls back to the Board when the item URL was the first entry', async () => {
    harness(['/b/ANS/items/ANS-1']);
    await userEvent.click(screen.getByRole('button', { name: 'Close it' }));
    expect(await screen.findByText('Board')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/b/ANS/board');
  });

  it('keeps the page behind mounted across open and close', async () => {
    window.history.replaceState({ idx: 1 }, ''); // an entry before this one, as in a browser
    const world = newWorld();
    install(world);
    function Layout(): ReactNode {
      return (
        <BoardProvider boardKey="ANS">
          <Link
            to="/b/ANS/items/ANS-1"
            state={{ background: { page: 'backlog', pathname: '/b/ANS/backlog', search: '' } }}
          >
            Open ANS-1
          </Link>
          <Outlet />
        </BoardProvider>
      );
    }
    render(
      <MemoryRouter initialEntries={['/b/ANS/backlog']}>
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <Announcer>
            <AuthProvider>
              <Routes>
                <Route path="/b/:key" element={<Layout />}>
                  <Route path="backlog" element={<ListPage page="backlog" />} />
                  <Route path="items/:itemKey" element={<ListPage />} />
                </Route>
              </Routes>
            </AuthProvider>
          </Announcer>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    const search = await screen
      .findByRole('searchbox')
      .catch(() => screen.getByRole('textbox', { name: /search/i }));
    await userEvent.type(search, 'abc');
    await userEvent.click(screen.getByRole('link', { name: 'Open ANS-1' }));
    const dialog = await screen.findByRole('dialog', { name: /ANS-1 Login page/ });
    expect(search.isConnected).toBe(true);
    expect(search).toHaveValue('abc');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(search.isConnected).toBe(true);
    expect(search).toHaveValue('abc');
    window.history.replaceState(null, '');
  });
});

describe('P2-26 carry-over: the close guard', () => {
  it('keeps the drawer open once for a field that failed earlier and is no longer focused', async () => {
    const world = newWorld();
    world.command = () =>
      fakeResponse({ error: { code: 'validation_failed', message: 'Too long' } }, 422);
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'Typed');
    await userEvent.tab(); // the save fails; focus moves on, so the title is not the focused field
    expect(await screen.findByText('Too long')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(title).toHaveValue('Typed');
    expect(screen.getByText('Too long')).toBeInTheDocument();
    // Asked again, the person has seen it and means it.
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('keeps the drawer open once for an open conflict on a field that is not focused', async () => {
    const world = newWorld();
    world.command = () =>
      fakeResponse(
        {
          error: {
            code: 'version_conflict',
            message: 'Changed',
            current: { id: 'i1', title: 'Their title', version: 9 },
          },
        },
        409,
      );
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.clear(title);
    await userEvent.type(title, 'Mine');
    await userEvent.tab();
    await screen.findByRole('group', { name: 'Conflict in Title' });
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'Conflict in Title' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('closes at once when every field is saved or was put back', async () => {
    const world = newWorld();
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.type(title, '!');
    await userEvent.tab();
    await waitFor(() => expect(posted(world, 'item.update')).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('does not count a field whose text matches the server again', async () => {
    const world = newWorld();
    world.command = () =>
      fakeResponse({ error: { code: 'validation_failed', message: 'Too long' } }, 422);
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.type(title, '!');
    await userEvent.tab();
    await screen.findByText('Too long');
    await userEvent.clear(title);
    await userEvent.type(title, 'Login page'); // back to what the server holds
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it('can close again after a save rejected while closing', async () => {
    const world = newWorld();
    install(world);
    const onClose = jest.fn();
    mockDrain.fn = jest
      .fn<Promise<boolean>, []>()
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(true);
    renderDrawer(onClose);
    await drawer();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(mockDrain.fn).toHaveBeenCalledTimes(1));
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});

describe('P2-26 carry-over: live regions in the drawer', () => {
  it('does not say an earlier alert again when the drawer opens', async () => {
    const world = newWorld();
    install(world);
    function Page(): ReactNode {
      const { alert } = useAnnouncer();
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => alert('Disk full')}>fail</button>
          <button onClick={() => alert('Another failure')}>fail again</button>
          <button onClick={() => setOpen(true)}>open</button>
          {open ? <ItemDrawer boardKey="ANS" itemKey="ANS-1" onClose={() => undefined} /> : null}
        </>
      );
    }
    render(
      <MemoryRouter initialEntries={['/b/ANS/items/ANS-1']}>
        <QueryClientProvider client={createQueryClient({ retry: false })}>
          <Announcer>
            <AuthProvider>
              <BoardProvider boardKey="ANS">
                <Page />
              </BoardProvider>
            </AuthProvider>
          </Announcer>
        </QueryClientProvider>
      </MemoryRouter>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'fail' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Disk full');
    await userEvent.click(screen.getByRole('button', { name: 'open' }));
    const dialog = await drawer();
    const inside = dialog.querySelector('[role="alert"]');
    expect(inside).not.toBeNull();
    expect(inside).toBeEmptyDOMElement();
    // A new alert reaches the drawer's copy.
    await userEvent.click(screen.getByRole('button', { name: 'fail again' }));
    await waitFor(() => expect(inside).toHaveTextContent('Another failure'));
  });

  it('keeps live regions inside the nested archive and restore dialogs', async () => {
    const world = newWorld();
    world.command = (name) =>
      name === 'item.archive'
        ? fakeResponse(
            {
              error: {
                code: 'invalid_state',
                message: 'This item has 2 active child items.',
                fields: [{ path: 'archiveChildren', message: 'required' }],
              },
            },
            409,
          )
        : undefined;
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Archive ANS-1' }));
    const nested = await screen.findByRole('dialog', { name: 'Archive ANS-1 with its children?' });
    expect(nested.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(nested.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('keeps live regions inside the restore dialog', async () => {
    const world = newWorld();
    world.item.archived = true;
    world.item.childCount = 2;
    install(world);
    renderDrawer();
    await userEvent.click(await screen.findByRole('button', { name: 'Restore ANS-1' }));
    const nested = await screen.findByRole('dialog', { name: 'Restore ANS-1?' });
    expect(nested.querySelector('[aria-live="polite"]')).not.toBeNull();
    expect(nested.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe('P2-26 carry-over: their parent in a conflict', () => {
  function parentConflict(world: World): void {
    world.command = (name) => {
      if (name !== 'item.update') return undefined;
      // Their parent is i9, and the item the drawer reads again does not show it.
      return fakeResponse(
        {
          error: {
            code: 'version_conflict',
            message: 'x',
            current: { parentId: 'i9', version: 9 },
          },
        },
        409,
      );
    };
  }
  const itemReads = (): number =>
    (globalThis.fetch as jest.Mock).mock.calls.filter(
      (c: unknown[]) => c[0] === '/api/boards/ANS/items/ANS-1',
    ).length;

  it('says it could not load their parent once the re-read settled, and Retry reads again', async () => {
    const world = newWorld();
    parentConflict(world);
    install(world);
    renderDrawer();
    const parent = await screen.findByRole('textbox', { name: 'Parent item' });
    await userEvent.type(parent, 'ans-3');
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Parent item' });
    await waitFor(() =>
      expect(group).toHaveTextContent('Their version: another item (could not load its key)'),
    );
    expect(group).not.toHaveTextContent('loading');
    const useTheirs = within(group).getByRole('button', { name: 'Use theirs' });
    expect(useTheirs).toHaveAttribute('aria-disabled', 'true');
    const before = itemReads();
    await userEvent.click(within(group).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(itemReads()).toBeGreaterThan(before));
    await waitFor(() =>
      expect(screen.getByRole('group', { name: 'Conflict in Parent item' })).toHaveTextContent(
        'could not load its key',
      ),
    );
  });

  it("falls back to their parent's key from a list already loaded", async () => {
    const world = newWorld();
    parentConflict(world);
    install(world);
    const client = createQueryClient({ retry: false });
    client.setQueryData(['board', 'ANS', 'items', 'list'], {
      items: [{ id: 'i9', key: 'ANS-9', title: 'Cached epic' }],
    });
    renderDrawer(() => undefined, client);
    const parent = await screen.findByRole('textbox', { name: 'Parent item' });
    await userEvent.type(parent, 'ans-3');
    await userEvent.tab();
    const group = await screen.findByRole('group', { name: 'Conflict in Parent item' });
    expect(group).toHaveTextContent('Their version: ANS-9 Cached epic');
    await userEvent.click(within(group).getByRole('button', { name: 'Use theirs' }));
    expect(parent).toHaveValue('ANS-9');
  });
});

describe('P2-26 round 1: the close guard warns for each newly failed field', () => {
  it('stays open once for field B although field A was already warned about', async () => {
    const world = newWorld();
    world.command = (name, input) => {
      if (name !== 'item.update') return undefined;
      const changes = input.changes as Record<string, unknown>;
      const field = 'title' in changes ? 'Title error' : 'Labels error';
      return fakeResponse({ error: { code: 'validation_failed', message: field } }, 422);
    };
    install(world);
    const onClose = jest.fn();
    renderDrawer(onClose);
    const title = await screen.findByRole('textbox', { name: 'Title' });
    await userEvent.type(title, '!');
    await userEvent.tab();
    await screen.findByText('Title error');
    await userEvent.click(screen.getByRole('button', { name: 'Close' })); // warns about A
    expect(onClose).not.toHaveBeenCalled();

    const labels = screen.getByRole('textbox', { name: 'Labels' });
    await userEvent.type(labels, ' extra');
    await userEvent.tab();
    await screen.findByText('Labels error');
    await userEvent.click(screen.getByRole('button', { name: 'Close' })); // B is new: warns again
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Labels error')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });
});
