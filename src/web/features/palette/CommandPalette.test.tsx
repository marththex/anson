import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router';
import type { ReactNode } from 'react';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider, useAuth } from '../../app/auth.js';
import { errorResponse, stubFetch } from '../wizard/wizardTestKit.js';
import type { Call, Handler } from '../wizard/wizardTestKit.js';
import { Announcer } from '../../components/Announcer.js';
import { CommandPalette } from './CommandPalette.js';
import { OPEN_PALETTE_EVENT } from './events.js';

const A = '/api/boards/ANS';

const VIEW = {
  board: { id: 'b1', key: 'ANS', name: 'Anson', version: 1 },
  columns: [
    { id: 'c1', name: 'To Do', version: 1 },
    { id: 'c2', name: 'In Progress', version: 1 },
    { id: 'c3', name: 'In Review', version: 1 },
    { id: 'c4', name: 'Done', version: 1 },
  ],
  role: 'member',
  membershipRole: 'member',
  sprint: null,
  anson: null,
};

interface Options {
  modelConnected?: boolean;
  role?: string;
  extra?: Record<string, Handler>;
}

function handlers({
  modelConnected = true,
  role = 'member',
  extra = {},
}: Options): Record<string, Handler> {
  return {
    'GET /api/auth/session': () =>
      fakeResponse({ csrfToken: 'tok', user: { id: 'u3', role: 'member' } }),
    'GET /api/boards': () =>
      fakeResponse({
        items: [
          { id: 'b1', key: 'ANS', name: 'Anson', archived: false, role: 'member' },
          { id: 'b2', key: 'DEV', name: 'Dev', archived: false, role: 'member' },
        ],
      }),
    [`GET ${A}`]: () => fakeResponse({ ...VIEW, role }),
    [`GET ${A}/members`]: () =>
      fakeResponse({
        items: [
          { userId: 'u1', username: 'alex', displayName: 'Alex Kim', role: 'member' },
          { userId: 'u2', username: 'alexw', displayName: 'Alexandra Wu', role: 'member' },
          { userId: 'u3', username: 'sam', displayName: 'Sam Lee', role: 'member' },
        ],
      }),
    [`GET ${A}/sprints?state=active,planned&limit=100`]: () =>
      fakeResponse({
        items: [
          { id: 's4', number: 4, name: 'Sprint 4', state: 'active', version: 7 },
          { id: 's5', number: 5, name: 'Sprint 5', state: 'planned', version: 2 },
        ],
      }),
    [`GET ${A}/anson/prompts`]: () => fakeResponse({ prompts: [], modelConnected, paused: false }),
    [`GET ${A}/items/ANS-12`]: () =>
      fakeResponse({ item: { id: 'i12', key: 'ANS-12', version: 3, columnName: 'To Do' } }),
    ...extra,
  };
}

function Where(): ReactNode {
  const location = useLocation();
  const state = location.state as { askAnson?: { text: string } } | null;
  return (
    <p data-testid="where">
      {location.pathname}|{state?.askAnson?.text ?? ''}
    </p>
  );
}

function AuthProbe(): ReactNode {
  const { state } = useAuth();
  return <p>auth:{state.status}</p>;
}

async function mount(options: Options = {}): Promise<{ calls: Call[]; opener: HTMLElement }> {
  const calls = stubFetch(handlers(options));
  render(
    <MemoryRouter initialEntries={['/b/ANS/board']}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <AuthProvider>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent(OPEN_PALETTE_EVENT))}
            >
              Search box
            </button>
            <CommandPalette />
            <Where />
            <AuthProbe />
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await screen.findByText('auth:signed-in');
  return { calls, opener: screen.getByRole('button', { name: 'Search box' }) };
}

const box = () => screen.getByRole('combobox');
const where = () => screen.getByTestId('where').textContent;
const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
const optionNames = () => screen.getAllByRole('option').map((o) => o.textContent);

/** Opens with a keyboard shortcut and waits for the board data the grammar needs. */
async function openAndType(user: ReturnType<typeof userEvent.setup>, text: string): Promise<void> {
  await user.keyboard('{Control>}k{/Control}');
  await screen.findByRole('combobox');
  await waitFor(() =>
    expect(screen.getByRole('listbox', { name: 'Results' })).toHaveAttribute('aria-busy', 'false'),
  );
  await user.type(box(), text);
}

/** The polite live region: announcements are coalesced for 2 s, so wait on it. */
const polite = () => document.querySelector<HTMLElement>('[aria-live="polite"]');

beforeEach(() => {
  window.localStorage.clear();
});

describe('CommandPalette: opening and closing (REQ-CHAT-03#1)', () => {
  it('opens with Ctrl+K, as a modal dialog with a combobox and a results listbox', async () => {
    const user = userEvent.setup();
    await mount();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.keyboard('{Control>}k{/Control}');
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(box()).toHaveFocus();
    expect(box().getAttribute('aria-controls')).toBe(
      screen.getByRole('listbox', { name: 'Results' }).id,
    );
    expect(box()).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens with Meta+K', async () => {
    const user = userEvent.setup();
    await mount();
    await user.keyboard('{Meta>}k{/Meta}');
    expect(await screen.findByRole('combobox')).toBeInTheDocument();
  });

  it('opens from the top bar box event and Escape gives focus back to it', async () => {
    const user = userEvent.setup();
    const { opener } = await mount();
    await user.click(opener);
    expect(await screen.findByRole('combobox')).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });
});

describe('CommandPalette: results (REQ-CHAT-03#2)', () => {
  it('shows Go to, Commands and Ask Anson groups, arrow keys move the active row', async () => {
    const user = userEvent.setup();
    await mount();
    await openAndType(user, 'go to back');
    const list = screen.getByRole('listbox', { name: 'Results' });
    expect(
      within(list)
        .getAllByRole('group')
        .map((g) => g.getAttribute('aria-labelledby')),
    ).toHaveLength(3);
    expect(
      within(list).getByText('Go to', { selector: '[role="presentation"]' }),
    ).toBeInTheDocument();
    expect(within(list).getByText('Commands')).toBeInTheDocument();
    expect(within(list).getByText('Ask Anson')).toBeInTheDocument();
    expect(optionNames()).toEqual(['Backlog Page', 'Go to Backlog.', 'Ask Anson: go to back']);
    // The command row is where Enter goes first.
    const active = () => document.getElementById(box().getAttribute('aria-activedescendant') ?? '');
    expect(active()).toHaveTextContent('Go to Backlog.');
    await user.keyboard('{ArrowDown}');
    expect(active()).toHaveTextContent('Ask Anson: go to back');
    expect(active()).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}');
    expect(active()).toHaveTextContent('Backlog');
    await user.keyboard('{ArrowUp}');
    expect(active()).toHaveTextContent('Ask Anson');
  });

  it('a go to command navigates on Enter and says so in the live region', async () => {
    const user = userEvent.setup();
    await mount();
    await openAndType(user, 'go to backlog');
    expect(box()).toHaveAccessibleDescription('Go to Backlog.');
    await user.keyboard('{Enter}');
    expect(where()).toBe('/b/ANS/backlog|');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(polite()).toHaveTextContent('Went to Backlog.'), { timeout: 4000 });
  });

  it('lists items for a key prefix and opens the one chosen', async () => {
    const user = userEvent.setup();
    await mount({
      extra: {
        [`GET ${A}/items?q=ANS-1&limit=6`]: () =>
          fakeResponse({
            items: [
              { key: 'ANS-1', title: 'First' },
              { key: 'ANS-12', title: 'Twelfth' },
            ],
          }),
      },
    });
    await openAndType(user, 'ANS-1');
    expect(await screen.findByText('ANS-12 Twelfth')).toBeInTheDocument();
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}');
    await user.keyboard('{Enter}');
    expect(where()).toMatch(/^\/b\/ANS\/items\/ANS-1/);
  });

  it('ignores a search answer that arrives after a newer keystroke', async () => {
    const user = userEvent.setup();
    const late: { resolve?: (r: Response) => void } = {};
    const signals: (AbortSignal | undefined)[] = [];
    await mount({
      extra: {
        [`GET ${A}/items?q=ANS-1&limit=6`]: (call) => {
          signals.push(call.signal);
          return new Promise<Response>((resolve) => {
            late.resolve = resolve;
          });
        },
        [`GET ${A}/items?q=ANS-12&limit=6`]: () =>
          fakeResponse({ items: [{ key: 'ANS-12', title: 'Twelfth' }] }),
      },
    });
    await openAndType(user, 'ANS-1');
    await waitFor(() => expect(signals).toHaveLength(1));
    await user.type(box(), '2');
    expect(await screen.findByText('ANS-12 Twelfth')).toBeInTheDocument();
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => {
      late.resolve?.(fakeResponse({ items: [{ key: 'ANS-1', title: 'Stale first' }] }));
      // Let the answer (and anything it would set) run before looking.
      await new Promise<void>((done) => setTimeout(done, 0));
    });
    expect(screen.queryByText('ANS-1 Stale first')).not.toBeInTheDocument();
    expect(screen.getByText('ANS-12 Twelfth')).toBeInTheDocument();
  });
});

describe('CommandPalette: direct commands (REQ-CHAT-04)', () => {
  it('previews exactly what Enter does, runs it as the person, then toasts and announces', async () => {
    const user = userEvent.setup();
    const { calls } = await mount({
      extra: {
        [`POST ${A}/commands/item.move`]: () => fakeResponse({ status: 'applied', value: {} }),
      },
    });
    await openAndType(user, 'move ans-12 to in rev');
    expect(box()).toHaveAccessibleDescription('Move ANS-12 to In Review.');
    expect(posts(calls)).toHaveLength(0);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(posts(calls)).toEqual([
      expect.objectContaining({
        url: `${A}/commands/item.move`,
        body: { input: { itemId: 'i12', expectedVersion: 3, columnId: 'c3' } },
      }),
    ]);
    expect(screen.getByText('ANS-12 moved to In Review.')).toBeInTheDocument();
    await waitFor(() => expect(polite()).toHaveTextContent('ANS-12 moved to In Review.'), {
      timeout: 4000,
    });
    // Direct commands never go through Anson.
    expect(calls.some((c) => c.url.includes('/anson/conversations'))).toBe(false);
  });

  it.each([
    ['assign ANS-12 to @sam', 'item.assign', { assigneeId: 'u3' }, 'ANS-12 assigned to Sam Lee.'],
    ['points ANS-12 5', 'item.update', { changes: { points: 5 } }, 'ANS-12 set to 5 points.'],
    [
      'comment ANS-12 Looks "good"',
      'comment.add',
      { body: 'Looks "good"' },
      'Comment added to ANS-12.',
    ],
  ])('%s', async (typed, command, input, message) => {
    const user = userEvent.setup();
    const { calls } = await mount({
      extra: {
        [`POST ${A}/commands/${command}`]: () => fakeResponse({ status: 'applied', value: {} }),
      },
    });
    await openAndType(user, typed);
    await user.keyboard('{Enter}');
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(posts(calls)[0]?.body).toMatchObject({ input: { itemId: 'i12', ...input } });
  });

  it('create task, start sprint, complete sprint and pause anson send their commands', async () => {
    const user = userEvent.setup();
    const ok = () => fakeResponse({ status: 'applied', value: { key: 'ANS-31' } });
    const { calls } = await mount({
      extra: {
        [`POST ${A}/commands/item.create`]: ok,
        [`POST ${A}/commands/sprint.start`]: ok,
        [`POST ${A}/commands/sprint.complete`]: ok,
        [`POST ${A}/commands/anson.pause`]: ok,
      },
    });
    await openAndType(user, 'create task Fix login');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Task ANS-31 created.')).toBeInTheDocument();
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox'), 'start sprint');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Sprint 5 started.')).toBeInTheDocument();
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox'), 'complete sprint');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Sprint 4 completed.')).toBeInTheDocument();
    await user.keyboard('{Control>}k{/Control}');
    await user.type(await screen.findByRole('combobox'), 'pause anson');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('Anson is paused.')).toBeInTheDocument();
    expect(posts(calls).map((c) => [c.url.replace(`${A}/commands/`, ''), c.body])).toEqual([
      ['item.create', { input: { type: 'task', title: 'Fix login' } }],
      ['sprint.start', { input: { sprintId: 's5', expectedVersion: 2 } }],
      [
        'sprint.complete',
        { input: { sprintId: 's4', expectedVersion: 7, defaultCarryOver: 'next_sprint' } },
      ],
      ['anson.pause', { input: {} }],
    ]);
  });

  it('an ambiguous column shows choices and runs nothing; a choice fills the box', async () => {
    const user = userEvent.setup();
    const { calls } = await mount();
    await openAndType(user, 'move ANS-12 to in');
    expect(optionNames()).toEqual(
      expect.arrayContaining(['In Progress Pick one', 'In Review Pick one']),
    );
    expect(box()).toHaveAccessibleDescription(/matches more than one column/);
    await user.keyboard('{Enter}');
    expect(posts(calls)).toHaveLength(0);
    expect(box()).toHaveValue('move ANS-12 to In Progress');
    expect(box()).toHaveAccessibleDescription('Move ANS-12 to In Progress.');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('an invalid command explains itself and Enter does nothing', async () => {
    const user = userEvent.setup();
    const { calls } = await mount();
    await openAndType(user, 'points ANS-12 4');
    expect(box()).toHaveAccessibleDescription(/“4” is not a points value/);
    await user.keyboard('{Enter}');
    expect(posts(calls)).toHaveLength(0);
    expect(calls.some((c) => c.url.includes('/anson/conversations'))).toBe(false);
    expect(where()).toBe('/b/ANS/board|');
  });

  it.each([
    ['forbidden', 403, 'You do not have permission to move ANS-12 to Done. Nothing was changed.'],
    [
      'version_conflict',
      409,
      'ANS-12 was changed by someone else, so nothing was changed. Run the command again.',
    ],
  ])('shows a %s error clearly and keeps the box open', async (code, status, message) => {
    const user = userEvent.setup();
    await mount({
      extra: { [`POST ${A}/commands/item.move`]: () => errorResponse(code, status) },
    });
    await openAndType(user, 'move ANS-12 to done');
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText(message, { selector: 'p' })).not.toHaveAttribute('role');
    // Announced once: one alert region in the dialog, and it holds the message.
    await waitFor(() => expect(within(dialog).getByRole('alert')).toHaveTextContent(message));
    expect(screen.getAllByText(message).length).toBeGreaterThan(1);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('shows not found when the item is gone', async () => {
    const user = userEvent.setup();
    const { calls } = await mount({
      extra: { [`GET ${A}/items/ANS-12`]: () => errorResponse('not_found', 404) },
    });
    await openAndType(user, 'points ANS-12 3');
    await user.keyboard('{Enter}');
    expect(
      await within(screen.getByRole('dialog')).findByText(
        'ANS-12 was not found. Nothing was changed.',
        {
          selector: 'p',
        },
      ),
    ).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('CommandPalette: Ask Anson (REQ-CHAT-03#3, REQ-CHAT-06)', () => {
  it('free text goes to Home with the text queued for the chat', async () => {
    const user = userEvent.setup();
    const { calls } = await mount();
    await openAndType(user, "what's blocked this week?");
    expect(box()).toHaveAccessibleDescription("Send this to Anson: “what's blocked this week?”");
    await user.keyboard('{Enter}');
    expect(where()).toBe("/b/ANS|what's blocked this week?");
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    // The palette itself sends nothing; Home does, through the chat.
    expect(posts(calls)).toHaveLength(0);
  });

  it('with no model Ask Anson is disabled and everything else still works', async () => {
    const user = userEvent.setup();
    const { calls } = await mount({
      modelConnected: false,
      extra: {
        [`POST ${A}/commands/item.update`]: () => fakeResponse({ status: 'applied', value: {} }),
      },
    });
    await openAndType(user, 'how are we doing');
    const ask = screen.getByRole('option', { name: /Ask Anson/ });
    expect(ask).toHaveAttribute('aria-disabled', 'true');
    expect(ask).toHaveTextContent('Anson is off: no model is connected');
    expect(screen.getByText(/Anson is off: no model is connected\./)).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(where()).toBe('/b/ANS/board|');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    // A direct command runs without a model.
    await user.clear(box());
    await user.type(box(), 'points ANS-12 8');
    await user.keyboard('{Enter}');
    expect(await screen.findByText('ANS-12 set to 8 points.')).toBeInTheDocument();
    expect(posts(calls)).toHaveLength(1);
  });
});

describe('CommandPalette: review fixes', () => {
  it('Escape after Ctrl+K gives focus back to what had it', async () => {
    const user = userEvent.setup();
    const { opener } = await mount();
    opener.focus();
    await user.keyboard('{Control>}k{/Control}');
    await screen.findByRole('combobox');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it('limits what can be typed', async () => {
    const user = userEvent.setup();
    await mount();
    await openAndType(user, 'x');
    expect(box()).toHaveAttribute('maxlength', '8000');
  });

  it('a Viewer sees a write command marked as not allowed and Enter does nothing', async () => {
    const user = userEvent.setup();
    const { calls } = await mount({ role: 'viewer' });
    await openAndType(user, 'points ANS-12 5');
    expect(box()).toHaveAccessibleDescription(
      "You can't do this as a Viewer, so nothing will happen: Set ANS-12 to 5 points.",
    );
    await user.keyboard('{Enter}');
    expect(posts(calls)).toHaveLength(0);
    expect(calls.some((c) => c.url.includes('/items/ANS-12'))).toBe(false);
    // Navigation is still open to a Viewer.
    await user.clear(box());
    await user.type(box(), 'go to backlog');
    await user.keyboard('{Enter}');
    expect(where()).toBe('/b/ANS/backlog|');
  });

  it('start sprint on an empty sprint says what to do, not the server wording', async () => {
    const user = userEvent.setup();
    await mount({
      extra: {
        [`POST ${A}/commands/sprint.start`]: () =>
          fakeResponse(
            { error: { code: 'validation_failed', message: 'Set allowEmpty to start anyway.' } },
            422,
          ),
      },
    });
    await openAndType(user, 'start sprint');
    await user.keyboard('{Enter}');
    expect(
      await within(screen.getByRole('dialog')).findByText(
        'Sprint 5 has no items, so it was not started. Add items to it first.',
        { selector: 'p' },
      ),
    ).toBeInTheDocument();
  });

  it('complete sprint to backlog sends that carry-over', async () => {
    const user = userEvent.setup();
    const { calls } = await mount({
      extra: {
        [`POST ${A}/commands/sprint.complete`]: () =>
          fakeResponse({ status: 'applied', value: {} }),
      },
    });
    await openAndType(user, 'complete sprint to backlog');
    await user.keyboard('{Enter}');
    await screen.findByText('Sprint 4 completed.');
    expect(posts(calls)[0]?.body).toMatchObject({ input: { defaultCarryOver: 'backlog' } });
  });

  it('typing quickly searches once, after a pause; a sentence searches nothing', async () => {
    const user = userEvent.setup();
    const { calls } = await mount({
      extra: { [`GET ${A}/items?q=login+bu&limit=6`]: () => fakeResponse({ items: [] }) },
    });
    const searches = () => calls.filter((c) => c.url.startsWith(`${A}/items?q=`));
    await openAndType(user, 'login bu');
    expect(searches()).toHaveLength(0);
    await waitFor(() => expect(searches()).toHaveLength(1));
    expect(searches()[0]?.url).toBe(`${A}/items?q=login+bu&limit=6`);
  });

  it('a sentence searches nothing, even after the typing delay (fake timers)', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] });
    try {
      const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      const { calls } = await mount();
      await openAndType(user, 'what is blocked this week and why');
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1000);
      });
      expect(calls.filter((c) => c.url.startsWith(`${A}/items?q=`))).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });
});
