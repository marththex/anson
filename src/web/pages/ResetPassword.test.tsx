import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fakeResponse } from '../api/fakeResponse.js';
import { bodyOf, errorBody, gone, renderPublic } from '../../../test/support/web-pages.js';

const ok = (): Response => fakeResponse({ user: { id: 'u1' }, csrfToken: 't' });
const GOOD = 'correct horse battery';

async function type(user: ReturnType<typeof userEvent.setup>, a: string, b: string) {
  await user.type(await screen.findByLabelText('New password'), a);
  await user.type(screen.getByLabelText('Confirm new password'), b);
  await user.click(screen.getByRole('button', { name: 'Set password' }));
}

describe('ResetPassword', () => {
  it('has new-password autocomplete on both fields', async () => {
    renderPublic({}, '/reset/tok');
    expect(await screen.findByLabelText('New password')).toHaveAttribute(
      'autocomplete',
      'new-password',
    );
    expect(screen.getByLabelText('Confirm new password')).toHaveAttribute(
      'autocomplete',
      'new-password',
    );
  });

  it('flags a mismatch without calling the server', async () => {
    const user = userEvent.setup();
    const calls = renderPublic({}, '/reset/tok');
    await type(user, GOOD, 'different horse battery');
    const confirm = screen.getByLabelText('Confirm new password');
    await waitFor(() => expect(confirm).toHaveFocus());
    expect(confirm).toHaveAccessibleDescription('The two passwords do not match.');
    expect(calls().some((c) => c[0] === '/api/auth/reset/tok')).toBe(false);
  });

  it('sends only the password and signs in', async () => {
    const user = userEvent.setup();
    const calls = renderPublic({ 'POST /api/auth/reset/tok': ok }, '/reset/tok');
    await type(user, GOOD, GOOD);
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(bodyOf(calls, '/api/auth/reset/tok')).toEqual({ password: GOOD });
  });

  it('shows the dead-link message on 410', async () => {
    const user = userEvent.setup();
    renderPublic({ 'POST /api/auth/reset/tok': () => fakeResponse(gone, 410) }, '/reset/tok');
    await type(user, GOOD, GOOD);
    expect(
      await screen.findByRole('heading', { name: 'This link no longer works' }),
    ).toBeInTheDocument();
  });

  it('maps a server 422 to the password field and clears both fields', async () => {
    const user = userEvent.setup();
    renderPublic(
      {
        'POST /api/auth/reset/tok': () =>
          errorBody('validation_failed', 422, { fields: [{ path: 'password', message: 'x' }] }),
      },
      '/reset/tok',
    );
    await type(user, GOOD, GOOD);
    const field = screen.getByLabelText('New password');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(/10 to 128 characters/);
    expect(field).toHaveValue('');
    expect(screen.getByLabelText('Confirm new password')).toHaveValue('');
  });

  it('reports the rate limit', async () => {
    const user = userEvent.setup();
    renderPublic(
      {
        'POST /api/auth/reset/tok': () => errorBody('rate_limited', 429, { retryAfterMs: 60000 }),
      },
      '/reset/tok',
    );
    await type(user, GOOD, GOOD);
    expect(
      await screen.findByText('Too many attempts. Try again in 1 minute.'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toHaveValue('');
  });

  it('offers a sign-in link when the session cannot be loaded after a reset', async () => {
    const user = userEvent.setup();
    renderPublic({ 'POST /api/auth/reset/tok': ok }, '/reset/tok', { sessionStatus: 500 });
    await type(user, GOOD, GOOD);
    expect(await screen.findByText(/password was changed/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in with your new password' })).toHaveAttribute(
      'href',
      '/login',
    );
  });
});
