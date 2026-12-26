import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { AuthProvider } from '../../app/auth.js';
import { Announcer } from '../../components/Announcer.js';
import { StepInterview } from './StepInterview.js';
import { errorResponse, liveStream, stubFetch, flush } from './wizardTestKit.js';
import type { Call, Handler } from './wizardTestKit.js';

const W = '/api/boards/OPS/anson/wizard';
const MESSAGES = `${W}/conversations/c1/messages`;
const PROPOSALS = '/api/boards/OPS/proposals?status=pending&limit=200';

interface Row {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'notice';
  runId: string | null;
  text: string;
  link?: { href: string; label: string };
}

const status = (asked = 0, extra: object = {}): Response =>
  fakeResponse({
    available: true,
    paused: false,
    conversationId: 'c1',
    questions: { asked, left: 8 - asked, max: 8 },
    ...extra,
  });
const thread = (...messages: Row[]): Response =>
  fakeResponse({ conversation: { id: 'c1', kind: 'wizard' }, messages });
const row = (id: string, role: Row['role'], text: string, runId: string | null = null): Row => ({
  id,
  seq: 1,
  role,
  runId,
  text,
});
const proposal = (id: string, summary: string, runId: string | null): object => ({
  id,
  summary,
  runId,
  status: 'pending',
});

interface Mount {
  calls: Call[];
  onFinish: jest.Mock;
  onSkip: jest.Mock;
  unmount: () => void;
}

function mount(handlers: Record<string, Handler> = {}): Mount {
  const onFinish = jest.fn();
  const onSkip = jest.fn();
  const calls = stubFetch({
    'GET /api/auth/session': () =>
      fakeResponse({ csrfToken: 'tok', user: { id: 'u1', displayName: 'Ada', role: 'admin' } }),
    [`GET ${W}`]: () => status(),
    [`POST ${W}/conversation`]: () => fakeResponse({ conversation: { id: 'c1' } }, 201),
    [`GET ${W}/conversations/c1`]: () => thread(),
    [`GET ${PROPOSALS}`]: () => fakeResponse({ items: [] }),
    ...handlers,
  });
  const view = render(
    <MemoryRouter>
      <Announcer>
        <AuthProvider>
          <StepInterview boardKey="OPS" finishing={false} onFinish={onFinish} onSkip={onSkip} />
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
  return { calls, onFinish, onSkip, unmount: view.unmount };
}

const typeAnswer = async (
  user: ReturnType<typeof userEvent.setup>,
  text: string,
): Promise<void> => {
  await user.type(await screen.findByLabelText('Your answer'), text);
};

describe('StepInterview', () => {
  it('opens the interview: heading focused, question count, empty log, labelled answer box', async () => {
    const m = mount({ [`GET ${W}`]: () => status(3) });
    const heading = await screen.findByRole('heading', {
      level: 1,
      name: 'Tell Anson about the project',
    });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(await screen.findByText('Anson has asked 3 of 8 questions (5 left).')).toBeVisible();
    expect(screen.getByRole('log', { name: 'Conversation with Anson' })).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toBeInTheDocument();
    expect(screen.getByText('Nothing proposed yet.')).toBeInTheDocument();
    expect(m.calls.some((c) => c.method === 'POST' && c.url === `${W}/conversation`)).toBe(true);
  });

  it('resumes an existing interview with its messages', async () => {
    mount({
      [`GET ${W}/conversations/c1`]: () =>
        thread(row('m1', 'user', 'A scrum board'), row('m2', 'assistant', 'Who is it for?', 'r1')),
    });
    const log = await screen.findByRole('log', { name: 'Conversation with Anson' });
    expect(await within(log).findByText('A scrum board')).toBeInTheDocument();
    expect(within(log).getByText('Who is it for?')).toBeInTheDocument();
  });

  it('sends an answer with Enter, shows the reply, the new question count and the proposals', async () => {
    const user = userEvent.setup();
    const stream = liveStream();
    let sent = false;
    const m = mount({
      [`GET ${W}`]: () => (sent ? status(2) : status(0)),
      [`GET ${W}/conversations/c1`]: () =>
        !sent
          ? thread()
          : thread(
              row('m1', 'user', 'A scrum board for small teams'),
              row('m2', 'assistant', 'What is the first goal?', 'r1'),
            ),
      [`GET ${PROPOSALS}`]: () =>
        fakeResponse({
          items: !sent
            ? []
            : [
                proposal('p1', 'Create epic "Onboarding"', 'r1'),
                proposal('p2', 'Create story from another run', 'other-run'),
              ],
        }),
      [`POST ${MESSAGES}`]: () => {
        sent = true;
        return stream.response;
      },
    });
    await typeAnswer(user, 'A scrum board for small teams');
    await user.keyboard('{Enter}');
    expect(m.calls.find((c) => c.url === MESSAGES)?.body).toEqual({
      text: 'A scrum board for small teams',
    });
    stream.frame('message', { id: 'm1', role: 'user' });
    stream.frame('run', { runId: 'r1' });
    expect(await screen.findByText('Anson is working')).toBeInTheDocument();
    stream.frame('tool', {
      callId: 't',
      name: 'x',
      status: 'started',
      summary: 'Checked the board',
    });
    expect(await screen.findByText('Anson is working: Checked the board')).toBeInTheDocument();
    stream.frame('proposal', { id: 'p1' });
    stream.frame('message', { id: 'm2' });
    stream.frame('done', { type: 'done', status: 'succeeded' });
    stream.end();
    expect(await screen.findByText('What is the first goal?')).toBeInTheDocument();
    expect(screen.getByText('Anson has asked 2 of 8 questions (6 left).')).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Proposals from this interview' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Create epic "Onboarding"']);
    expect(screen.getByRole('link', { name: 'Needs you' })).toHaveAttribute('href', '/b/OPS');
    expect(screen.getByText(/1 proposal waits for you/)).toBeInTheDocument();
    expect(screen.queryByText('Anson is working')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toHaveValue('');
  });

  it('Shift+Enter adds a line and does not send', async () => {
    const user = userEvent.setup();
    const m = mount();
    await typeAnswer(user, 'one');
    await user.keyboard('{Shift>}{Enter}{/Shift}two');
    expect(screen.getByLabelText('Your answer')).toHaveValue('one\ntwo');
    expect(m.calls.some((c) => c.url === MESSAGES)).toBe(false);
  });

  it('Send is off for an empty answer', async () => {
    mount();
    await screen.findByLabelText('Your answer');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('Stop cancels the run once its id is known', async () => {
    const user = userEvent.setup();
    const stream = liveStream();
    const m = mount({
      [`POST ${MESSAGES}`]: () => stream.response,
      [`POST ${W}/runs/r9/cancel`]: () => fakeResponse({ ok: true }),
    });
    await typeAnswer(user, 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    const stop = await screen.findByRole('button', { name: 'Stop' });
    expect(stop).toBeDisabled();
    stream.frame('run', { runId: 'r9' });
    await waitFor(() => expect(stop).toBeEnabled());
    await user.click(stop);
    await waitFor(() =>
      expect(m.calls.some((c) => c.method === 'POST' && c.url === `${W}/runs/r9/cancel`)).toBe(
        true,
      ),
    );
    stream.frame('done', { type: 'done', status: 'cancelled' });
    stream.end();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull());
  });

  it('says so when the board is paused and does not allow sending', async () => {
    const user = userEvent.setup();
    mount({ [`GET ${W}`]: () => status(0, { paused: true }) });
    expect(await screen.findByText(/Anson is paused on this board/)).toBeInTheDocument();
    await typeAnswer(user, 'hi');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('without a model: Anson-off notice with a Connect a model link, no interview, can skip', async () => {
    const user = userEvent.setup();
    const m = mount({ [`GET ${W}`]: () => status(0, { available: false }) });
    expect(await screen.findByText(/Anson is off: no model is connected/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
    expect(screen.queryByLabelText('Your answer')).not.toBeInTheDocument();
    expect(m.calls.some((c) => c.method === 'POST')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(m.onSkip).toHaveBeenCalledTimes(1);
  });

  it('shows the no-model notice that a send gets back, with its link', async () => {
    const user = userEvent.setup();
    const stream = liveStream();
    mount({ [`POST ${MESSAGES}`]: () => stream.response });
    await typeAnswer(user, 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    stream.frame('notice', {
      type: 'notice',
      text: 'No model is connected.',
      link: '/settings/models',
    });
    stream.frame('done', { type: 'done', status: 'succeeded', local: true });
    stream.end();
    expect(await screen.findByText(/No model is connected\./)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
  });

  it('does not make a link of an off-site notice link', async () => {
    const user = userEvent.setup();
    const stream = liveStream();
    mount({ [`POST ${MESSAGES}`]: () => stream.response });
    await typeAnswer(user, 'hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    stream.frame('notice', { text: 'Careful.', link: '//evil.example' });
    stream.frame('notice', { text: 'Careful too.', link: '/\\evil.example' });
    stream.end();
    expect(await screen.findByText('Careful.')).toBeInTheDocument();
    expect(await screen.findByText('Careful too.')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open' })).not.toBeInTheDocument();
  });

  it('says how long to wait on a rate limit and keeps the typed answer', async () => {
    const user = userEvent.setup();
    mount({
      [`POST ${MESSAGES}`]: () => errorResponse('rate_limited', 429, { retryAfterMs: 30_000 }),
    });
    await typeAnswer(user, 'too fast');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByText('You are sending messages too fast. Try again in 30 seconds.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Your answer')).toHaveValue('too fast');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
  });

  it('shows a short problem for other send errors', async () => {
    const user = userEvent.setup();
    mount({ [`POST ${MESSAGES}`]: () => errorResponse('internal', 500) });
    await typeAnswer(user, 'x');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(
      await screen.findByText('The message could not be sent. Try again.'),
    ).toBeInTheDocument();
  });

  it('shows a problem when the stream breaks, and lets the person send again', async () => {
    const user = userEvent.setup();
    const stream = liveStream();
    mount({ [`POST ${MESSAGES}`]: () => stream.response });
    await typeAnswer(user, 'x');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Anson is working');
    stream.fail();
    expect(await screen.findByText(/The connection to Anson was lost/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText('Anson is working')).not.toBeInTheDocument());
  });

  it('aborts and cancels the stream when the step goes away, and reads nothing afterwards', async () => {
    const user = userEvent.setup();
    const stream = liveStream();
    const m = mount({ [`POST ${MESSAGES}`]: () => stream.response });
    await typeAnswer(user, 'x');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByText('Anson is working');
    const before = m.calls.length;
    m.unmount();
    expect(m.calls.find((c) => c.url === MESSAGES)?.signal?.aborted).toBe(true);
    await waitFor(() => expect(stream.cancelled()).toBe(true));
    stream.frame('done', { status: 'succeeded' });
    await flush();
    expect(m.calls.length).toBe(before);
  });

  it('ignores a status answer that arrives after the step went away', async () => {
    let release: (r: Response) => void = () => undefined;
    const slow = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const m = mount({ [`GET ${W}`]: () => slow });
    await waitFor(() => expect(m.calls.some((c) => c.url === W)).toBe(true));
    m.unmount();
    expect(m.calls.find((c) => c.url === W)?.signal?.aborted).toBe(true);
    release(status());
    await slow;
    await flush();
    expect(m.calls.some((c) => c.url === `${W}/conversation`)).toBe(false);
  });

  it('shows Try again when the interview cannot be loaded, and loads on the retry', async () => {
    const user = userEvent.setup();
    let n = 0;
    mount({ [`GET ${W}`]: () => (n++ === 0 ? errorResponse('internal', 500) : status()) });
    expect(await screen.findByText('The interview could not be loaded.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Your answer')).toBeInTheDocument();
  });

  it('tells a non-Owner that only an Owner can do this step', async () => {
    mount({ [`GET ${W}`]: () => errorResponse('forbidden', 403) });
    expect(
      await screen.findByText('Only a board Owner can tell Anson about the project.'),
    ).toBeInTheDocument();
  });

  it('finishes with Finish setup once there are messages, and skips when there are none', async () => {
    const user = userEvent.setup();
    const empty = mount();
    await user.click(await screen.findByRole('button', { name: 'Skip and finish' }));
    expect(empty.onSkip).toHaveBeenCalledTimes(1);
    expect(empty.onFinish).not.toHaveBeenCalled();
  });

  it('offers Finish setup when the interview already has messages', async () => {
    const user = userEvent.setup();
    const m = mount({
      [`GET ${W}/conversations/c1`]: () => thread(row('m1', 'user', 'hello')),
    });
    await user.click(await screen.findByRole('button', { name: 'Finish setup' }));
    expect(m.onFinish).toHaveBeenCalledTimes(1);
  });
});
