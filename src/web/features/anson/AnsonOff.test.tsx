import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { fakeResponse } from '../../api/fakeResponse.js';
import { createQueryClient } from '../../api/query.js';
import { AuthProvider } from '../../app/auth.js';
import { Announcer } from '../../components/Announcer.js';
import { errorResponse, stubFetch, flush } from '../wizard/wizardTestKit.js';
import { AnsonStatus, invalidateAnsonPrompts } from './AnsonOff.js';

function mount(role: string, prompts: () => Response, boardKey: string | null = 'OPS') {
  const calls = stubFetch({
    'GET /api/auth/session': () => fakeResponse({ csrfToken: 't', user: { id: 'u1', role } }),
    'GET /api/boards/OPS/anson/prompts': prompts,
  });
  render(
    <MemoryRouter>
      <Announcer>
        <AuthProvider>
          <QueryClientProvider client={createQueryClient({ retry: false })}>
            <AnsonStatus boardKey={boardKey ?? undefined} />
          </QueryClientProvider>
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
  return calls;
}

describe('AnsonStatus (sidebar)', () => {
  it('clears at once when the model settings invalidate the prompts answer', async () => {
    let connected = false;
    const client = createQueryClient({ retry: false });
    stubFetch({
      'GET /api/auth/session': () =>
        fakeResponse({ csrfToken: 't', user: { id: 'u1', role: 'admin' } }),
      'GET /api/boards/OPS/anson/prompts': () =>
        fakeResponse({ prompts: [], modelConnected: connected, paused: false }),
    });
    render(
      <MemoryRouter>
        <Announcer>
          <AuthProvider>
            <QueryClientProvider client={client}>
              <AnsonStatus boardKey="OPS" />
            </QueryClientProvider>
          </AuthProvider>
        </Announcer>
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Anson is off/)).toBeInTheDocument();
    connected = true;
    await act(async () => {
      await invalidateAnsonPrompts(client);
    });
    await waitFor(() => expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument());
  });

  it('shows Anson off with a Connect a model link to an admin when no model is connected', async () => {
    mount('admin', () => fakeResponse({ prompts: [], modelConnected: false, paused: false }));
    expect(await screen.findByText(/Anson is off: no model is connected/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Connect a model' })).toHaveAttribute(
      'href',
      '/settings/models',
    );
    expect(screen.getByText(/the board works as usual/)).toBeInTheDocument();
  });

  it('tells another user to ask an admin, with no link to a page they cannot open', async () => {
    mount('user', () => fakeResponse({ prompts: [], modelConnected: false, paused: false }));
    expect(await screen.findByText(/Ask an admin to connect a model/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Connect a model' })).not.toBeInTheDocument();
  });

  it('shows nothing while a model is connected, while loading, on an error and off a board', async () => {
    const calls = mount('admin', () =>
      fakeResponse({ prompts: [], modelConnected: true, paused: false }),
    );
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/prompts'))).toBe(true));
    await flush();
    expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument();
  });

  it('shows nothing when the prompts cannot be read', async () => {
    const calls = mount('admin', () => errorResponse('internal', 500));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/prompts'))).toBe(true));
    await flush();
    expect(screen.queryByText(/Anson is off/)).not.toBeInTheDocument();
  });

  it('asks nothing without a board', async () => {
    const calls = mount('admin', () => fakeResponse({}), null);
    await flush();
    expect(calls.some((c) => c.url.endsWith('/prompts'))).toBe(false);
  });
});
