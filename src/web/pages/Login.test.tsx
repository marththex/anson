import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { AuthProvider } from '../app/auth.js';
import { Announcer } from '../components/Announcer.js';
import { Login, safeNext } from './Login.js';
import { bodyOf, errorBody, renderPublic, unauth } from '../../../test/support/web-pages.js';

const ok = (): Response => fakeResponse({ user: { id: 'u1' }, csrfToken: 't' });

async function fill(user: ReturnType<typeof userEvent.setup>, name: string, pw: string) {
  await user.type(await screen.findByLabelText('Username or email'), name);
  await user.type(screen.getByLabelText('Password'), pw);
  await user.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('safeNext', () => {
  it.each([
    ['percent-decoded TAB', '/\t/evil.com'],
    ['CR', '/\r/evil.com'],
    ['LF', '/\n/evil.com'],
    ['leading TAB after slash', '/\t\t/evil.com'],
    ['protocol-relative', '//evil.com'],
    ['triple slash', '///evil.com'],
    ['slash backslash', '/\\evil.com'],
    ['double backslash', '\\\\evil.com'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['absolute URL', 'https://evil.com'],
    ['encoded slashes', '%2F%2Fevil.com'],
    ['space', '/ /evil.com'],
    ['DEL', '/\u007f/evil.com'],
    ['dot segment', '/.//evil.com'],
    ['encoded dot segment', '/%2e//evil.com'],
    ['mixed dot segments', '/./%2e//evil.com'],
    ['parent segment', '/a/..//evil.com'],
    ['empty', ''],
  ])('falls back to / for %s', (_name, raw) => {
    expect(safeNext(raw)).toBe('/');
  });

  it('returns null input as /', () => {
    expect(safeNext(null)).toBe('/');
  });

  it('accepts a same-site path and rebuilds it from the parsed URL', () => {
    expect(safeNext('/ok/path?x=1#h')).toBe('/ok/path?x=1#h');
  });
});

describe('Login', () => {
  it('has labelled fields with autocomplete attributes', async () => {
    renderPublic({}, '/login');
    expect(await screen.findByLabelText('Username or email')).toHaveAttribute(
      'autocomplete',
      'username',
    );
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'current-password');
  });

  it('moves focus to the first empty field and links the error', async () => {
    const user = userEvent.setup();
    renderPublic({}, '/login');
    await user.click(await screen.findByRole('button', { name: 'Sign in' }));
    const field = screen.getByLabelText('Username or email');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription('Enter your username or email.');
  });

  it('signs in, sends the credentials and redirects to a same-site next', async () => {
    const user = userEvent.setup();
    const calls = renderPublic({ 'POST /api/auth/login': ok }, '/login?next=/ok/path%3Fx%3D1');
    await fill(user, 'ann', 'correct horse');
    expect(await screen.findByText('Ok path page')).toBeInTheDocument();
    expect(bodyOf(calls, '/api/auth/login')).toEqual({
      username: 'ann',
      password: 'correct horse',
    });
  });

  it.each(['/%09/evil.com', '/%0A/evil.com', '/%0D/evil.com', '//evil.com', '/%5Cevil.com'])(
    'ignores the off-site next target %s',
    async (target) => {
      const user = userEvent.setup();
      renderPublic({ 'POST /api/auth/login': ok }, `/login?next=${target}`);
      await fill(user, 'ann', 'correct horse');
      expect(await screen.findByText('Home page')).toBeInTheDocument();
    },
  );

  it('shows a generic error, clears the password and focuses the summary', async () => {
    const user = userEvent.setup();
    renderPublic({ 'POST /api/auth/login': () => errorBody('unauthenticated', 401) }, '/login');
    await fill(user, 'ann', 'wrong password');
    const summary = await screen.findByText('Wrong username or password.');
    await waitFor(() => expect(summary.closest('[tabindex="-1"]')).toHaveFocus());
    expect(screen.getByLabelText('Password')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  });

  it('reports the rate limit with the wait time', async () => {
    const user = userEvent.setup();
    renderPublic(
      { 'POST /api/auth/login': () => errorBody('rate_limited', 429, { retryAfterMs: 120000 }) },
      '/login',
    );
    await fill(user, 'ann', 'whatever password');
    expect(
      await screen.findByText('Too many attempts. Try again in 2 minutes.'),
    ).toBeInTheDocument();
  });

  it('tells the user when the session cannot be loaded after a good login', async () => {
    const user = userEvent.setup();
    renderPublic({ 'POST /api/auth/login': ok }, '/login', { sessionStatus: 500 });
    await fill(user, 'ann', 'correct horse');
    expect(
      await screen.findByText('Signed in, but the session could not be loaded. Try again.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('Home page')).not.toBeInTheDocument();
  });

  it('disables the button while signing in', async () => {
    const user = userEvent.setup();
    let release: (r: Response) => void = () => undefined;
    globalThis.fetch = jest.fn((url: string) =>
      url === '/api/auth/login'
        ? new Promise<Response>((resolve) => {
            release = resolve;
          })
        : Promise.resolve(fakeResponse(unauth, 401)),
    ) as unknown as typeof fetch;
    render(
      <MemoryRouter>
        <Announcer>
          <AuthProvider>
            <Login />
          </AuthProvider>
        </Announcer>
      </MemoryRouter>,
    );
    await fill(user, 'ann', 'pw pw pw pw');
    expect(await screen.findByRole('button', { name: 'Signing in' })).toBeDisabled();
    release(fakeResponse(unauth, 401));
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeEnabled();
  });
});
