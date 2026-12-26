import { act, renderHook, waitFor } from '@testing-library/react';
import { fakeResponse } from '../../api/fakeResponse.js';
import { actSync, errorResponse, flush, liveStream, stubFetch } from '../wizard/wizardTestKit.js';
import type { Call } from '../wizard/wizardTestKit.js';
import { useRunStream } from './useRunStream.js';
import type { RunEnd } from './useRunStream.js';

const BASE = '/api/boards/OPS/anson';
const SEND = (id: string) => `POST ${BASE}/conversations/${id}/messages`;

interface Setup {
  onEnd: jest.Mock<Promise<boolean>, [RunEnd, string]>;
  calls: Call[];
}

function setup(handlers: Parameters<typeof stubFetch>[0], stored = true) {
  const onEnd: Setup['onEnd'] = jest.fn<Promise<boolean>, [RunEnd, string]>(() =>
    Promise.resolve(stored),
  );
  const calls = stubFetch(handlers);
  const hook = renderHook(() => useRunStream({ base: BASE, onEnd }));
  return { ...hook, onEnd, calls };
}

describe('useRunStream', () => {
  it('folds the frames into the live run and drops it once the stored thread is read', async () => {
    const s = liveStream();
    const { result, onEnd } = setup({ [SEND('c1')]: () => s.response });
    let started = false;
    await act(async () => {
      started = await result.current.send('c1', 'How is the sprint?');
    });
    expect(started).toBe(true);
    expect(result.current.running).toBe(true);
    expect(result.current.live?.userText).toBe('How is the sprint?');

    await actSync(() => {
      s.frame('message', { id: 'm1', role: 'user' });
      s.frame('run', { runId: 'r1' });
      s.frame('tool', {
        callId: 't1',
        name: 'get_burndown',
        status: 'started',
        summary: 'Checking burndown',
      });
      s.frame('tool', {
        callId: 't1',
        name: 'get_burndown',
        status: 'done',
        summary: 'Checked burndown',
      });
      s.frame('delta', { text: 'The sprint is ' });
      s.frame('delta', { text: 'on track.' });
      s.frame('proposal', { id: 'p1' });
      s.frame('notice', { text: 'Heads up', link: '/settings/models' });
      s.frame('notice', { text: 'No link', link: '//evil.example/x' });
    });
    await waitFor(() => expect(result.current.live?.text).toBe('The sprint is on track.'));
    const live = result.current.live;
    expect(live?.runId).toBe('r1');
    expect(live?.userMessageId).toBe('m1');
    expect(live?.tools).toEqual([{ callId: 't1', summary: 'Checked burndown', status: 'done' }]);
    expect(live?.proposals).toBe(1);
    expect(live?.notices).toEqual([
      { text: 'Heads up', link: { href: '/settings/models', label: 'Connect a model' } },
      { text: 'No link' },
    ]);

    await actSync(() => {
      s.frame('done', { status: 'succeeded' });
    });
    await waitFor(() => expect(result.current.live).toBeUndefined());
    expect(onEnd).toHaveBeenCalledWith(
      { status: 'succeeded', noticed: true, notice: 'Heads up' },
      'c1',
    );
    expect(result.current.running).toBe(false);
    expect(result.current.problem).toBeUndefined();
  });

  it('a retract frame drops the provisional text and the regenerated text replaces it', async () => {
    const s = liveStream();
    const { result } = setup({ [SEND('c1')]: () => s.response });
    await act(async () => {
      await result.current.send('c1', 'burndown?');
    });
    await actSync(() => {
      s.frame('delta', { text: 'We have 99 points left.' });
    });
    await waitFor(() => expect(result.current.live?.text).toBe('We have 99 points left.'));
    await actSync(() => {
      s.frame('retract', { reason: 'number_check' });
    });
    await waitFor(() => expect(result.current.live?.text).toBe(''));
    expect(result.current.live?.correcting).toBe(true);
    await actSync(() => {
      s.frame('delta', { text: 'We have 42 points left.' });
    });
    await waitFor(() => expect(result.current.live?.text).toBe('We have 42 points left.'));
    expect(result.current.live?.correcting).toBe(false);
  });

  it('refuses a busy thread (409) and a rate limit (429) with a clear problem and no live run', async () => {
    const { result } = setup({
      [SEND('busy')]: () => errorResponse('invalid_state', 409),
      [SEND('fast')]: () => errorResponse('rate_limited', 429, { retryAfterMs: 12_000 }),
    });
    let started = true;
    await act(async () => {
      started = await result.current.send('busy', 'hi');
    });
    expect(started).toBe(false);
    expect(result.current.problem).toMatch(/still answering/);
    expect(result.current.live).toBeUndefined();
    await act(async () => {
      started = await result.current.send('fast', 'hi');
    });
    expect(started).toBe(false);
    expect(result.current.problem).toMatch(/too fast. Try again in 12 seconds/);
  });

  it('treats a stream that ends without done as a lost connection, not a spinner', async () => {
    const s = liveStream();
    const { result, onEnd } = setup({ [SEND('c1')]: () => s.response });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    await actSync(() => {
      s.frame('delta', { text: 'Partial' });
      s.end();
    });
    await waitFor(() => expect(onEnd).toHaveBeenCalled());
    expect(onEnd.mock.calls[0]?.[0].status).toBe('lost');
    expect(result.current.running).toBe(false);
    expect(result.current.problem).toMatch(/connection to Anson was lost/);
  });

  it('treats a read error as a lost connection too', async () => {
    const s = liveStream();
    const { result, onEnd } = setup({ [SEND('c1')]: () => s.response });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    await actSync(() => {
      s.fail();
    });
    await waitFor(() => expect(onEnd).toHaveBeenCalled());
    expect(result.current.problem).toMatch(/lost/);
    expect(result.current.running).toBe(false);
  });

  it.each([
    ['failed', /could not finish this answer/],
    ['budget_exceeded', /token budget is used up/],
    ['paused', /Anson is paused/],
  ])('says why a %s run stopped when the server sent no notice', async (status, text) => {
    const s = liveStream();
    const { result } = setup({ [SEND('c1')]: () => s.response });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    await actSync(() => {
      s.frame('done', { status });
    });
    await waitFor(() => expect(result.current.problem).toMatch(text));
    expect(result.current.running).toBe(false);
  });

  it('adds no second message when the server already sent a notice, or when the run was cancelled', async () => {
    for (const [status, withNotice] of [
      ['failed', true],
      ['cancelled', false],
    ] as const) {
      const s = liveStream();
      const { result, onEnd, unmount } = setup({ [SEND('c1')]: () => s.response });
      await act(async () => {
        await result.current.send('c1', 'hi');
      });
      await actSync(() => {
        if (withNotice) s.frame('notice', { text: 'The model provider could not be reached.' });
        s.frame('done', { status });
      });
      await waitFor(() => expect(onEnd).toHaveBeenCalled());
      expect(result.current.problem).toBeUndefined();
      unmount();
    }
  });

  it('keeps the live text and says so when the stored thread cannot be read', async () => {
    const s = liveStream();
    const { result } = setup({ [SEND('c1')]: () => s.response }, false);
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    await actSync(() => {
      s.frame('delta', { text: 'Answer' });
      s.frame('done', { status: 'succeeded' });
    });
    await waitFor(() => expect(result.current.problem).toMatch(/saved answer could not be loaded/));
    expect(result.current.live?.text).toBe('Answer');
    expect(result.current.running).toBe(false);
  });

  it('detach aborts the stream and ignores its late frames', async () => {
    const s = liveStream();
    const { result, onEnd, calls } = setup({ [SEND('c1')]: () => s.response });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    const signal = calls.find((c) => c.url.endsWith('/messages'))?.signal;
    act(() => result.current.detach());
    expect(signal?.aborted).toBe(true);
    expect(result.current.live).toBeUndefined();
    await actSync(() => {
      s.frame('delta', { text: 'late text' });
      s.frame('done', { status: 'succeeded' });
    });
    await flush();
    expect(result.current.live).toBeUndefined();
    expect(onEnd).not.toHaveBeenCalled();
    expect(s.cancelled()).toBe(true);
  });

  it('unmounting aborts the stream', async () => {
    const s = liveStream();
    const { result, unmount, onEnd, calls } = setup({ [SEND('c1')]: () => s.response });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    unmount();
    expect(calls.find((c) => c.url.endsWith('/messages'))?.signal?.aborted).toBe(true);
    await flush();
    expect(s.cancelled()).toBe(true);
    expect(onEnd).not.toHaveBeenCalled();
  });

  it('a newer send aborts the older stream, whose late frames change nothing', async () => {
    const first = liveStream();
    const second = liveStream();
    const { result } = setup({
      [SEND('c1')]: () => first.response,
      [SEND('c2')]: () => second.response,
    });
    await act(async () => {
      await result.current.send('c1', 'one');
    });
    await act(async () => {
      await result.current.send('c2', 'two');
    });
    await actSync(() => {
      first.frame('delta', { text: 'from the first' });
      second.frame('delta', { text: 'from the second' });
    });
    await waitFor(() => expect(result.current.live?.text).toBe('from the second'));
    expect(result.current.live?.conversationId).toBe('c2');
    expect(first.cancelled()).toBe(true);
  });

  it('stop posts the cancel for the current run, and the stream then ends with done', async () => {
    const s = liveStream();
    const { result, calls } = setup({
      [SEND('c1')]: () => s.response,
      [`POST ${BASE}/runs/r1/cancel`]: () => fakeResponse({ runId: 'r1', status: 'cancelled' }),
    });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    await act(async () => {
      await result.current.stop(); // no run id yet: nothing to cancel
    });
    expect(calls.some((c) => c.url.endsWith('/cancel'))).toBe(false);
    await actSync(() => {
      s.frame('run', { runId: 'r1' });
    });
    await waitFor(() => expect(result.current.live?.runId).toBe('r1'));
    await act(async () => {
      await result.current.stop();
    });
    expect(calls.some((c) => c.url === `${BASE}/runs/r1/cancel`)).toBe(true);
    expect(result.current.problem).toBeUndefined();
  });

  it('says so when stop fails', async () => {
    const s = liveStream();
    const { result } = setup({
      [SEND('c1')]: () => s.response,
      [`POST ${BASE}/runs/r1/cancel`]: () => errorResponse('internal', 500),
    });
    await act(async () => {
      await result.current.send('c1', 'hi');
    });
    await actSync(() => {
      s.frame('run', { runId: 'r1' });
    });
    await waitFor(() => expect(result.current.live?.runId).toBe('r1'));
    await act(async () => {
      await result.current.stop();
    });
    expect(result.current.problem).toMatch(/Could not stop Anson/);
  });
});
