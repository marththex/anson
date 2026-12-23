import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { createQueryClient } from '../api/query.js';
import { AuthProvider } from '../app/auth.js';
import { Announcer } from '../components/Announcer.js';
import { InviteAccept } from './InviteAccept.js';

interface Call {
  url: string;
  method: string;
  body: unknown;
}

const boardPreview = (role = 'member'): Response =>
  fakeResponse({
    invite: {
      role: 'user',
      expiresAt: '2030-01-02T00:00:00Z',
      board: { key: 'OPS', name: 'Operations', role },
    },
  });

const fail = (code: string, status: number, message = 'Failed'): Response =>
  fakeResponse({ error: { code, message } }, status);

function setup(options: {
  signedIn: boolean;
  preview?: () => Response;
  join?: () => Response;
  accept?: () => Response;
}): Call[] {
  const calls: Call[] = [];
  let signedIn = options.signedIn;
  globalThis.fetch = jest.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    calls.push({
      url,
      method,
      body: init?.body === undefined ? undefined : JSON.parse(init.body as string),
    });
    if (url === '/api/auth/session') {
      return Promise.resolve(
        signedIn
          ? fakeResponse({ csrfToken: 't', user: { id: 'me', role: 'user' } })
          : fail('unauthenticated', 401),
      );
    }
    if (url === '/api/invites/tok') return Promise.resolve((options.preview ?? boardPreview)());
    if (url === '/api/invites/tok/join') {
      return Promise.resolve(
        (
          options.join ??
          (() => fakeResponse({ board: { key: 'OPS', name: 'Operations' }, role: 'member' }))
        )(),
      );
    }
    if (url === '/api/invites/tok/accept') {
      signedIn = true;
      return Promise.resolve((options.accept ?? (() => fakeResponse({ ok: true }, 201)))());
    }
    return Promise.resolve(fail('not_found', 404));
  }) as unknown as typeof fetch;
  const client = createQueryClient({ retry: false });
  render(
    <MemoryRouter initialEntries={['/invite/tok']}>
      <QueryClientProvider client={client}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route path="/invite/:token" element={<InviteAccept />} />
              <Route path="/b/:key/board" element={<p>Board page</p>} />
              <Route path="/login" element={<h1>Sign in</h1>} />
              <Route path="/" element={<p>Home page</p>} />
            </Routes>
          </AuthProvider>
        </Announcer>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return calls;
}

describe('InviteAccept for a board invite', () => {
  it('shows the board and role to a signed-in user and joins with their own account', async () => {
    const user = userEvent.setup();
    const calls = setup({ signedIn: true });
    expect(await screen.findByRole('heading', { name: 'Join Operations' })).toBeInTheDocument();
    expect(screen.getByText(/join Operations as a Member/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Password')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Join board' }));
    expect(await screen.findByText('Board page')).toBeInTheDocument();
    expect(calls.some((c) => c.url === '/api/invites/tok/join' && c.method === 'POST')).toBe(true);
    expect(calls.some((c) => c.url === '/api/invites/tok/accept')).toBe(false);
  });

  it.each([
    ['owner', 'an Owner'],
    ['viewer', 'a Viewer'],
  ])('names the %s role', async (role, text) => {
    setup({ signedIn: true, preview: () => boardPreview(role) });
    expect(await screen.findByText(new RegExp(`as ${text}`))).toBeInTheDocument();
  });

  it('says a 409 plainly: already a member', async () => {
    const user = userEvent.setup();
    setup({
      signedIn: true,
      join: () => fail('invalid_state', 409, 'You are already a member of this board.'),
    });
    await user.click(await screen.findByRole('button', { name: 'Join board' }));
    expect(await screen.findByText('You are already a member of this board.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Join board' })).toBeEnabled();
  });

  it('says a 409 plainly: the invite makes a new account', async () => {
    const user = userEvent.setup();
    setup({
      signedIn: true,
      join: () => fail('invalid_state', 409, 'This invite creates a new account.'),
    });
    await user.click(await screen.findByRole('button', { name: 'Join board' }));
    expect(
      await screen.findByText('This invite cannot be used to join a board with your account.'),
    ).toBeInTheDocument();
  });

  it('shows the dead-link page for a 410 on join', async () => {
    const user = userEvent.setup();
    setup({ signedIn: true, join: () => fail('gone', 410) });
    await user.click(await screen.findByRole('button', { name: 'Join board' }));
    expect(
      await screen.findByRole('heading', { name: 'This link no longer works' }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Ask a board Owner for a new link\./)).toBeInTheDocument();
  });

  it('shows the dead-link page for a 410 on the preview', async () => {
    setup({ signedIn: true, preview: () => fail('gone', 410) });
    expect(
      await screen.findByRole('heading', { name: 'This link no longer works' }),
    ).toBeInTheDocument();
  });

  it('shows a retry message when joining fails otherwise', async () => {
    const user = userEvent.setup();
    setup({ signedIn: true, join: () => fail('internal', 500) });
    await user.click(await screen.findByRole('button', { name: 'Join board' }));
    expect(await screen.findByText('Could not join the board. Try again.')).toBeInTheDocument();
  });

  it('sends one join for a double click', async () => {
    const user = userEvent.setup();
    const calls = setup({ signedIn: true });
    const button = await screen.findByRole('button', { name: 'Join board' });
    await user.dblClick(button);
    await screen.findByText('Board page');
    expect(calls.filter((c) => c.url === '/api/invites/tok/join')).toHaveLength(1);
  });

  it('offers the account form with the board name to a signed-out person', async () => {
    const user = userEvent.setup();
    const calls = setup({ signedIn: false });
    expect(await screen.findByText(/join Operations as a Member/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Join board' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'sign in' })).toHaveAttribute('href', '/login');
    await user.type(screen.getByLabelText('Display name'), 'Ann');
    await user.type(screen.getByLabelText('Username'), 'ann');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(calls.some((c) => c.url === '/api/invites/tok/accept')).toBe(true));
    expect(calls.some((c) => c.url === '/api/invites/tok/join')).toBe(false);
  });
});
