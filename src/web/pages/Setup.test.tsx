import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { fakeResponse } from '../api/fakeResponse.js';
import { api } from '../api/client.js';
import { AuthProvider } from '../app/auth.js';
import { QueryClientProvider } from '@tanstack/react-query';
import { createQueryClient } from '../api/query.js';
import { Announcer } from '../components/Announcer.js';
import { Setup } from './Setup.js';
import { Login } from './Login.js';
import { bodyOf, errorBody, renderPublic } from '../../../test/support/web-pages.js';

const needs = (needsSetup: boolean): Response => fakeResponse({ needsSetup });
const created = (): Response =>
  fakeResponse(
    {
      user: { id: 'u1', displayName: 'Ada Admin', role: 'admin' },
      csrfToken: 't',
      wizard: { step: 'model', done: ['admin'], skipped: [] },
    },
    201,
  );
const adminSession = (): Response =>
  fakeResponse({ csrfToken: 't', user: { id: 'u1', displayName: 'Ada Admin', role: 'admin' } });
const wizard = (step: string, done: string[]): Response =>
  fakeResponse({ step, done, skipped: [] });
const post = 'POST /api/setup/admin';

function setupRoutes() {
  return (
    <>
      <Route
        path="/setup"
        element={
          <QueryClientProvider client={createQueryClient({ retry: false })}>
            <Setup />
          </QueryClientProvider>
        }
      />
      <Route path="/b/:key/board" element={<p>Board page</p>} />
      <Route path="/login" element={<Login />} />
    </>
  );
}

function renderSetup(handlers: Record<string, () => Response | Promise<Response>>) {
  // Step 2 shows the Models tab, which reads the providers and the tier mapping.
  const models = {
    'GET /api/admin/providers': () => fakeResponse({ providers: [] }),
    'GET /api/admin/tiers': () => fakeResponse({ tiers: [], modelConnected: false }),
  };
  return renderPublic({ ...models, ...handlers }, '/setup', { extraRoutes: setupRoutes() });
}

async function fill(user: ReturnType<typeof userEvent.setup>, code = 'ABCD-1234'): Promise<void> {
  await user.type(await screen.findByLabelText('Setup code'), code);
  await user.type(screen.getByLabelText('Display name'), 'Ada Admin');
  await user.type(screen.getByLabelText('Username'), 'ada');
  await user.type(screen.getByLabelText('Password'), 'correct horse battery');
}

describe('Setup', () => {
  it('creates the admin and moves to the model step', async () => {
    const user = userEvent.setup();
    const calls = renderSetup({ 'GET /api/setup/status': () => needs(true), [post]: created });
    expect(await screen.findByText('Step 1 of 5: Create the admin account')).toBeInTheDocument();
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    const heading = await screen.findByRole('heading', { name: 'Connect a model' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByText('Step 2 of 5: Connect a model')).toBeInTheDocument();
    expect(bodyOf(calls, '/api/setup/admin')).toEqual({
      code: 'ABCD-1234',
      displayName: 'Ada Admin',
      username: 'ada',
      password: 'correct horse battery',
    });
  });

  it('never writes the setup code or password to web storage', async () => {
    const user = userEvent.setup();
    const setItem = jest.spyOn(Storage.prototype, 'setItem');
    renderSetup({ 'GET /api/setup/status': () => needs(true), [post]: created });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    await screen.findByRole('heading', { name: 'Connect a model' });
    expect(setItem).not.toHaveBeenCalled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    setItem.mockRestore();
  });

  it('checks the email shape before sending', async () => {
    const user = userEvent.setup();
    const calls = renderSetup({ 'GET /api/setup/status': () => needs(true) });
    await fill(user);
    await user.type(screen.getByLabelText('Email (optional)'), 'not-an-email');
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    const email = screen.getByLabelText('Email (optional)');
    await waitFor(() => expect(email).toHaveFocus());
    expect(email).toHaveAccessibleDescription(/Enter a valid email address/);
    expect(calls().some((c) => c[0] === '/api/setup/admin')).toBe(false);
  });

  it('uses the CSRF token from the 201 body on later requests', async () => {
    const user = userEvent.setup();
    const calls = renderSetup({
      'GET /api/setup/status': () => needs(true),
      [post]: () =>
        fakeResponse(
          {
            user: { id: 'u1', displayName: 'Ada Admin', role: 'admin' },
            csrfToken: 'fresh-token',
            wizard: { step: 'model', done: ['admin'], skipped: [] },
          },
          201,
        ),
      'GET /api/auth/session': () =>
        fakeResponse({ csrfToken: 'fresh-token', user: { id: 'u1', role: 'admin' } }),
      'PUT /api/probe': () => fakeResponse({}),
    });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    await screen.findByRole('heading', { name: 'Connect a model' });
    await api.request('PUT', '/api/probe', { body: {} });
    const probe = calls().find((c) => c[0] === '/api/probe');
    expect((probe?.[1]?.headers as Record<string, string>)['X-CSRF-Token']).toBe('fresh-token');
  });

  it('offers sign in when the session cannot be loaded after creation', async () => {
    const user = userEvent.setup();
    renderPublic({ 'GET /api/setup/status': () => needs(true), [post]: created }, '/setup', {
      extraRoutes: setupRoutes(),
      sessionStatus: 500,
    });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    const heading = await screen.findByRole('heading', { name: 'Admin account created' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('shows client errors linked with aria-describedby and focuses the first field', async () => {
    const user = userEvent.setup();
    renderSetup({ 'GET /api/setup/status': () => needs(true) });
    await user.click(await screen.findByRole('button', { name: 'Create admin account' }));
    const code = screen.getByLabelText('Setup code');
    await waitFor(() => expect(code).toHaveFocus());
    expect(code).toHaveAccessibleDescription(/Enter the setup code/);
    expect(screen.getByLabelText('Password')).toHaveAccessibleDescription(
      /10 to 128 characters.*The password must be 10 to 128/,
    );
  });

  it('maps server validation errors to fields', async () => {
    const user = userEvent.setup();
    renderSetup({
      'GET /api/setup/status': () => needs(true),
      [post]: () =>
        errorBody('validation_failed', 422, {
          fields: [{ path: 'username', message: 'Already in use.' }],
        }),
    });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    const field = screen.getByLabelText('Username');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(/That username is not available/);
    expect(field).toBeInvalid();
    expect(screen.getByLabelText('Password')).toHaveValue('');
  });

  it('says the setup code is wrong on 403 and focuses the code field', async () => {
    const user = userEvent.setup();
    renderSetup({
      'GET /api/setup/status': () => needs(true),
      [post]: () => errorBody('forbidden', 403),
    });
    await fill(user, 'WRONG-CODE');
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    const code = screen.getByLabelText('Setup code');
    await waitFor(() => expect(code).toHaveFocus());
    expect(code).toHaveAccessibleDescription(/The setup code is not correct/);
    expect(code).toHaveValue('');
    expect(screen.getByLabelText('Display name')).toHaveValue('Ada Admin');
  });

  it('shows the wait on 429', async () => {
    const user = userEvent.setup();
    renderSetup({
      'GET /api/setup/status': () => needs(true),
      [post]: () => errorBody('rate_limited', 429, { retryAfterMs: 120000 }),
    });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    const alert = await screen.findByText('Too many attempts. Try again in 2 minutes.');
    const summary = alert.closest('[role="alert"]');
    expect(summary).toBeInTheDocument();
    await waitFor(() => expect(summary).toHaveFocus());
  });

  it('goes to login when setup is already done (status)', async () => {
    renderSetup({ 'GET /api/setup/status': () => needs(false) });
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('goes to login when the admin endpoint answers 404', async () => {
    const user = userEvent.setup();
    renderSetup({
      'GET /api/setup/status': () => needs(true),
      [post]: () => errorBody('not_found', 404),
    });
    await fill(user);
    await user.click(screen.getByRole('button', { name: 'Create admin account' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('resumes at the server step for a signed-in admin after a reload', async () => {
    renderSetup({
      'GET /api/auth/session': adminSession,
      'GET /api/setup/status': () => needs(false),
      'GET /api/setup/wizard': () => wizard('board', ['admin', 'model']),
      'GET /api/boards': () => fakeResponse({ items: [] }),
    });
    const heading = await screen.findByRole('heading', { name: 'Create the first board' });
    expect(heading).toHaveFocus();
    const progress = screen.getByRole('navigation', { name: 'Setup progress' });
    expect(within(progress).getByText('Step 3 of 5: Create the first board')).toBeInTheDocument();
    expect(within(progress).getByText('Create the admin account (done)')).toBeInTheDocument();
  });

  it('sends a signed-in non-admin through login on to the home page', async () => {
    renderSetup({
      'GET /api/auth/session': () =>
        fakeResponse({ csrfToken: 't', user: { id: 'u2', role: 'user' } }),
      'GET /api/setup/status': () => needs(false),
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('goes to login when the wizard read is forbidden', async () => {
    renderSetup({
      'GET /api/auth/session': adminSession,
      'GET /api/setup/status': () => needs(false),
      'GET /api/setup/wizard': () => errorBody('forbidden', 403),
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('shows the retry page when the wizard read fails', async () => {
    renderSetup({
      'GET /api/auth/session': adminSession,
      'GET /api/setup/status': () => needs(false),
      'GET /api/setup/wizard': () => errorBody('internal', 500),
    });
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('shows the retry page for a malformed 200 body', async () => {
    renderSetup({ 'GET /api/setup/status': () => fakeResponse('<html></html>') });
    const heading = await screen.findByRole('heading', { name: 'Set up Anson' });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('offers a retry when the status check fails', async () => {
    const user = userEvent.setup();
    let count = 0;
    renderSetup({
      'GET /api/setup/status': () => (++count === 1 ? errorBody('internal', 500) : needs(true)),
    });
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('Setup code')).toBeInTheDocument();
  });

  it('ignores a status response that arrives after unmount', async () => {
    let release: (res: Response) => void = () => undefined;
    const slow = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    globalThis.fetch = ((url: string) => {
      calls.push(url);
      if (url === '/api/auth/session') return Promise.resolve(adminSession());
      return slow;
    }) as typeof fetch;
    const view = render(
      <MemoryRouter initialEntries={['/setup']}>
        <Announcer>
          <AuthProvider>
            <Routes>
              <Route path="/setup" element={<Setup />} />
            </Routes>
          </AuthProvider>
        </Announcer>
      </MemoryRouter>,
    );
    await waitFor(() => expect(calls).toContain('/api/setup/status'));
    view.unmount();
    await act(async () => {
      release(needs(false));
      await slow;
    });
    expect(calls).not.toContain('/api/setup/wizard');
  });
});
