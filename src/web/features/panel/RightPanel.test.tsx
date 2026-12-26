import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fakeResponse } from '../../api/fakeResponse.js';
import { FakeEventSource } from '../live/streamFakes.js';
import { flush } from '../wizard/wizardTestKit.js';
import type { Call } from '../wizard/wizardTestKit.js';
import {
  ACTIVITY,
  BASE,
  NOTICES,
  PENDING,
  SUGGESTIONS,
  applied,
  command,
  commandCalls,
  failure,
  mockMedia,
  mountPanel,
  proposal,
  run,
  runEvent,
  suggestion,
  world,
} from './panelTestKit.js';
import type { World } from './panelTestKit.js';

const originalSource = globalThis.EventSource;
let media: ReturnType<typeof mockMedia>;

beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
  media = mockMedia(true);
});
afterEach(() => {
  globalThis.EventSource = originalSource;
  media.restore();
});

const count = (calls: Call[], method: string, url: string): number =>
  calls.filter((c) => c.method === method && c.url === url).length;
const getCount = (calls: Call[], key: string): number => {
  const [method, ...rest] = key.split(' ');
  return count(calls, method ?? 'GET', rest.join(' '));
};

/** A board event from another person, as the stream sends it. */
function emit(type: string, id = 1): void {
  const source = FakeEventSource.instances[0];
  if (source === undefined) throw new Error('the stream is not open');
  act(() =>
    source.emit('board', {
      id,
      type,
      entityType: type.split('.')[0],
      entityId: 'e1',
      itemId: null,
      entityVersion: 1,
      actorType: 'anson',
      actorId: null,
    }),
  );
}

const needs = () => screen.getByRole('region', { name: /^Needs you/ });
const did = () => screen.getByRole('region', { name: 'What Anson did' });

describe('Needs you: proposals (REQ-UI-02, REQ-AUTO-06)', () => {
  it('lists pending proposals as cards, oldest first, and says so when there are none', async () => {
    const w = world({
      proposals: [proposal({ summary: 'First' }), proposal({ summary: 'Second' })],
    });
    mountPanel(w);
    const list = await screen.findByRole('list', { name: 'Proposals' });
    expect(
      within(list)
        .getAllByRole('heading', { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(['First', 'Second']);
    expect(screen.getByRole('heading', { name: 'Needs you (2)' })).toBeInTheDocument();
  });

  it('shows the empty state', async () => {
    mountPanel(world());
    expect(await screen.findByText('Nothing needs you right now.')).toBeInTheDocument();
  });

  it('pages with the keyset cursor: Show more proposals asks for the next page only', async () => {
    const a = proposal({ summary: 'Page one' });
    const b = proposal({ summary: 'Page two' });
    const { calls } = mountPanel(world(), {
      [PENDING]: () => fakeResponse({ items: [a], nextCursor: 'cur1' }),
      [`${PENDING}&cursor=cur1`]: () => fakeResponse({ items: [b], nextCursor: null }),
    });
    expect(await screen.findByRole('heading', { name: 'Page one' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Needs you (1+)' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Show more proposals' }));
    expect(await screen.findByRole('heading', { name: 'Page two' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more proposals' })).not.toBeInTheDocument();
    expect(getCount(calls, `${PENDING}&cursor=cur1`)).toBe(1);
  });

  it('reads the list again after a decision and drops the decided card', async () => {
    const a = proposal({ summary: 'Alpha' });
    const b = proposal({ summary: 'Beta' });
    const w = world({ proposals: [a, b] });
    const { calls } = mountPanel(w, {
      [command('proposal.reject')]: () => {
        w.proposals = [b];
        return applied();
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Reject: Alpha' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Alpha' })).not.toBeInTheDocument(),
    );
    expect(screen.getByRole('heading', { name: 'Beta' })).toBeInTheDocument();
    expect(screen.getByText('Rejected.')).toBeInTheDocument();
    expect(getCount(calls, PENDING)).toBe(2);
    // Focus moves to the heading, never to <body>, when the card goes.
    expect(screen.getByRole('heading', { name: /^Needs you/ })).toHaveFocus();
  });
});

describe('Needs you: batch (REQ-AUTO-08)', () => {
  const three = () => [
    proposal({ summary: 'Alpha' }),
    proposal({ summary: 'Beta' }),
    proposal({ summary: 'Gamma' }),
  ];

  it('accepts the selection and shows each proposal its own result', async () => {
    const [a, b, c] = three();
    if (a === undefined || b === undefined || c === undefined) throw new Error('fixture');
    const w = world({ proposals: [a, b, c] });
    const { calls } = mountPanel(w, {
      [`POST ${BASE}/proposals/accept-batch`]: () => {
        w.proposals = [b, c];
        return fakeResponse({
          results: [
            { proposalId: a.id, status: 'accepted', eventIds: [1] },
            {
              proposalId: b.id,
              status: 'conflict',
              error: { code: 'version_conflict', message: 'x' },
            },
            {
              proposalId: c.id,
              status: 'failure',
              error: { code: 'invalid_state', message: 'x' },
            },
          ],
        });
      },
    });
    await screen.findByRole('heading', { name: 'Gamma' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    expect(screen.getByRole('button', { name: 'Accept selected (3)' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Accept selected (3)' }));

    expect(
      await screen.findByText('Accepted 1 of 3. 2 could not be accepted.'),
    ).toBeInTheDocument();
    const post = calls.find((c) => c.url.endsWith('/accept-batch'));
    expect(post?.body).toEqual({ input: { proposalIds: [a.id, b.id, c.id] } });
    const results = within(
      screen.getByRole('heading', { name: 'Last batch' }).parentElement as HTMLElement,
    );
    expect(results.getByText('Alpha: Accepted')).toBeInTheDocument();
    expect(
      results.getByText(/Beta: Not accepted\. It changed since it was proposed/),
    ).toBeInTheDocument();
    expect(results.getByText(/Gamma: Not done\. It can no longer be applied/)).toBeInTheDocument();
    // The two that stayed pending carry their result on their own card, and stay selected.
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Alpha' })).not.toBeInTheDocument(),
    );
    const list = screen.getByRole('list', { name: 'Proposals' });
    expect(
      within(list).getByText(/^Not accepted: It changed since it was proposed/),
    ).toBeInTheDocument();
    expect(within(list).getByText(/^Not done: It can no longer be applied/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reject selected (2)' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss results' }));
    expect(screen.queryByRole('heading', { name: 'Last batch' })).not.toBeInTheDocument();
  });

  it('rejects the selection with one reason', async () => {
    const [a, b, c] = three();
    if (a === undefined || b === undefined || c === undefined) throw new Error('fixture');
    const w = world({ proposals: [a, b, c] });
    const { calls } = mountPanel(w, {
      [`POST ${BASE}/proposals/reject-batch`]: () => {
        w.proposals = [c];
        return fakeResponse({
          results: [
            { proposalId: a.id, status: 'rejected' },
            { proposalId: b.id, status: 'rejected' },
          ],
        });
      },
    });
    await screen.findByRole('heading', { name: 'Gamma' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select: Alpha' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select: Beta' }));
    await userEvent.type(
      screen.getAllByRole('textbox', { name: 'Reason for rejecting (optional)' })[0] as HTMLElement,
      'Out of scope',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Reject selected (2)' }));
    expect(await screen.findByText('Rejected 2 of 2.')).toBeInTheDocument();
    expect(calls.find((c) => c.url.endsWith('/reject-batch'))?.body).toEqual({
      input: { proposalIds: [a.id, b.id], reason: 'Out of scope' },
    });
    await waitFor(() =>
      expect(screen.queryByRole('heading', { name: 'Alpha' })).not.toBeInTheDocument(),
    );
  });

  it('says why a whole batch failed', async () => {
    const w = world({ proposals: three() });
    mountPanel(w, {
      [`POST ${BASE}/proposals/accept-batch`]: () => failure('forbidden', 403),
    });
    await screen.findByRole('heading', { name: 'Gamma' });
    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all' }));
    await userEvent.click(screen.getByRole('button', { name: 'Accept selected (3)' }));
    expect(await within(needs()).findByRole('alert')).toHaveTextContent(
      'You can read this board but not change it.',
    );
  });

  it('has no batch bar for a single proposal, and no selection for a Viewer', async () => {
    mountPanel(world({ proposals: [proposal({ summary: 'Only' })] }));
    await screen.findByRole('heading', { name: 'Only' });
    expect(
      screen.queryByRole('group', { name: 'Decide several proposals' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});

describe('Needs you: suggestions and notices (REQ-AUTO-11, P3-19 carry-over)', () => {
  it('shows an Owner the open suggestions, and Accept sets the level through suggestion.decide', async () => {
    const s = suggestion({ actionType: 'edit_text', stats: { window: 50, approved: 49 } });
    const w = world({ role: 'owner', suggestions: [s] });
    const { calls } = mountPanel(w, {
      [command('suggestion.decide')]: () => {
        w.suggestions = [];
        return applied();
      },
    });
    const card = await screen.findByRole('heading', { name: 'Let Anson edit text on its own?' });
    expect(card.parentElement).toHaveTextContent(
      "You approved 49 of Anson's last 50 proposals to edit text.",
    );
    await userEvent.click(screen.getByRole('button', { name: 'Accept suggestion: edit text' }));
    expect(commandCalls(calls, 'suggestion.decide')[0]?.body).toEqual({
      input: { suggestionId: s.id, accept: true },
    });
    await waitFor(() => expect(screen.queryByText(/Let Anson edit text/)).not.toBeInTheDocument());
    expect(screen.getByText('Anson may now edit text on its own.')).toBeInTheDocument();
  });

  it('Dismiss sends accept false and says the 30 days', async () => {
    const s = suggestion();
    const w = world({ role: 'owner', suggestions: [s] });
    const { calls } = mountPanel(w, {
      [command('suggestion.decide')]: () => {
        w.suggestions = [];
        return applied();
      },
    });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Dismiss suggestion: edit text' }),
    );
    expect(commandCalls(calls, 'suggestion.decide')[0]?.body).toEqual({
      input: { suggestionId: s.id, accept: false },
    });
    expect(
      await screen.findByText('Dismissed. Anson will not suggest this again for 30 days.'),
    ).toBeInTheDocument();
  });

  it('shows why a suggestion could not be decided', async () => {
    const w = world({ role: 'owner', suggestions: [suggestion()] });
    mountPanel(w, { [command('suggestion.decide')]: () => failure('invalid_state', 409) });
    await userEvent.click(await screen.findByRole('button', { name: /^Accept suggestion/ }));
    expect(await within(needs()).findByRole('alert')).toHaveTextContent('invalid_state message');
  });

  it('never asks a Member or a Viewer for suggestions', async () => {
    for (const role of ['member', 'viewer'] as const) {
      const { calls, unmount } = mountPanel(world({ role, suggestions: [suggestion()] }));
      await screen.findByText('Nothing needs you right now.');
      expect(getCount(calls, SUGGESTIONS)).toBe(0);
      expect(screen.queryByText(/Let Anson/)).not.toBeInTheDocument();
      unmount();
    }
  });

  it('reads suggestions again after any proposal decision', async () => {
    const a = proposal({ summary: 'Alpha' });
    const w = world({ role: 'owner', proposals: [a] });
    const { calls } = mountPanel(w, {
      [command('proposal.accept')]: () => {
        w.proposals = [];
        w.suggestions = [suggestion({ actionType: 'draft_story' })];
        return applied({ applied: ['title'] });
      },
    });
    await screen.findByRole('heading', { name: 'Alpha' });
    await waitFor(() => expect(getCount(calls, SUGGESTIONS)).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: 'Accept: Alpha' }));
    // The accept earned a suggestion; no live event says so, the panel reads it again.
    expect(await screen.findByText('Let Anson draft story on its own?')).toBeInTheDocument();
    expect(getCount(calls, SUGGESTIONS)).toBe(2);
  });

  it('reads suggestions again when the window gets focus, and stops listening after unmount', async () => {
    const w = world({ role: 'owner' });
    const { calls, unmount } = mountPanel(w);
    await screen.findByText('Nothing needs you right now.');
    await waitFor(() => expect(getCount(calls, SUGGESTIONS)).toBe(1));
    w.suggestions = [suggestion({ actionType: 'move_item' })];
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(await screen.findByText('Let Anson move item on its own?')).toBeInTheDocument();
    expect(getCount(calls, SUGGESTIONS)).toBe(2);
    unmount();
    window.dispatchEvent(new Event('focus'));
    await flush();
    expect(getCount(calls, SUGGESTIONS)).toBe(2);
  });

  it('lists the notices the server sends', async () => {
    mountPanel(world({ notices: [{ id: 'n1', summary: 'Budget is nearly used' }] }));
    const list = await screen.findByRole('list', { name: 'Notices' });
    expect(within(list).getByText('Budget is nearly used')).toBeInTheDocument();
    expect(screen.queryByText('Nothing needs you right now.')).not.toBeInTheDocument();
  });
});

describe('Needs you: live announcements (REQ-UI-02, design 16.7)', () => {
  it('announces new proposals by count only, never the first load or a page loaded on request', async () => {
    const first = proposal({ summary: 'Secret title one' });
    const w = world({ proposals: [first] });
    mountPanel(w);
    await screen.findByRole('heading', { name: 'Secret title one' });
    // Nothing is announced for what was there when the panel opened.
    expect(screen.queryByText(/new proposals? needs? you/)).not.toBeInTheDocument();
    w.proposals = [
      first,
      proposal({ summary: 'Secret title two' }),
      proposal({ summary: 'Secret title three' }),
    ];
    emit('proposal.created');
    await screen.findByRole('heading', { name: 'Secret title three' });
    const line = await screen.findByText('2 new proposals need you', {}, { timeout: 4000 });
    // Ids and counts only: no proposal text in the live region.
    expect(line.parentElement).not.toHaveTextContent('Secret');
  });

  it('announces a single new proposal in the singular', async () => {
    const w = world({ proposals: [proposal({ summary: 'One' })] });
    mountPanel(w);
    await screen.findByRole('heading', { name: 'One' });
    w.proposals = [...w.proposals, proposal({ summary: 'Two' })];
    emit('proposal.created');
    await screen.findByText('1 new proposal needs you', {}, { timeout: 4000 });
  });
});

describe('Needs you: announcements with several pages', () => {
  it('does not announce a proposal that only slid into the first page after a decision', async () => {
    // 21 pending: page one holds 20 and a cursor. Deciding one leaves 20, all on one page.
    const all = Array.from({ length: 21 }, (_, i) => proposal({ summary: `P${i + 1}` }));
    const w = world({ proposals: all });
    let paged = true;
    mountPanel(w, {
      [PENDING]: () =>
        paged
          ? fakeResponse({ items: all.slice(0, 20), nextCursor: 'c1' })
          : fakeResponse({ items: w.proposals, nextCursor: null }),
      [command('proposal.reject')]: () => {
        paged = false;
        w.proposals = all.slice(1);
        return applied();
      },
    });
    await screen.findByRole('heading', { name: 'P20' });
    expect(screen.getByRole('heading', { name: 'Needs you (20+)' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Reject: P1' }));
    await userEvent.click(screen.getByRole('button', { name: 'Confirm reject' }));
    await screen.findByRole('heading', { name: 'P21' });
    // A genuinely new proposal is the control: its line must be the only one announced.
    const fresh = proposal({ summary: 'Truly new' });
    w.proposals = [...all.slice(1), fresh];
    emit('proposal.created');
    await screen.findByRole('heading', { name: 'Truly new' });
    const line = await screen.findByText(/new proposals? needs? you/, {}, { timeout: 4000 });
    expect(line).toHaveTextContent('1 new proposal needs you');
    expect(screen.getAllByText(/new proposals? needs? you/)).toHaveLength(1);
  });
});

describe('Needs you: Viewer and stale reads', () => {
  it('gives a Viewer the cards without any action, and no reason that the server blanked', async () => {
    mountPanel(
      world({
        role: 'viewer',
        proposals: [
          proposal({ summary: 'Remember a note', commandName: 'memory.add', reason: '' }),
        ],
        runs: [run({ events: [runEvent({ undoable: true })] })],
      }),
    );
    await screen.findByRole('heading', { name: 'Remember a note' });
    await screen.findByText('Tidy the backlog');
    expect(
      screen.queryByRole('button', { name: /Accept|Reject|Edit|Undo|Overwrite/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/^Why:/)).not.toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('ignores an older response that arrives after a newer one', async () => {
    const old = proposal({ summary: 'Old answer' });
    const fresh = proposal({ summary: 'Fresh answer' });
    let release: (r: Response) => void = () => undefined;
    let n = 0;
    mountPanel(world(), {
      [PENDING]: () => {
        n += 1;
        if (n === 1) return fakeResponse({ items: [], nextCursor: null });
        if (n === 2) {
          return new Promise<Response>((resolve) => {
            release = resolve;
          });
        }
        return fakeResponse({ items: [fresh], nextCursor: null });
      },
    });
    await screen.findByText('Nothing needs you right now.');
    emit('proposal.created', 1); // the second read starts and hangs
    await waitFor(() => expect(n).toBe(2));
    emit('proposal.created', 2); // the third read supersedes it and answers at once
    expect(await screen.findByRole('heading', { name: 'Fresh answer' })).toBeInTheDocument();
    await act(async () => {
      release(fakeResponse({ items: [old], nextCursor: null }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole('heading', { name: 'Fresh answer' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Old answer' })).not.toBeInTheDocument();
  });
});

describe('What Anson did: keyboard focus stays on the run (P3-34 review)', () => {
  const title = () => screen.getByRole('heading', { name: 'Tidy the backlog' });

  it('moves focus to the run title when a single Undo button goes away', async () => {
    const e = runEvent();
    const other = runEvent({ type: 'item.moved' });
    const r = run({ events: [e, other] });
    const w = world({ runs: [r] });
    mountPanel(w, {
      [command('undo.event')]: () => {
        w.runs = [run({ ...r, events: [{ ...e, undone: true }, other], undoneCount: 1 })];
        return applied();
      },
    });
    const button = await screen.findByRole('button', { name: /^Undo: Updated title/ });
    button.focus();
    await userEvent.keyboard('{Enter}');
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /^Undo: Updated title/ }),
      ).not.toBeInTheDocument(),
    );
    expect(title()).toHaveFocus();
  });

  it('moves focus to the run title after Undo run succeeds', async () => {
    const e = runEvent();
    const r = run({ events: [e] });
    const w = world({ runs: [r] });
    mountPanel(w, {
      [command('undo.run')]: () => {
        w.runs = [
          run({
            ...r,
            events: [{ ...e, undone: true }],
            undoneCount: 1,
            undoable: false,
            undone: true,
          }),
        ];
        return applied({ undoneEventIds: [e.id], skipped: [], skippedEvents: [] });
      },
    });
    const button = await screen.findByRole('button', { name: 'Undo run' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByText('Undid 1 change.');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Undo run' })).not.toBeInTheDocument(),
    );
    expect(title()).toHaveFocus();
  });

  it('moves focus to the run title when an undo_conflict replaces the button', async () => {
    mountPanel(world({ runs: [run({ events: [runEvent()] })] }), {
      [command('undo.run')]: () => failure('undo_conflict', 409, { fields: [] }),
    });
    const button = await screen.findByRole('button', { name: 'Undo run' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('region', { name: 'This run cannot be undone' });
    expect(screen.queryByRole('button', { name: 'Undo run' })).not.toBeInTheDocument();
    expect(title()).toHaveFocus();
  });
});

describe('What Anson did: runs, undo (REQ-AUTO-05, REQ-CMD-07)', () => {
  it('shows each run with its changes, reasons and times', async () => {
    const e1 = runEvent({ reason: 'The title was vague', changedFields: ['title'] });
    const e2 = runEvent({
      type: 'item.moved',
      itemKey: 'OPS-2',
      reason: 'It was finished',
      changedFields: ['columnId'],
      approvedBy: 'u1',
    });
    mountPanel(world({ runs: [run({ events: [e2, e1] })] }));
    const card = await screen.findByRole('heading', { name: 'Tidy the backlog' });
    const article = card.closest('li') as HTMLElement;
    expect(article).toHaveTextContent('2 changes');
    expect(article).toHaveTextContent('started by a request in the chat');
    const changes = within(article).getByRole('list', { name: 'Changes in Tidy the backlog' });
    const lines = within(changes).getAllByRole('listitem');
    expect(lines[0]).toHaveTextContent('Moved the item (OPS-2)');
    expect(lines[0]).toHaveTextContent('Why: It was finished');
    expect(lines[0]).toHaveTextContent('(approved by a person)');
    expect(lines[1]).toHaveTextContent('Updated title (OPS-1)');
    expect(lines[1]).toHaveTextContent('Why: The title was vague');
    expect(lines[1]?.querySelector('time')).toHaveAttribute('datetime', '2027-01-02T09:00:00.000Z');
  });

  it('says so when Anson has done nothing', async () => {
    mountPanel(world());
    expect(await screen.findByText('Anson has not changed anything yet.')).toBeInTheDocument();
  });

  it('undoes one change, then shows it as undone with no button', async () => {
    const e = runEvent();
    const other = runEvent({ type: 'item.moved', changedFields: ['columnId'] });
    const w = world({ runs: [run({ events: [other, e] })] });
    const { calls } = mountPanel(w, {
      [command('undo.event')]: () => {
        w.runs = [run({ events: [other, { ...e, undone: true }] })];
        return applied();
      },
    });
    await userEvent.click(
      await screen.findByRole('button', { name: 'Undo: Updated title (OPS-1)' }),
    );
    expect(commandCalls(calls, 'undo.event')[0]?.body).toEqual({ input: { eventId: e.id } });
    expect(await screen.findByText(/\(undone\)/)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Undo: Updated title (OPS-1)' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Undo: Moved the item (OPS-1)' }),
    ).toBeInTheDocument();
  });

  it('offers no Undo for a change that cannot be undone', async () => {
    mountPanel(world({ runs: [run({ events: [runEvent({ undoable: false })] })] }));
    await screen.findByText('Tidy the backlog');
    expect(screen.queryByRole('button', { name: /^Undo/ })).not.toBeInTheDocument();
  });

  it('shows why one change could not be undone', async () => {
    const e = runEvent();
    mountPanel(world({ runs: [run({ events: [e] })] }), {
      [command('undo.event')]: () =>
        failure('undo_conflict', 409, {
          fields: [{ path: 'eventId', message: 'The title was changed again.' }],
        }),
    });
    await userEvent.click(await screen.findByRole('button', { name: /^Undo: Updated title/ }));
    const alert = await within(did()).findByRole('alert');
    expect(alert).toHaveTextContent('undo_conflict message');
    expect(alert).toHaveTextContent('The title was changed again.');
  });

  it('undoes the run and tells in plain words what it left alone', async () => {
    const done = runEvent({ type: 'item.updated', changedFields: ['title'] });
    const decision = runEvent({ type: 'proposal.accepted', itemKey: null, undoable: false });
    const child = runEvent({
      type: 'item.archived',
      itemKey: 'OPS-4',
      changedFields: ['archived'],
    });
    const r = run({ events: [done, decision, child] });
    const w = world({ runs: [r] });
    const { calls } = mountPanel(w, {
      [command('undo.run')]: () => {
        w.runs = [run({ ...r, events: [{ ...done, undone: true }, decision, child] })];
        return applied({
          runId: r.runId,
          undoneEventIds: [done.id],
          skipped: [{ eventId: done.id, fields: ['blockedReason'] }],
          skippedEvents: [
            { eventId: decision.id, type: 'proposal.accepted', reason: 'not_undoable' },
            { eventId: child.id, type: 'item.archived', reason: 'via_parent' },
            { eventId: 9999, type: 'item.moved', reason: 'already_undone' },
          ],
        });
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Undo run' }));
    expect(commandCalls(calls, 'undo.run')[0]?.body).toEqual({ input: { runId: r.runId } });
    expect(await screen.findByText('Undid 1 change.')).toBeInTheDocument();
    const report = screen.getByRole('list', { name: 'Left as they are' });
    const lines = within(report).getAllByRole('listitem');
    expect(lines.map((l) => l.textContent)).toEqual([
      'Event: proposal accepted cannot be undone (it was not a change to the board).',
      'Archived the item (OPS-4) was undone together with its parent item.',
      'Moved the item was already undone.',
      'Updated title (OPS-1): blocked reason left as it is, because it changed again.',
    ]);
  });

  it('shows the plain word for a skip reason it does not know', async () => {
    const r = run({ events: [runEvent()] });
    mountPanel(world({ runs: [r] }), {
      [command('undo.run')]: () =>
        applied({
          undoneEventIds: [],
          skipped: [],
          skippedEvents: [{ eventId: 1, type: 'item.moved', reason: 'something_new' }],
        }),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Undo run' }));
    expect(await screen.findByText('Moved the item was left as it is.')).toBeInTheDocument();
  });

  it('marks a fully undone run and offers no Undo run', async () => {
    const r = run({ events: [runEvent({ undone: true })] });
    mountPanel(world({ runs: [r] }));
    const article = (await screen.findByRole('heading', { name: 'Tidy the backlog' })).closest(
      'li',
    ) as HTMLElement;
    expect(article).toHaveTextContent('all undone');
    expect(article).toHaveTextContent('1 undone');
    expect(within(article).queryByRole('button', { name: 'Undo run' })).not.toBeInTheDocument();
  });

  it('lists the conflicts when the run cannot be undone, and hides the stale button until checked again', async () => {
    const stuck = runEvent({
      type: 'item.archived',
      itemKey: 'OPS-7',
      changedFields: ['archived'],
    });
    const fine = runEvent();
    const r = run({ events: [stuck, fine] });
    const { calls } = mountPanel(world({ runs: [r] }), {
      [command('undo.run')]: () =>
        failure('undo_conflict', 409, {
          fields: [
            { path: `events.${stuck.id}`, message: 'It was restored by a person already.' },
            { path: 'events.424242', message: 'The sprint was completed.' },
          ],
        }),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Undo run' }));
    const section = await screen.findByRole('region', { name: 'This run cannot be undone' });
    expect(within(section).getByRole('alert')).toHaveTextContent('undo_conflict message');
    const lines = within(section).getAllByRole('listitem');
    expect(lines.map((l) => l.textContent)).toEqual([
      'Archived the item (OPS-7): It was restored by a person already.',
      'The sprint was completed.',
    ]);
    // The button that just failed is not offered again on the same data.
    expect(screen.queryByRole('button', { name: 'Undo run' })).not.toBeInTheDocument();
    await waitFor(() => expect(getCount(calls, ACTIVITY)).toBeGreaterThan(1));
    expect(screen.queryByRole('button', { name: 'Undo run' })).not.toBeInTheDocument();
    await userEvent.click(within(section).getByRole('button', { name: 'Check again' }));
    expect(screen.getByRole('button', { name: 'Undo run' })).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'This run cannot be undone' }),
    ).not.toBeInTheDocument();
  });

  it('offers the button again once the run changes, even without Check again', async () => {
    const e1 = runEvent();
    const e2 = runEvent({ type: 'item.moved', changedFields: ['columnId'] });
    const w = world({ runs: [run({ runId: 'r-same', events: [e1, e2] })] });
    mountPanel(w, {
      [command('undo.run')]: () => failure('undo_conflict', 409, { fields: [] }),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Undo run' }));
    await screen.findByRole('region', { name: 'This run cannot be undone' });
    // A person undid one change by hand: the run's counts moved, so the old conflict is gone.
    w.runs = [run({ runId: 'r-same', events: [e1, { ...e2, undone: true }] })];
    emit('undo.event');
    expect(await screen.findByRole('button', { name: 'Undo run' })).toBeInTheDocument();
    expect(
      screen.queryByRole('region', { name: 'This run cannot be undone' }),
    ).not.toBeInTheDocument();
  });

  it('warns and disables Undo run while the run is still working, but not single changes', async () => {
    const r = run({ status: 'running', events: [runEvent()] });
    mountPanel(world({ runs: [r] }));
    const button = await screen.findByRole('button', { name: 'Undo run' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(/Anson is still working on this run/);
    expect(screen.getByText(/still working$/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Undo: Updated title/ })).toBeEnabled();
  });

  it('pages older runs', async () => {
    const newer = run({ task: 'Newer run' });
    const older = run({ task: 'Older run' });
    const { calls } = mountPanel(world(), {
      [ACTIVITY]: () => fakeResponse({ items: [newer], nextCursor: 'a1' }),
      [`${ACTIVITY}&cursor=a1`]: () => fakeResponse({ items: [older], nextCursor: null }),
    });
    await screen.findByRole('heading', { name: 'Newer run' });
    await userEvent.click(screen.getByRole('button', { name: 'Show older runs' }));
    expect(await screen.findByRole('heading', { name: 'Older run' })).toBeInTheDocument();
    expect(getCount(calls, `${ACTIVITY}&cursor=a1`)).toBe(1);
  });

  it('says when only the newest changes of a long run are shown', async () => {
    mountPanel(world({ runs: [run({ eventCount: 250, eventsTruncated: true })] }));
    expect(await screen.findByText('Showing the newest 1 of 250 changes.')).toBeInTheDocument();
  });

  it('reads the runs again when a board event arrives', async () => {
    const w = world();
    const { calls } = mountPanel(w);
    await screen.findByText('Anson has not changed anything yet.');
    w.runs = [run({ task: 'Fresh run' })];
    emit('item.updated');
    expect(await screen.findByRole('heading', { name: 'Fresh run' })).toBeInTheDocument();
    expect(getCount(calls, ACTIVITY)).toBe(2);
  });
});

describe('The panel layout (design 16.3)', () => {
  const twoAndARun = (): World =>
    world({
      proposals: [proposal({ summary: 'Alpha' }), proposal({ summary: 'Beta' })],
      runs: [run({ task: 'Tidy the backlog' })],
    });

  it('shows both sections side by side from 1100 px', async () => {
    mountPanel(twoAndARun());
    await screen.findByRole('heading', { name: 'Alpha' });
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(needs()).toBeVisible();
    expect(did()).toBeVisible();
  });

  it('becomes a tab list below 1100 px, with the count on the first tab', async () => {
    media.set(false);
    mountPanel(twoAndARun());
    const tabs = await screen.findAllByRole('tab');
    await waitFor(() =>
      expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual([
        'Needs you (2)',
        'What Anson did',
      ]),
    );
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('heading', { name: 'Alpha' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Tidy the backlog' })).not.toBeInTheDocument();
    await userEvent.click(tabs[1] as HTMLElement);
    expect(await screen.findByRole('heading', { name: 'Tidy the backlog' })).toBeVisible();
    expect(screen.queryByRole('heading', { name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toHaveAccessibleName('What Anson did');
  });

  it('moves between tabs with the arrow keys, Home and End', async () => {
    media.set(false);
    mountPanel(twoAndARun());
    const [first, second] = (await screen.findAllByRole('tab')) as [HTMLElement, HTMLElement];
    first.focus();
    await userEvent.keyboard('{ArrowRight}');
    expect(second).toHaveFocus();
    expect(second).toHaveAttribute('aria-selected', 'true');
    expect(first).toHaveAttribute('tabindex', '-1');
    await userEvent.keyboard('{ArrowRight}');
    expect(first).toHaveFocus();
    await userEvent.keyboard('{End}');
    expect(second).toHaveFocus();
    await userEvent.keyboard('{Home}');
    expect(first).toHaveFocus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(second).toHaveFocus();
    await userEvent.keyboard('x');
    expect(second).toHaveFocus();
  });

  it('keeps counting new proposals on the other tab and follows the window width', async () => {
    media.set(false);
    const w = twoAndARun();
    mountPanel(w);
    const tabs = await screen.findAllByRole('tab');
    await userEvent.click(tabs[1] as HTMLElement);
    w.proposals = [...w.proposals, proposal({ summary: 'Gamma' })];
    emit('proposal.created');
    await waitFor(() =>
      expect(screen.getByRole('tab', { name: 'Needs you (3)' })).toBeInTheDocument(),
    );
    media.set(true);
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Gamma' })).toBeVisible();
  });
});

describe('A panel that cannot load', () => {
  it('offers Retry for each half', async () => {
    let ok = false;
    mountPanel(world(), {
      [PENDING]: () =>
        ok ? fakeResponse({ items: [], nextCursor: null }) : failure('internal', 500),
      [ACTIVITY]: () =>
        ok ? fakeResponse({ items: [], nextCursor: null }) : failure('internal', 500),
      [NOTICES]: () => fakeResponse({ items: [], nextCursor: null }),
    });
    expect(await screen.findByText(/Proposals could not be loaded/)).toBeInTheDocument();
    expect(await screen.findByText(/What Anson did could not be loaded/)).toBeInTheDocument();
    ok = true;
    for (const retry of screen.getAllByRole('button', { name: 'Retry' }))
      await userEvent.click(retry);
    expect(await screen.findByText('Nothing needs you right now.')).toBeInTheDocument();
    expect(await screen.findByText('Anson has not changed anything yet.')).toBeInTheDocument();
  });
});
