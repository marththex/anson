import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient, getJson } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { Announcer } from '../../components/Announcer.js';
import { queryKeys } from '../live/queryKeys.js';
import { stubFetch } from '../wizard/wizardTestKit.js';
import type { Call } from '../wizard/wizardTestKit.js';
import { applied, BASE, command, commandCalls, failure } from '../panel/panelTestKit.js';
import { AnsonMarker, markerLabel } from './AnsonMarker.js';
import type { AnsonMarkView } from './AnsonMarker.js';

function mark(over: Partial<AnsonMarkView> = {}): AnsonMarkView {
  return {
    eventId: 41,
    kind: 'changed',
    reason: 'The title was unclear',
    trigger: { type: 'request', ref: 'msg-7' },
    occurredAt: '2027-01-02T09:00:00.000Z',
    undone: false,
    superseded: false,
    undoable: true,
    ...over,
  };
}

const ITEMS = `GET ${BASE}/items`;

/** Reads the item list like the Board does, and shows the marker of the first item. */
function Host({ canAct }: { canAct: boolean }): React.ReactNode {
  const query = useQuery({
    queryKey: [...queryKeys.items('OPS'), 'test'],
    queryFn: getJson<{ items: { key: string; ansonMark: AnsonMarkView | null }[] }>(
      `${BASE}/items`,
    ),
  });
  const item = query.data?.items[0];
  if (item === undefined) return <p>Loading</p>;
  return (
    <div>
      <button type="button">Before</button>
      <AnsonMarker boardKey="OPS" itemKey={item.key} mark={item.ansonMark} canAct={canAct} />
      <button type="button">After</button>
    </div>
  );
}

function mount(
  state: { mark: AnsonMarkView | null },
  extra: Record<string, (call: Call) => Response | Promise<Response>> = {},
  canAct = true,
): { calls: Call[] } {
  const calls = stubFetch({
    'GET /api/auth/session': () =>
      fakeResponse({ csrfToken: 'tok', user: { id: 'u1', role: 'user' } }),
    [ITEMS]: () => fakeResponse({ items: [{ key: 'OPS-1', ansonMark: state.mark }] }),
    ...extra,
  });
  render(
    <MemoryRouter initialEntries={['/b/OPS/board']}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <AuthProvider>
            <Host canAct={canAct} />
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { calls };
}

describe('AnsonMarker wording', () => {
  it('names created and changed items, and an undone change', () => {
    expect(markerLabel(mark({ kind: 'created' }))).toBe('Created by Anson');
    expect(markerLabel(mark({ kind: 'changed' }))).toBe('Changed by Anson');
    expect(markerLabel(mark({ kind: 'created', undone: true }))).toBe("Anson's change was undone");
  });

  it('is a button of class anson-marker with the created or changed name', async () => {
    mount({ mark: mark({ kind: 'created' }) });
    const button = await screen.findByRole('button', { name: 'Created by Anson' });
    expect(button).toHaveClass('anson-marker');
    expect(button).toHaveAttribute('aria-expanded', 'false');
  });

  it('renders nothing for an item Anson never touched', async () => {
    mount({ mark: null });
    await screen.findByRole('button', { name: 'After' });
    expect(document.querySelector('.anson-marker')).toBeNull();
  });
});

describe('AnsonMarker popover', () => {
  it('shows the reason, the trigger with a link to the chat message, the time and Undo', async () => {
    mount({ mark: mark() });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    const pop = screen.getByRole('dialog', { name: 'Changed by Anson' });
    expect(within(pop).getByText(/The title was unclear/)).toBeInTheDocument();
    expect(within(pop).getByText(/Started by a request in the chat/)).toBeInTheDocument();
    expect(within(pop).getByRole('link', { name: 'Open the message' })).toHaveAttribute(
      'href',
      '/b/OPS#message-msg-7',
    );
    expect(within(pop).getByText(/2027|1\/2\/|2\/1\//)).toBeInTheDocument();
    expect(within(pop).getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Changed by Anson' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
  });

  it('links a scheduled change to What Anson did instead of a message', async () => {
    mount({ mark: mark({ trigger: { type: 'schedule', ref: 'job-1' } }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    expect(screen.getByText(/Started by a schedule/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'See what Anson did' })).toHaveAttribute(
      'href',
      '/b/OPS',
    );
  });

  it('says so when there is no reason', async () => {
    mount({ mark: mark({ reason: null, trigger: null }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    expect(screen.getByText(/Anson gave no reason/)).toBeInTheDocument();
  });

  it('opens with the keyboard, closes on Escape and gives focus back to the marker', async () => {
    mount({ mark: mark() });
    const button = await screen.findByRole('button', { name: 'Changed by Anson' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    const undo = within(screen.getByRole('dialog')).getByRole('button', { name: 'Undo' });
    undo.focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    // Escape while only the marker has focus closes it too.
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    button.focus();
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
  });

  it('does not let Escape reach a dialog around it', async () => {
    mount({ mark: mark() });
    const outer = jest.fn();
    document.addEventListener('keydown', outer);
    const button = await screen.findByRole('button', { name: 'Changed by Anson' });
    await userEvent.click(button);
    await userEvent.keyboard('{Escape}');
    document.removeEventListener('keydown', outer);
    expect(outer).not.toHaveBeenCalled();
  });

  it('closes when focus leaves backwards (Shift+Tab) from the marker', async () => {
    mount({ mark: mark() });
    const button = await screen.findByRole('button', { name: 'Changed by Anson' });
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.tab({ shift: true });
    expect(screen.getByRole('button', { name: 'Before' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes when the page scrolls or resizes, but not when the popover itself scrolls', async () => {
    mount({ mark: mark() });
    const button = await screen.findByRole('button', { name: 'Changed by Anson' });
    await userEvent.click(button);
    fireEvent.scroll(screen.getByRole('dialog'));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.scroll(document);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(button);
    fireEvent(window, new Event('resize'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes when focus moves out, and on a click elsewhere', async () => {
    mount({ mark: mark() });
    const button = await screen.findByRole('button', { name: 'Changed by Anson' });
    await userEvent.click(button);
    await userEvent.click(screen.getByRole('button', { name: 'After' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await userEvent.click(button);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await userEvent.click(button);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('AnsonMarker Undo availability (the server decides)', () => {
  it('offers no Undo for a Viewer', async () => {
    mount({ mark: mark() }, {}, false);
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('offers no Undo when the server says it is not undoable (superseded, not undoable)', async () => {
    mount({ mark: mark({ undoable: false, superseded: true }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(screen.getByText('This item changed after Anson’s change.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'What Anson did' })).toHaveAttribute('href', '/b/OPS');
  });

  it('names a person only when the later change was a person’s', async () => {
    mount({ mark: mark({ undoable: false, superseded: true, supersededByPerson: true }) });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    expect(screen.getByText('A person changed this item after Anson did.')).toBeInTheDocument();
  });
});

describe('AnsonMarker undone (P3-17 review A L4)', () => {
  it('shows an undone event as undone: no Undo, no claim that the item is Anson’s', async () => {
    mount({ mark: mark({ kind: 'created', undone: true, undoable: false }) });
    const button = await screen.findByRole('button', { name: "Anson's change was undone" });
    expect(screen.queryByRole('button', { name: 'Created by Anson' })).not.toBeInTheDocument();
    await userEvent.click(button);
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(screen.getByText(/back to how it was before Anson's change/)).toBeInTheDocument();
  });

  it('undoes from the popover: calls undo.event, the marker updates without a reload, focus stays', async () => {
    const state = { mark: mark() as AnsonMarkView | null };
    const { calls } = mount(state, {
      [command('undo.event')]: () => {
        state.mark = mark({ undone: true, undoable: false });
        return applied();
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    const marker = await screen.findByRole('button', { name: "Anson's change was undone" });
    expect(commandCalls(calls, 'undo.event')).toHaveLength(1);
    expect(commandCalls(calls, 'undo.event')[0]?.body).toMatchObject({ input: { eventId: 41 } });
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Undone.');
    // Focus stayed inside the popover, not on <body>.
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    expect(marker).toHaveFocus();
  });

  it('shows the refusal and reads again when the server will not undo', async () => {
    const state = { mark: mark() as AnsonMarkView | null };
    const { calls } = mount(state, {
      [command('undo.event')]: () => failure('undo_conflict', 409, {}),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Changed by Anson' }));
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(
      'undo_conflict message',
    );
    await waitFor(() => expect(calls.filter((c) => c.url === `${BASE}/items`).length).toBe(2));
    expect(screen.getByRole('button', { name: 'Undo' })).toBeEnabled();
  });
});
