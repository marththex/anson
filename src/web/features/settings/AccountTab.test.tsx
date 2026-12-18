import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fakeResponse } from '../../api/fakeResponse.js';
import { bodyOf, errorBody, renderSettings } from '../../../../test/support/web-pages.js';
import type { SettingsUser } from '../../../../test/support/web-pages.js';

const me: SettingsUser = {
  id: 'u1',
  role: 'user',
  displayName: 'Una',
  username: 'una',
  email: 'una@example.com',
};
const row = (id: string, createdAt: string, current: boolean): object => ({
  id,
  createdAt,
  idleExpiresAt: '2026-12-20T10:00:00.000Z',
  expiresAt: '2026-12-30T10:00:00.000Z',
  current,
});
const sessions = (): Response =>
  fakeResponse({
    sessions: [
      row('s1', '2026-12-16T10:00:00.000Z', true),
      row('s2', '2026-12-10T10:00:00.000Z', false),
    ],
  });

async function fillPasswords(
  user: ReturnType<typeof userEvent.setup>,
  current: string,
  next: string,
  confirm: string,
): Promise<void> {
  await user.type(await screen.findByLabelText('Current password'), current);
  await user.type(screen.getByLabelText('New password'), next);
  await user.type(screen.getByLabelText('Confirm new password'), confirm);
  await user.click(screen.getByRole('button', { name: 'Change password' }));
}

describe('AccountTab', () => {
  it('maps 422 field paths, including email, onto the fields', async () => {
    const user = userEvent.setup();
    renderSettings(
      {
        'GET /api/auth/sessions': sessions,
        'PATCH /api/auth/account': () =>
          errorBody('validation_failed', 422, {
            fields: [{ path: 'email', message: 'Already in use.' }],
          }),
      },
      '/settings/account',
      me,
    );
    const email = await screen.findByLabelText('Email (optional)');
    await user.clear(email);
    await user.type(email, 'taken@example.com');
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await waitFor(() => expect(email).toHaveFocus());
    expect(email).toHaveAccessibleDescription('That email is already in use.');
  });

  it('sends only changed fields and clears an emptied email with null', async () => {
    const user = userEvent.setup();
    const calls = renderSettings(
      {
        'GET /api/auth/sessions': sessions,
        'PATCH /api/auth/account': () => fakeResponse({ user: { id: 'u1' } }),
      },
      '/settings/account',
      me,
    );
    await user.clear(await screen.findByLabelText('Email (optional)'));
    await user.click(screen.getByRole('button', { name: 'Save account' }));
    await waitFor(() => expect(bodyOf(calls, '/api/auth/account')).toEqual({ email: null }));
  });

  it('requires the current password and checks the confirmation', async () => {
    const user = userEvent.setup();
    const calls = renderSettings({ 'GET /api/auth/sessions': sessions }, '/settings/account', me);
    await user.click(await screen.findByRole('button', { name: 'Change password' }));
    await waitFor(() => expect(screen.getByLabelText('Current password')).toHaveFocus());
    await fillPasswords(user, 'old password 1', 'brand new pass 1', 'different one 22');
    expect(screen.getByLabelText('Confirm new password')).toHaveAccessibleDescription(
      'The two new passwords do not match.',
    );
    expect(calls().some(([u]) => u === '/api/auth/password')).toBe(false);
  });

  it('changes the password and clears the fields', async () => {
    const user = userEvent.setup();
    const calls = renderSettings(
      {
        'GET /api/auth/sessions': sessions,
        'POST /api/auth/password': () => fakeResponse({ ok: true, otherSessionsRevoked: 1 }),
      },
      '/settings/account',
      me,
    );
    await fillPasswords(user, 'old password 1', 'brand new pass 1', 'brand new pass 1');
    await waitFor(() => expect(screen.getByLabelText('Current password')).toHaveValue(''));
    expect(screen.getByLabelText('New password')).toHaveValue('');
    expect(bodyOf(calls, '/api/auth/password')).toEqual({
      currentPassword: 'old password 1',
      newPassword: 'brand new pass 1',
    });
  });

  it('shows a wrong current password on its field', async () => {
    const user = userEvent.setup();
    renderSettings(
      {
        'GET /api/auth/sessions': sessions,
        'POST /api/auth/password': () =>
          errorBody('validation_failed', 422, {
            fields: [{ path: 'currentPassword', message: 'Wrong password.' }],
          }),
      },
      '/settings/account',
      me,
    );
    await fillPasswords(user, 'nope nope nope', 'brand new pass 1', 'brand new pass 1');
    const field = screen.getByLabelText('Current password');
    await waitFor(() =>
      expect(field).toHaveAccessibleDescription('The current password is wrong.'),
    );
    expect(field).toHaveFocus();
  });

  it('lists sessions and revokes another one after confirming', async () => {
    const user = userEvent.setup();
    const calls = renderSettings(
      {
        'GET /api/auth/sessions': sessions,
        'POST /api/auth/sessions/s2/revoke': () => fakeResponse({ ok: true }),
      },
      '/settings/account',
      me,
    );
    expect(await screen.findByText(/\(this session\)/)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: /^Revoke session started/ });
    expect(buttons).toHaveLength(2);
    await user.click(buttons[1] as HTMLElement);
    const dialog = await screen.findByRole('dialog', { name: 'Revoke this session?' });
    await user.click(within(dialog).getByRole('button', { name: 'Revoke session' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls().some(([u]) => u === '/api/auth/sessions/s2/revoke')).toBe(true);
  });

  it('offers a retry when sessions fail to load', async () => {
    renderSettings(
      { 'GET /api/auth/sessions': () => errorBody('internal', 500) },
      '/settings/account',
      me,
    );
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
