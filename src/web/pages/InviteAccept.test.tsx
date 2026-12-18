import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { AuthProvider } from '../app/auth.js';
import { Announcer } from '../components/Announcer.js';
import { InviteAccept } from './InviteAccept.js';
import { bodyOf, errorBody, gone, renderPublic, unauth } from '../../../test/support/web-pages.js';

const preview = (role = 'user'): Response =>
  fakeResponse({ invite: { role, expiresAt: '2030-01-02T00:00:00Z' } });
const created = (): Response => fakeResponse({ user: { id: 'u1' }, csrfToken: 't' }, 201);
const accept = 'POST /api/invites/tok/accept';

async function fillInvite(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(await screen.findByLabelText('Display name'), 'Ann');
  await user.type(screen.getByLabelText('Username'), 'ann');
  await user.type(screen.getByLabelText('Password'), 'correct horse battery');
}

function serverFields(...fields: Array<{ path: string; message: string }>): Response {
  return errorBody('validation_failed', 422, { fields });
}

describe('InviteAccept', () => {
  it('shows a dead-link message for 410', async () => {
    renderPublic({ 'GET /api/invites/tok': () => fakeResponse(gone, 410) }, '/invite/tok');
    expect(
      await screen.findByRole('heading', { name: 'This link no longer works' }),
    ).toBeInTheDocument();
  });

  it('shows invite details and a labelled form with a username hint', async () => {
    renderPublic({ 'GET /api/invites/tok': () => preview() }, '/invite/tok');
    expect(await screen.findByText(/invited as a user/)).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'new-password');
    expect(screen.getByLabelText('Username')).toHaveAttribute('autocomplete', 'username');
    expect(screen.getByLabelText('Username')).toHaveAccessibleDescription(/3 to 32 letters/);
  });

  it('offers a retry when the preview fails', async () => {
    const user = userEvent.setup();
    let calls = 0;
    renderPublic(
      {
        'GET /api/invites/tok': () =>
          ++calls === 1 ? errorBody('rate_limited', 429, {}) : preview(),
      },
      '/invite/tok',
    );
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/invited as a user/)).toBeInTheDocument();
  });

  it('accepts the invite and signs in', async () => {
    const user = userEvent.setup();
    const calls = renderPublic(
      { 'GET /api/invites/tok': () => preview(), [accept]: created },
      '/invite/tok',
    );
    await fillInvite(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(bodyOf(calls, '/api/invites/tok/accept')).toEqual({
      displayName: 'Ann',
      username: 'ann',
      password: 'correct horse battery',
    });
  });

  it('focuses the first invalid field on client errors', async () => {
    const user = userEvent.setup();
    renderPublic({ 'GET /api/invites/tok': () => preview() }, '/invite/tok');
    await user.click(await screen.findByRole('button', { name: 'Create account' }));
    const field = screen.getByLabelText('Display name');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(
      'Enter a display name of up to 200 characters, without control characters.',
    );
  });

  it('checks the username rule on the client without calling the server', async () => {
    const user = userEvent.setup();
    const calls = renderPublic({ 'GET /api/invites/tok': () => preview() }, '/invite/tok');
    await user.type(await screen.findByLabelText('Display name'), 'Ann');
    await user.type(screen.getByLabelText('Username'), 'a b');
    await user.type(screen.getByLabelText('Password'), 'correct horse battery');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    const field = screen.getByLabelText('Username');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(/Use 3 to 32 letters/);
    expect(calls().some((c) => c[0].endsWith('/accept'))).toBe(false);
  });

  it('reports an email clash on the email field and clears the password', async () => {
    const user = userEvent.setup();
    renderPublic(
      {
        'GET /api/invites/tok': () => preview(),
        [accept]: () => serverFields({ path: 'email', message: 'Already in use.' }),
      },
      '/invite/tok',
    );
    await fillInvite(user);
    await user.type(screen.getByLabelText('Email (optional)'), 'a@b.co');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    const email = screen.getByLabelText('Email (optional)');
    await waitFor(() => expect(email).toHaveFocus());
    expect(email).toHaveAccessibleDescription('That email is already in use.');
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('replaces the server Invalid value text on username and password 422s', async () => {
    const user = userEvent.setup();
    renderPublic(
      {
        'GET /api/invites/tok': () => preview(),
        [accept]: () =>
          serverFields(
            { path: 'username', message: 'Invalid value.' },
            { path: 'password', message: 'Invalid value.' },
          ),
      },
      '/invite/tok',
    );
    await fillInvite(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    const username = screen.getByLabelText('Username');
    await waitFor(() => expect(username).toHaveFocus());
    expect(username).toHaveAccessibleDescription(/Use 3 to 32 letters/);
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(
      /The password must be 10 to 128 characters\./,
    );
    expect(screen.queryByText('Invalid value.')).not.toBeInTheDocument();
  });

  it('maps a taken username', async () => {
    const user = userEvent.setup();
    renderPublic(
      {
        'GET /api/invites/tok': () => preview(),
        [accept]: () => serverFields({ path: 'username', message: 'Already in use.' }),
      },
      '/invite/tok',
    );
    await fillInvite(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findAllByText('That username is already taken.')).not.toHaveLength(0);
  });

  it('reports the rate limit on accept', async () => {
    const user = userEvent.setup();
    renderPublic(
      {
        'GET /api/invites/tok': () => preview(),
        [accept]: () => errorBody('rate_limited', 429, { retryAfterMs: 900000 }),
      },
      '/invite/tok',
    );
    await fillInvite(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(
      await screen.findByText('Too many attempts. Try again in 15 minutes.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('switches to the dead-link message when accept returns 410', async () => {
    const user = userEvent.setup();
    renderPublic(
      { 'GET /api/invites/tok': () => preview(), [accept]: () => fakeResponse(gone, 410) },
      '/invite/tok',
    );
    await fillInvite(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(
      await screen.findByRole('heading', { name: 'This link no longer works' }),
    ).toBeInTheDocument();
  });

  it('offers a sign-in link when the session cannot be loaded after accepting', async () => {
    const user = userEvent.setup();
    renderPublic({ 'GET /api/invites/tok': () => preview(), [accept]: created }, '/invite/tok', {
      sessionStatus: 500,
    });
    await fillInvite(user);
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText(/account was created/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('ignores a stale preview response for a previous token', async () => {
    const user = userEvent.setup();
    let releaseA: (r: Response) => void = () => undefined;
    globalThis.fetch = jest.fn((url: string) => {
      if (url === '/api/invites/a') {
        return new Promise<Response>((resolve) => {
          releaseA = resolve;
        });
      }
      if (url === '/api/invites/b') return Promise.resolve(preview('user'));
      return Promise.resolve(fakeResponse(unauth, 401));
    }) as unknown as typeof fetch;
    render(
      <MemoryRouter initialEntries={['/invite/a']}>
        <Announcer>
          <AuthProvider>
            <Link to="/invite/b">Other invite</Link>
            <Routes>
              <Route path="/invite/:token" element={<InviteAccept />} />
            </Routes>
          </AuthProvider>
        </Announcer>
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('link', { name: 'Other invite' }));
    expect(await screen.findByText(/invited as a user/)).toBeInTheDocument();
    releaseA(preview('admin'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.getByText(/invited as a user/)).toBeInTheDocument();
    expect(screen.queryByText(/invited as an admin/)).not.toBeInTheDocument();
  });
});
