import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { Announcer } from '../../components/Announcer.js';
import { invalidateAnsonPrompts } from '../anson/AnsonOff.js';
import { errorResponse, flush, stubFetch } from '../wizard/wizardTestKit.js';
import type { Handler } from '../wizard/wizardTestKit.js';
import { AnsonStatus } from './AnsonStatus.js';

const PROMPTS = 'GET /api/boards/OPS/anson/prompts';
const STATUS = 'GET /api/boards/OPS/anson/status';

const prompts = (modelConnected = true): Response =>
  fakeResponse({ prompts: [], modelConnected, paused: false });
const status = (extra: object = {}): Response =>
  fakeResponse({
    mode: 'supervised',
    paused: false,
    canPause: true,
    budget: { dayTokens: 1000, usedTokens: 420, percent: 42 },
    ...extra,
  });

function mount(role: string, handlers: Record<string, Handler>, boardKey: string | null = 'OPS') {
  const client = createQueryClient({ retry: false });
  const calls = stubFetch({
    'GET /api/auth/session': () => fakeResponse({ csrfToken: 't', user: { id: 'u1', role } }),
    ...handlers,
  });
  render(
    <MemoryRouter>
      <Announcer>
        <AuthProvider>
          <QueryClientProvider client={client}>
            <AnsonStatus boardKey={boardKey ?? undefined} />
          </QueryClientProvider>
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
  return { calls, client };
}

describe('AnsonStatus: model not connected (REQ-CHAT-06)', () => {
  it('clears at once when the model settings invalidate the prompts answer', async () => {
    let connected = false;
    const { client } = mount('admin', {
      [PROMPTS]: () => prompts(connected),
      [STATUS]: () => status(),
    });
    expect(await screen.findByText(/Anson is off/)).toBeInTheDocument();
    connected = true;
    await act(async () => {
      await invalidateAnsonPrompts(client);
    });
    await waitFor(() => expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument());
  });

  it('shows Anson off with a Connect a model link to an admin', async () => {
    mount('admin', { [PROMPTS]: () => prompts(false), [STATUS]: () => status() });
    expect(await screen.findByText(/Anson is off: no model is connected/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
    expect(screen.getByText(/the board works as usual/)).toBeInTheDocument();
  });

  it('shows Anson off even when the status cannot be read', async () => {
    mount('admin', {
      [PROMPTS]: () => prompts(false),
      [STATUS]: () => errorResponse('internal', 500),
    });
    expect(await screen.findByText(/Anson is off/)).toBeInTheDocument();
    expect(screen.queryByText(/of today's budget/)).not.toBeInTheDocument();
  });

  it('tells another user to ask an admin, with no link to a page they cannot open', async () => {
    mount('user', { [PROMPTS]: () => prompts(false), [STATUS]: () => status() });
    expect(await screen.findByText(/Ask an admin to connect a model/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Connect a model' })).not.toBeInTheDocument();
  });

  it('shows nothing off a board, while loading and when nothing can be read', async () => {
    const off = mount('admin', {}, null);
    await flush();
    expect(off.calls.some((c) => c.url.includes('/anson/'))).toBe(false);
    expect(screen.queryByRole('heading', { name: 'Anson' })).not.toBeInTheDocument();
  });

  it('shows nothing when neither answer can be read', async () => {
    const { calls } = mount('admin', {
      [PROMPTS]: () => errorResponse('internal', 500),
      [STATUS]: () => errorResponse('internal', 500),
    });
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/status'))).toBe(true));
    await flush();
    expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Anson' })).not.toBeInTheDocument();
  });
});

describe('AnsonStatus: mode, pause and budget (REQ-UI-02#1, REQ-AUTO-10, REQ-AUTO-12#3)', () => {
  it('shows the mode, Active, a meter and "42% of today\'s budget"', async () => {
    mount('user', { [PROMPTS]: () => prompts(), [STATUS]: () => status() });
    expect(await screen.findByText('Mode: Supervised')).toBeInTheDocument();
    expect(screen.getByText('Active')).toBeInTheDocument();
    expect(screen.getByText("42% of today's budget")).toBeInTheDocument();
    const meter = screen.getByRole('meter', { name: "Share of today's token budget used" });
    expect(meter).toHaveAttribute('value', '42');
    expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause Anson' })).toBeEnabled();
  });

  it('shows Paused with a Resume button, and Resume runs anson.resume then reads the status again', async () => {
    let paused = true;
    const { calls } = mount('user', {
      [PROMPTS]: () => prompts(),
      [STATUS]: () => status({ paused }),
      'POST /api/boards/OPS/commands/anson.resume': () => {
        paused = false;
        return fakeResponse({ status: 'applied', value: { paused: false, changed: true } });
      },
    });
    expect(await screen.findByText(/^Paused:/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Resume Anson' }));
    expect(await screen.findByText('Active')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pause Anson' })).toBeInTheDocument();
    const resume = calls.find((c) => c.url.endsWith('/commands/anson.resume'));
    expect(resume?.method).toBe('POST');
    expect(resume?.body).toEqual({ input: {} });
  });

  it('Pause runs anson.pause', async () => {
    let paused = false;
    const { calls } = mount('user', {
      [PROMPTS]: () => prompts(),
      [STATUS]: () => status({ paused }),
      'POST /api/boards/OPS/commands/anson.pause': () => {
        paused = true;
        return fakeResponse({ status: 'applied', value: { paused: true, changed: true } });
      },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Pause Anson' }));
    expect(await screen.findByText(/^Paused:/)).toBeInTheDocument();
    expect(calls.some((c) => c.url.endsWith('/commands/anson.pause'))).toBe(true);
  });

  it('offers a Viewer no Pause button but still shows the state and budget', async () => {
    mount('user', {
      [PROMPTS]: () => prompts(),
      [STATUS]: () => status({ canPause: false, paused: true }),
    });
    expect(await screen.findByText(/^Paused:/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Anson$/ })).not.toBeInTheDocument();
    expect(screen.getByText("42% of today's budget")).toBeInTheDocument();
  });

  it('says so when the pause fails, and keeps the button', async () => {
    mount('user', {
      [PROMPTS]: () => prompts(),
      [STATUS]: () => status(),
      'POST /api/boards/OPS/commands/anson.pause': () => errorResponse('invalid_state', 409),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Pause Anson' }));
    expect(await screen.findByText(/could not be paused/)).toHaveAttribute('role', 'alert');
    expect(screen.getByRole('button', { name: 'Pause Anson' })).toBeEnabled();
  });
});
