import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { buildEntries } from './chatEntries.js';
import type { ChatEntry } from './chatEntries.js';
import { ChatLog } from './ChatLog.js';
import type { ThreadMessage } from './chatTypes.js';
import type { LiveRun } from './useRunStream.js';

function show(entries: ChatEntry[]) {
  return render(
    <MemoryRouter>
      <ChatLog entries={entries} empty={<p>Nothing yet</p>} />
    </MemoryRouter>,
  );
}

const msg = (id: string, role: ThreadMessage['role'], extra: Partial<ThreadMessage> = {}) => ({
  id,
  seq: 1,
  role,
  runId: null,
  ...extra,
});

const baseLive: LiveRun = {
  conversationId: 'c1',
  userText: 'hello',
  text: '',
  correcting: false,
  tools: [],
  notices: [],
  proposals: 0,
  phase: 'running',
};

describe('ChatLog hash link (Anson marker)', () => {
  const entries: ChatEntry[] = [
    { kind: 'user', id: 'm1', text: 'First' },
    { kind: 'user', id: 'm2', text: 'Second' },
  ];
  const at = (hash: string, list: ChatEntry[]) => (
    <MemoryRouter initialEntries={[`/b/OPS${hash}`]}>
      <ChatLog entries={list} />
    </MemoryRouter>
  );

  it('gives each message an id and scrolls to the hashed one once, not on later entries', () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    const view = render(at('#message-m1', entries));
    expect(document.getElementById('message-m1')).not.toBeNull();
    expect(scroll).toHaveBeenCalledTimes(1);
    view.rerender(at('#message-m1', [...entries, { kind: 'user', id: 'm3', text: 'Third' }]));
    expect(scroll).toHaveBeenCalledTimes(1);
  });

  it('does nothing visible when the message is not in the loaded thread', () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    render(at('#message-other', entries));
    expect(scroll).not.toHaveBeenCalled();
    expect(screen.getByText('Second')).toBeInTheDocument();
  });
});

describe('ChatLog', () => {
  it('is a log that does not announce streamed text by itself', () => {
    show([{ kind: 'user', id: 'u1', text: 'Hi' }]);
    const log = screen.getByRole('log', { name: 'Conversation with Anson' });
    expect(log).toHaveAttribute('aria-live', 'off');
    expect(log).toHaveAttribute('tabindex', '0');
    expect(within(log).getByText('Hi')).toBeInTheDocument();
  });

  it('shows the empty text when there are no lines', () => {
    show([]);
    expect(screen.getByText('Nothing yet')).toBeInTheDocument();
  });

  it('keeps a tool line collapsed, opens its details on click and closes them again', async () => {
    show([
      {
        kind: 'tool',
        id: 't1',
        line: 'Checked burndown',
        status: 'done',
        detail: '{"remaining": 12}',
      },
    ]);
    const toggle = screen.getByRole('button', { name: 'Checked burndown' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('{"remaining": 12}')).not.toBeVisible();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    // A named, focusable scroll area needs a role to carry its name (axe aria-prohibited-attr).
    expect(screen.getByRole('region', { name: 'Details of: Checked burndown' })).toHaveAttribute(
      'tabindex',
      '0',
    );
    expect(screen.getByText('{"remaining": 12}')).toBeVisible();
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('{"remaining": 12}')).not.toBeVisible();
  });

  it('shows a live tool line (no stored result yet) as text, with its state in words', () => {
    show([
      { kind: 'tool', id: 'a', line: 'Checking burndown', status: 'started' },
      { kind: 'tool', id: 'b', line: 'Looked up ANS-1', status: 'error' },
    ]);
    expect(screen.getByText('Checking burndown (working)')).toBeInTheDocument();
    expect(screen.getByText('Looked up ANS-1 (failed)')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('marks streamed text as a draft, and a stopped answer as stopped early', () => {
    show([
      { kind: 'assistant', id: 'live', text: 'Working on it', provisional: true },
      { kind: 'assistant', id: 'a1', text: 'Half an answer', partial: true },
    ]);
    expect(screen.getByText('(draft, may change)')).toBeInTheDocument();
    expect(screen.getByText('Stopped early.')).toBeInTheDocument();
  });

  it('renders a stored answer as sanitized markdown, never raw HTML', () => {
    show([{ kind: 'assistant', id: 'a1', text: '**Bold** <img src=x onerror=alert(1)>' }]);
    expect(screen.getByText('Bold').tagName).toBe('STRONG');
    expect(document.querySelector('img')).toBeNull();
  });

  it('shows a notice with its link', () => {
    show([
      {
        kind: 'notice',
        id: 'n1',
        text: 'No model is connected.',
        link: { href: '/settings/models', label: 'Connect a model' },
      },
    ]);
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
  });
});

describe('ChatLog scrolling', () => {
  it('brings the reader back to the bottom when they send, even after scrolling up', () => {
    const height = jest.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(1000);
    const client = jest.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(100);
    try {
      const entries: ChatEntry[] = [
        { kind: 'user', id: 'u1', text: 'one' },
        { kind: 'assistant', id: 'a1', text: 'answer' },
      ];
      const view = render(
        <MemoryRouter>
          <ChatLog entries={entries} />
        </MemoryRouter>,
      );
      const log = screen.getByRole('log');
      log.scrollTop = 0;
      fireEvent.scroll(log); // the reader is far from the bottom: follow stops
      view.rerender(
        <MemoryRouter>
          <ChatLog entries={[...entries, { kind: 'assistant', id: 'a2', text: 'more' }]} />
        </MemoryRouter>,
      );
      expect(log.scrollTop).toBe(0); // a new answer line does not drag them down
      view.rerender(
        <MemoryRouter>
          <ChatLog
            entries={[
              ...entries,
              { kind: 'assistant', id: 'a2', text: 'more' },
              { kind: 'user', id: 'u2', text: 'my new message' },
            ]}
          />
        </MemoryRouter>,
      );
      expect(log.scrollTop).toBe(1000);
    } finally {
      height.mockRestore();
      client.mockRestore();
    }
  });
});

describe('buildEntries', () => {
  it('lists the stored thread in order, skipping tool-call-only turns and links off the site', () => {
    const entries = buildEntries(
      [
        msg('1', 'user', { text: 'Burndown?' }),
        msg('2', 'assistant', { text: '' }),
        msg('3', 'tool', {
          tool: {
            callId: 'c',
            name: 'get_burndown',
            status: 'done',
            line: 'Checked burndown',
            detail: 'd',
          },
        }),
        msg('4', 'assistant', {
          text: 'On track',
          link: { href: 'https://evil.example', label: 'x' },
        }),
        msg('5', 'notice', { text: 'Paused', link: { href: '/settings/models', label: 'Models' } }),
        msg('6', 'tool'),
      ],
      undefined,
    );
    expect(entries.map((e) => e.kind)).toEqual(['user', 'tool', 'assistant', 'notice']);
    expect(entries[2]).not.toHaveProperty('link');
    expect(entries[3]).toHaveProperty('link', { href: '/settings/models', label: 'Models' });
  });

  it('adds the live run after the thread: the sent text, tool lines, draft text and notices', () => {
    const entries = buildEntries([], {
      ...baseLive,
      text: 'Thinking aloud',
      tools: [{ callId: 'c1', summary: 'Checking', status: 'started' }],
      notices: [{ text: 'Stopped', link: { href: '/settings/models', label: 'Open' } }],
      proposals: 2,
    });
    expect(entries.map((e) => e.kind)).toEqual(['user', 'tool', 'assistant', 'working', 'notice']);
    expect(entries[2]).toMatchObject({ provisional: true, text: 'Thinking aloud' });
    expect(entries[3]).toMatchObject({ kind: 'working' });
    expect((entries[3] as { text: string }).text).toContain('2 proposals');
  });

  it('never shows a row twice when the stored thread already holds it', () => {
    const entries = buildEntries(
      [
        msg('u1', 'user', { text: 'hello' }),
        msg('t1', 'tool', {
          tool: { callId: 'c1', name: 'x', status: 'done', line: 'Checked', detail: '' },
        }),
      ],
      {
        ...baseLive,
        userMessageId: 'u1',
        tools: [{ callId: 'c1', summary: 'Checked', status: 'done' }],
      },
    );
    expect(entries.map((e) => e.id)).toEqual(['u1', 't1']);
  });

  it('says it is checking a number while a retract waits for the new text', () => {
    const entries = buildEntries([], { ...baseLive, correcting: true });
    const last = entries.at(-1);
    expect(last?.kind).toBe('working');
    expect((last as { text: string }).text).toMatch(/checking a number/);
  });
});
