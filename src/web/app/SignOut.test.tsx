import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { AuthProvider } from './auth.js';
import { SignOut } from './SignOut.js';
import { Announcer } from '../components/Announcer.js';

function setup(logout: () => Response): jest.Mock {
  let signedIn = true;
  const fetchMock = jest.fn((url: string, init?: RequestInit) => {
    if (url === '/api/auth/logout' && init?.method === 'POST') {
      const res = logout();
      if (res.ok) signedIn = false;
      return Promise.resolve(res);
    }
    return Promise.resolve(
      signedIn
        ? fakeResponse({ csrfToken: 't', user: { id: 'u1' } })
        : fakeResponse({ error: { code: 'unauthenticated', message: 'No' } }, 401),
    );
  });
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  render(
    <MemoryRouter initialEntries={['/settings/account']}>
      <Announcer>
        <AuthProvider>
          <SignOut />
          <Routes>
            <Route path="/login" element={<h1>Sign in</h1>} />
            <Route path="*" element={<p>Inside</p>} />
          </Routes>
        </AuthProvider>
      </Announcer>
    </MemoryRouter>,
  );
  return fetchMock;
}

describe('SignOut', () => {
  it('posts the logout with the CSRF token and shows the login page', async () => {
    const fetchMock = setup(() => fakeResponse({ ok: true }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    const calls = fetchMock.mock.calls as [string, RequestInit | undefined][];
    const call = calls.find(([url]) => url === '/api/auth/logout');
    expect(call?.[1]?.headers).toMatchObject({ 'X-CSRF-Token': 't' });
    expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument();
  });

  it('forgets the wizard board in this tab', async () => {
    window.sessionStorage.setItem(
      'anson.wizardBoard',
      JSON.stringify({ userId: 'u1', key: 'OPS' }),
    );
    setup(() => fakeResponse({ ok: true }));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem('anson.wizardBoard')).toBeNull();
  });

  it('shows an alert and stays signed in when the server fails', async () => {
    setup(() => fakeResponse({ error: { code: 'internal', message: 'x' } }, 500));
    await userEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('Could not sign out. Try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeEnabled();
  });
});
