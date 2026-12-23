import { fakeResponse } from '../api/fakeResponse.js';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router';
import { createQueryClient } from '../api/query.js';
import { AuthProvider } from './auth.js';
import { AppRoutes } from './router.js';

function mockSession(signedIn: boolean): void {
  globalThis.fetch = jest.fn(() =>
    Promise.resolve(
      signedIn
        ? fakeResponse({ csrfToken: 't', user: { id: 'u1' } })
        : fakeResponse({ error: { code: 'unauthenticated', message: 'No' } }, 401),
    ),
  );
}

function renderAt(path: string): void {
  render(
    <MemoryRouter initialEntries={[path]}>
      <QueryClientProvider client={createQueryClient({ retry: false })}>
        <AuthProvider>
          <AppRoutes />
        </AuthProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('router', () => {
  it('offers to create the first board to a signed-in user with none', async () => {
    globalThis.fetch = jest.fn((url: string) =>
      Promise.resolve(
        url === '/api/boards'
          ? fakeResponse({ items: [], nextCursor: null })
          : fakeResponse({ csrfToken: 't', user: { id: 'u1' } }),
      ),
    ) as typeof fetch;
    renderAt('/');
    expect(
      await screen.findByRole('heading', { name: 'Create your first board' }),
    ).toBeInTheDocument();
  });

  it('sends a signed-out user at / to login', async () => {
    mockSession(false);
    renderAt('/');
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it.each([
    ['/invite/abc', 'Accept invite'],
    ['/reset/abc', 'Reset password'],
  ])('renders %s', async (path, title) => {
    mockSession(false);
    renderAt(path);
    expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
  });

  it('renders the setup form at /setup', async () => {
    globalThis.fetch = jest.fn((url: string) =>
      Promise.resolve(
        url === '/api/setup/status'
          ? fakeResponse({ needsSetup: true })
          : fakeResponse({ error: { code: 'unauthenticated', message: 'No' } }, 401),
      ),
    ) as typeof fetch;
    renderAt('/setup');
    expect(await screen.findByLabelText('Setup code')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create admin account' })).toBeInTheDocument();
  });

  it('shows a retry, not the login page, when the session check fails', async () => {
    globalThis.fetch = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse({ error: { code: 'internal', message: 'x' } }, 500))
      .mockRejectedValueOnce(new TypeError('network'))
      .mockResolvedValueOnce(fakeResponse({ csrfToken: 't', user: { id: 'u1' } }))
      .mockResolvedValue(fakeResponse({ items: [], nextCursor: null }));
    renderAt('/');
    const retry = await screen.findByRole('button', { name: 'Retry' });
    expect(screen.queryByRole('heading', { name: 'Sign in' })).not.toBeInTheDocument();
    await userEvent.click(retry);
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByRole('heading', { name: 'Create your first board' }),
    ).toBeInTheDocument();
  });

  it('renders Not found for unknown routes', async () => {
    mockSession(false);
    renderAt('/nope');
    expect(await screen.findByRole('heading', { name: 'Not found' })).toBeInTheDocument();
  });
});
