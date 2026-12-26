import type { ReactNode } from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { createQueryClient } from '../api/query.js';
import { AuthProvider } from '../app/auth.js';
import { BoardProvider } from '../app/boardContext.js';
import { Announcer } from '../components/Announcer.js';
import { FakeEventSource } from '../features/live/streamFakes.js';
import {
  actSync,
  errorResponse,
  flush,
  liveStream,
  stubFetch,
} from '../features/wizard/wizardTestKit.js';
import type { Call, Handler, LiveStream } from '../features/wizard/wizardTestKit.js';
import { mockMedia } from '../features/panel/panelTestKit.js';
import { HomePage } from './HomePage.js';

const A = '/api/boards/OPS/anson';

interface Row {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  runId: string | null;
  text?: string;
  tool?: { callId: string; name: string; status: string; line: string; detail: string };
}

const row = (id: string, role: Row['role'], extra: Partial<Row> = {}): Row => ({
  id,
  seq: 1,
  role,
  runId: null,
  ...extra,
});
const convo = (id: string, title: string, updatedAt = '2027-01-02T10:00:00Z') => ({
  id,
  kind: 'chat',
  title,
  createdAt: updatedAt,
  updatedAt,
});

interface World {
  threads: Record<string, Row[]>;
  list: ReturnType<typeof convo>[];
  prompts: { id: string; text: string }[];
  modelConnected: boolean;
  paused: boolean;
}

function world(extra: Partial<World> = {}): World {
  return {
    threads: {
      c1: [
        row('m1', 'user', { text: 'How is the sprint?' }),
        row('m2', 'tool', {
          tool: {
            callId: 't1',
            name: 'get_burndown',
            status: 'done',
            line: 'Checked burndown',
            detail: '{"remaining": 12}',
          },
        }),
        row('m3', 'assistant', { text: 'You are on track.' }),
      ],
      c2: [
        row('n1', 'user', { text: 'Older question' }),
        row('n2', 'assistant', { text: 'Older answer' }),
      ],
    },
    list: [
      convo('c1', 'How is the sprint?'),
      convo('c2', 'Older question', '2027-01-01T10:00:00Z'),
    ],
    prompts: [
      { id: 'p1', text: "How's our burndown?" },
      { id: 'p2', text: "What's blocked?" },
    ],
    modelConnected: true,
    paused: false,
    ...extra,
  };
}

const VIEW = {
  board: { id: 'b1', key: 'OPS', name: 'Operations', version: 1 },
  columns: [],
  role: 'member',
  membershipRole: 'member',
  sprint: null,
  anson: { userId: 'a', paused: false },
};

function handlers(w: World, extra: Record<string, Handler> = {}): Record<string, Handler> {
  const threadHandlers: Record<string, Handler> = {};
  for (const id of Object.keys(w.threads)) {
    threadHandlers[`GET ${A}/conversations/${id}`] = () =>
      fakeResponse({ conversation: w.list.find((c) => c.id === id), messages: w.threads[id] });
  }
  return {
    'GET /api/auth/session': () =>
      fakeResponse({ csrfToken: 'tok', user: { id: 'u1', role: 'member' } }),
    'GET /api/boards/OPS': () => fakeResponse(VIEW),
    [`GET ${A}/prompts`]: () =>
      fakeResponse({ prompts: w.prompts, modelConnected: w.modelConnected, paused: w.paused }),
    [`GET ${A}/status`]: () =>
      fakeResponse({
        mode: 'supervised',
        paused: w.paused,
        canPause: true,
        budget: { dayTokens: 100, usedTokens: 0, percent: 0 },
      }),
    [`GET ${A}/conversations`]: () => fakeResponse({ items: w.list }),
    'GET /api/boards/OPS/proposals?status=pending&limit=20': () =>
      fakeResponse({ items: [], nextCursor: null }),
    'GET /api/boards/OPS/activity?limit=10': () => fakeResponse({ items: [], nextCursor: null }),
    'GET /api/boards/OPS/notices': () => fakeResponse({ items: [], nextCursor: null }),
    ...threadHandlers,
    ...extra,
  };
}

function LocationState(): ReactNode {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <p data-testid="loc-state">{JSON.stringify(location.state)}</p>
      <button
        type="button"
        onClick={() =>
          void navigate('/b/OPS', { state: { askAnson: { text: 'Queued later', id: 9 } } })
        }
      >
        Ask later
      </button>
    </>
  );
}

function mount(
  w: World,
  extra: Record<string, Handler> = {},
  entry: string | { pathname: string; state: unknown } = '/b/OPS',
): { calls: Call[]; unmount: () => void } {
  const calls = stubFetch(handlers(w, extra));
  const view = render(
    <MemoryRouter initialEntries={[entry]}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route
                path="/b/:key"
                element={
                  <BoardProvider boardKey="OPS">
                    <HomePage />
                  </BoardProvider>
                }
              />
            </Routes>
            <LocationState />
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return { calls, unmount: view.unmount };
}

const original = globalThis.EventSource;
beforeEach(() => {
  FakeEventSource.instances = [];
  globalThis.EventSource = FakeEventSource as unknown as typeof EventSource;
});
afterEach(() => {
  globalThis.EventSource = original;
});

/** Pushes one frame inside act, so the state updates it causes are flushed. */
const feed = (stream: LiveStream, event: string, data: unknown): Promise<void> =>
  actSync(() => {
    stream.frame(event, data);
  });

const log = () => screen.getByRole('log', { name: 'Conversation with Anson' });
const input = () => screen.getByRole('textbox', { name: 'Message Anson' });
const sends = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.url.endsWith('/messages'));

/** A run on c1: the stream plus a thread that holds the answer once the run is over. */
function chatRun(w: World) {
  const stream = liveStream();
  return {
    stream,
    extra: {
      [`POST ${A}/conversations/c1/messages`]: () => stream.response,
    } as Record<string, Handler>,
    store(answer: string): void {
      w.threads.c1 = [
        ...(w.threads.c1 ?? []),
        row('m4', 'user', { text: 'next' }),
        row('m5', 'assistant', { text: answer }),
      ];
    },
  };
}

describe('Home: the right panel (REQ-UI-02)', () => {
  it('sits beside the chat with Needs you and What Anson did', async () => {
    const media = mockMedia(true);
    try {
      mount(world());
      expect(
        await screen.findByRole('log', { name: 'Conversation with Anson' }),
      ).toBeInTheDocument();
      const panel = screen.getByRole('complementary', { name: "Anson's panel" });
      expect(within(panel).getByRole('region', { name: /^Needs you/ })).toBeInTheDocument();
      expect(within(panel).getByRole('region', { name: 'What Anson did' })).toBeInTheDocument();
      expect(await within(panel).findByText('Nothing needs you right now.')).toBeInTheDocument();
    } finally {
      media.restore();
    }
  });

  it('puts the panel under the chat as tabs on a narrow window', async () => {
    mount(world());
    const tabs = await screen.findAllByRole('tab');
    expect(tabs.map((t) => t.textContent)).toEqual(['Needs you', 'What Anson did']);
  });
});

describe('Home: text from the ⌘K Ask Anson entry (REQ-CHAT-03#3)', () => {
  it('sends the queued text once in the current thread and clears it from the location', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls } = mount(w, run.extra, {
      pathname: '/b/OPS',
      state: { askAnson: { text: 'What is blocked?', id: 1 } },
    });
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.url).toBe(`${A}/conversations/c1/messages`);
    expect(sends(calls)[0]?.body).toEqual({ text: 'What is blocked?', source: 'text' });
    expect(screen.getByTestId('loc-state')).toHaveTextContent('null');
    await feed(run.stream, 'done', { status: 'succeeded' });
    expect(sends(calls)).toHaveLength(1);
  });

  it('clears the queued state even when the model status never arrives, and sends nothing', async () => {
    const { calls } = mount(
      world(),
      { [`GET ${A}/prompts`]: () => new Promise<Response>(() => undefined) },
      { pathname: '/b/OPS', state: { askAnson: { text: 'Later?', id: 3 } } },
    );
    await waitFor(() => expect(screen.getByTestId('loc-state')).toHaveTextContent('null'));
    expect(sends(calls)).toHaveLength(0);
  });

  it('keeps a draft already typed in the composer', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls } = mount(w, run.extra);
    await screen.findByText('You are on track.');
    const user = userEvent.setup();
    await user.type(input(), 'my unfinished thought');
    await user.click(screen.getByRole('button', { name: 'Ask later' }));
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body).toEqual({ text: 'Queued later', source: 'text' });
    await waitFor(() => expect(input()).toHaveValue('my unfinished thought'));
    await feed(run.stream, 'done', { status: 'succeeded' });
  });

  it('with no model connected sends nothing', async () => {
    const { calls } = mount(
      world({ modelConnected: false }),
      {},
      {
        pathname: '/b/OPS',
        state: { askAnson: { text: 'Hello?', id: 2 } },
      },
    );
    await screen.findByText(/Anson is off/);
    expect(sends(calls)).toHaveLength(0);
  });
});

describe('Home: the chat (REQ-CHAT-01, REQ-CHAT-02)', () => {
  it('opens the newest thread as a log, with tool lines collapsed until clicked', async () => {
    mount(world());
    expect(await screen.findByText('You are on track.')).toBeInTheDocument();
    expect(within(log()).getByText('How is the sprint?')).toBeInTheDocument();
    const tool = screen.getByRole('button', { name: 'Checked burndown' });
    expect(tool).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText('{"remaining": 12}')).not.toBeVisible();
    await userEvent.click(tool);
    expect(tool).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('{"remaining": 12}')).toBeVisible();
    await userEvent.click(tool);
    expect(screen.getByText('{"remaining": 12}')).not.toBeVisible();
  });

  it('has a disabled mic placeholder next to Send', async () => {
    mount(world());
    await screen.findByText('You are on track.');
    expect(screen.getByRole('button', { name: /^Mic/ })).toBeDisabled();
  });

  it('Enter sends and Shift+Enter starts a new line', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls } = mount(w, run.extra);
    await screen.findByText('You are on track.');
    const user = userEvent.setup();
    await user.type(input(), 'first{Shift>}{Enter}{/Shift}second');
    expect(input()).toHaveValue('first\nsecond');
    expect(sends(calls)).toHaveLength(0);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body).toEqual({ text: 'first\nsecond', source: 'text' });
    expect(input()).toHaveValue('');
    await feed(run.stream, 'done', { status: 'succeeded' });
  });

  it('a suggested prompt fills the input and sends it', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls } = mount(w, run.extra);
    await userEvent.click(await screen.findByRole('button', { name: "What's blocked?" }));
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.body).toEqual({ text: "What's blocked?", source: 'text' });
    expect(within(log()).getByText("What's blocked?")).toBeInTheDocument();
    await feed(run.stream, 'done', { status: 'succeeded' });
  });

  it('shows streamed text as a draft, lets a retract replace it, and ends on the stored answer', async () => {
    const w = world();
    const run = chatRun(w);
    mount(w, run.extra);
    await screen.findByText('You are on track.');
    const user = userEvent.setup();
    await user.type(input(), 'burndown?{Enter}');
    await screen.findByText('Anson is working');
    await feed(run.stream, 'run', { runId: 'r1' });
    await feed(run.stream, 'tool', {
      callId: 't9',
      name: 'get_burndown',
      status: 'started',
      summary: 'Checking burndown',
    });
    await feed(run.stream, 'delta', { text: 'We have 99 points left.' });
    expect(await screen.findByText('We have 99 points left.')).toBeInTheDocument();
    expect(screen.getByText('(draft, may change)')).toBeInTheDocument();
    expect(screen.getByText('Checking burndown (working)')).toBeInTheDocument();
    expect(screen.getByText('Anson is working')).toBeInTheDocument();

    await feed(run.stream, 'retract', { reason: 'number_check' });
    await waitFor(() =>
      expect(screen.queryByText('We have 99 points left.')).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/checking a number/)).toBeInTheDocument();
    await feed(run.stream, 'delta', { text: 'We have 42 points left.' });
    expect(await screen.findByText('We have 42 points left.')).toBeInTheDocument();
    expect(screen.queryByText('We have 99 points left.')).not.toBeInTheDocument();

    run.store('We have 42 points left (stored).');
    await feed(run.stream, 'done', { status: 'succeeded' });
    expect(await screen.findByText('We have 42 points left (stored).')).toBeInTheDocument();
    expect(screen.queryByText('(draft, may change)')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Anson is working')).not.toBeInTheDocument());
    expect(input()).toBeEnabled();
    // The finished answer is announced once (the log itself is not live).
    expect(log()).toHaveAttribute('aria-live', 'off');
    expect(
      await screen.findByText('Anson answered', { selector: 'p' }, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it('Stop asks the server to cancel the run', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls } = mount(w, {
      ...run.extra,
      [`POST ${A}/runs/r1/cancel`]: () => fakeResponse({ runId: 'r1', status: 'cancelled' }),
    });
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'long task{Enter}');
    const stop = await screen.findByRole('button', { name: 'Stop' });
    expect(stop).toBeDisabled(); // no run id yet
    await feed(run.stream, 'run', { runId: 'r1' });
    await waitFor(() => expect(stop).toBeEnabled());
    await userEvent.click(stop);
    await waitFor(() => expect(calls.some((c) => c.url === `${A}/runs/r1/cancel`)).toBe(true));
    await feed(run.stream, 'done', { status: 'cancelled' });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument(),
    );
  });
});

describe('Home: focus and loading', () => {
  it('keeps keyboard focus in the input after a suggested prompt or Send', async () => {
    const w = world();
    const streams = [liveStream(), liveStream()];
    let n = 0;
    mount(w, {
      [`POST ${A}/conversations/c1/messages`]: () => (streams[n++] ?? streams[1]!).response,
    });
    const run = { stream: streams[0]! };
    const user = userEvent.setup();
    await screen.findByText('You are on track.');
    await user.click(await screen.findByRole('button', { name: "What's blocked?" }));
    await screen.findByText('Anson is working');
    expect(input()).toHaveFocus();
    await feed(run.stream, 'done', { status: 'succeeded' });
    await waitFor(() => expect(screen.queryByText('Anson is working')).not.toBeInTheDocument());
    // Send by its button.
    const second = streams[1]!;
    await user.type(input(), 'again');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Anson is working');
    expect(input()).toHaveFocus();
    await feed(second, 'done', { status: 'succeeded' });
  });

  it('keeps the draft and says so when Enter comes before the thread list has loaded', async () => {
    const w = world();
    let release: (r: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => (release = resolve));
    const run = chatRun(w);
    const { calls } = mount(w, { ...run.extra, [`GET ${A}/conversations`]: () => held });
    const user = userEvent.setup();
    await user.type(await screen.findByRole('textbox', { name: 'Message Anson' }), 'early{Enter}');
    expect(sends(calls)).toHaveLength(0);
    expect(input()).toHaveValue('early');
    expect(screen.getByText(/Loading your threads/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    release(fakeResponse({ items: w.list }));
    await waitFor(() => expect(screen.queryByText(/Loading your threads/)).not.toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.url).toBe(`${A}/conversations/c1/messages`);
    await feed(run.stream, 'done', { status: 'succeeded' });
  });
});

describe('Home: threads', () => {
  it('lists every thread, shows the full thread, and a new thread starts empty', async () => {
    const w = world();
    const created = liveStream();
    const { calls } = mount(w, {
      [`POST ${A}/conversations`]: () => {
        w.list = [convo('c3', 'Fresh', '2027-01-03T10:00:00Z'), ...w.list];
        w.threads.c3 = [];
        return fakeResponse({ conversation: w.list[0] }, 201);
      },
      [`GET ${A}/conversations/c3`]: () =>
        fakeResponse({ conversation: w.list[0], messages: w.threads.c3 }),
      [`POST ${A}/conversations/c3/messages`]: () => created.response,
    });
    await screen.findByText('You are on track.');
    const select = screen.getByRole('combobox', { name: 'Thread' });
    expect(within(select).getAllByRole('option')).toHaveLength(2);

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'New thread' }));
    expect(screen.queryByText('You are on track.')).not.toBeInTheDocument();
    expect(screen.getByText(/Anson starts with no earlier context/)).toBeInTheDocument();
    // Nothing is stored until the first message.
    expect(calls.some((c) => c.method === 'POST' && c.url === `${A}/conversations`)).toBe(false);

    await user.type(input(), 'hello there{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    expect(sends(calls)[0]?.url).toBe(`${A}/conversations/c3/messages`);
    await feed(created, 'done', { status: 'succeeded' });

    // The older thread is still there in full.
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Thread' }), 'c2');
    expect(await screen.findByText('Older answer')).toBeInTheDocument();
  });

  it('switching threads aborts the running stream and ignores its late frames', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls } = mount(w, run.extra);
    await screen.findByText('You are on track.');
    const user = userEvent.setup();
    await user.type(input(), 'slow one{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    await feed(run.stream, 'delta', { text: 'first words' });
    expect(await screen.findByText('first words')).toBeInTheDocument();
    const signal = sends(calls)[0]?.signal;

    await user.selectOptions(screen.getByRole('combobox', { name: 'Thread' }), 'c2');
    expect(signal?.aborted).toBe(true);
    expect(await screen.findByText('Older answer')).toBeInTheDocument();
    await feed(run.stream, 'delta', { text: 'late words' });
    await feed(run.stream, 'done', { status: 'succeeded' });
    await flush();
    expect(screen.queryByText('first words')).not.toBeInTheDocument();
    expect(screen.queryByText('late words')).not.toBeInTheDocument();
    expect(screen.queryByText('Anson is working')).not.toBeInTheDocument();
    expect(input()).toBeEnabled();
  });

  it('unmounting aborts the stream', async () => {
    const w = world();
    const run = chatRun(w);
    const { calls, unmount } = mount(w, run.extra);
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'hello{Enter}');
    await waitFor(() => expect(sends(calls)).toHaveLength(1));
    unmount();
    expect(sends(calls)[0]?.signal?.aborted).toBe(true);
  });

  it('says so when the threads cannot be loaded, and retries', async () => {
    const w = world();
    let fail = true;
    mount(w, {
      [`GET ${A}/conversations`]: () =>
        fail ? errorResponse('internal', 500) : fakeResponse({ items: w.list }),
    });
    expect(await screen.findByText(/threads could not be loaded/)).toBeInTheDocument();
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('You are on track.')).toBeInTheDocument();
  });
});

describe('Home: notices, never an endless spinner (REQ-CHAT-07)', () => {
  it.each([
    [
      'a provider failure',
      'The model provider could not be reached or returned an error.',
      'failed',
    ],
    ['a timeout', 'Anson stopped: this took longer than 10 minutes.', 'cancelled'],
    [
      'the daily budget',
      'Anson stopped: the board reached its token budget for today.',
      'budget_exceeded',
    ],
  ])('shows %s as a notice in the log and ends the run', async (_name, text, status) => {
    const w = world();
    const run = chatRun(w);
    mount(w, run.extra);
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'go{Enter}');
    await screen.findByText('Anson is working');
    await feed(run.stream, 'notice', { text });
    expect(await within(log()).findByText(text)).toBeInTheDocument();
    // The server stores the notice with the thread before it says done.
    w.threads.c1 = [
      ...(w.threads.c1 ?? []),
      row('m4', 'user', { text: 'go' }),
      row('m5', 'notice', { text }),
    ];
    await feed(run.stream, 'done', { status });
    await waitFor(() => expect(screen.queryByText('Anson is working')).not.toBeInTheDocument());
    expect(within(log()).getByText(text)).toBeInTheDocument();
    expect(input()).toBeEnabled();
  });

  it('explains a budget stop even when no notice arrived', async () => {
    const w = world();
    const run = chatRun(w);
    mount(w, run.extra);
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'go{Enter}');
    await screen.findByText('Anson is working');
    await feed(run.stream, 'done', { status: 'budget_exceeded' });
    expect(await screen.findByText(/token budget is used up/)).toHaveAttribute('role', 'alert');
    expect(screen.queryByText('Anson is working')).not.toBeInTheDocument();
  });

  it('a stream that ends without done becomes a lost-connection error, not a spinner', async () => {
    const w = world();
    const run = chatRun(w);
    mount(w, run.extra);
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'go{Enter}');
    await screen.findByText('Anson is working');
    await actSync(() => {
      run.stream.end();
    });
    expect(await screen.findByText(/connection to Anson was lost/)).toHaveAttribute(
      'role',
      'alert',
    );
    expect(screen.queryByText('Anson is working')).not.toBeInTheDocument();
    expect(input()).toBeEnabled();
  });

  it('keeps what you typed and says why when the thread is busy (409)', async () => {
    const w = world();
    mount(w, {
      [`POST ${A}/conversations/c1/messages`]: () => errorResponse('invalid_state', 409),
    });
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'again{Enter}');
    expect(await screen.findByText(/still answering in this thread/)).toBeInTheDocument();
    expect(input()).toHaveValue('again');
    expect(screen.queryByText('Anson is working')).not.toBeInTheDocument();
  });

  it('says how long to wait on a rate limit (429)', async () => {
    const w = world();
    mount(w, {
      [`POST ${A}/conversations/c1/messages`]: () =>
        errorResponse('rate_limited', 429, { retryAfterMs: 30_000 }),
    });
    await screen.findByText('You are on track.');
    await userEvent.type(input(), 'again{Enter}');
    expect(await screen.findByText(/Try again in 30 seconds/)).toBeInTheDocument();
    expect(input()).toHaveValue('again');
  });

  it('says Anson is paused: the prompts are off, a typed message gets the stored notice', async () => {
    const w = world({ paused: true });
    const run = chatRun(w);
    mount(w, run.extra);
    expect(await screen.findByText(/Anson is paused on this board/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "What's blocked?" })).toBeDisabled();
    await userEvent.type(input(), 'hello?{Enter}');
    await screen.findByText('Anson is working');
    await feed(run.stream, 'notice', { text: 'Anson is paused, so it did not answer.' });
    w.threads.c1 = [
      ...(w.threads.c1 ?? []),
      row('m4', 'user', { text: 'hello?' }),
      row('m5', 'notice', { text: 'Anson is paused, so it did not answer.' }),
    ];
    await feed(run.stream, 'done', { status: 'paused', local: true });
    expect(
      await within(log()).findByText('Anson is paused, so it did not answer.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Anson is working')).not.toBeInTheDocument();
  });
});

describe('Home: no model connected (REQ-CHAT-06)', () => {
  it('disables the input, Send, prompts and mic, and links admins to Settings, Models', async () => {
    const w = world({ modelConnected: false });
    mount(w, {
      'GET /api/auth/session': () =>
        fakeResponse({ csrfToken: 'tok', user: { id: 'u1', role: 'admin' } }),
    });
    expect(await screen.findByText(/Anson is off: no model is connected/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
    expect(input()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(screen.getByRole('button', { name: "What's blocked?" })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Mic/ })).toBeDisabled();
    // The stored thread can still be read.
    expect(await screen.findByText('You are on track.')).toBeInTheDocument();
  });

  it('tells a non-admin to ask an admin, with no link', async () => {
    mount(world({ modelConnected: false }));
    expect(await screen.findByText(/Ask an admin to connect a model/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Connect a model' })).not.toBeInTheDocument();
    expect(input()).toBeDisabled();
  });

  it('sends nothing from a prompt or Enter while off', async () => {
    const w = world({ modelConnected: false });
    const { calls } = mount(w);
    await screen.findByText(/Anson is off/);
    await userEvent.click(screen.getByRole('button', { name: "What's blocked?" }));
    expect(sends(calls)).toHaveLength(0);
  });
});
