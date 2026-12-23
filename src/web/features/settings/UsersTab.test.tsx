import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { fakeResponse } from '../../api/fakeResponse.js';
import { bodyOf, errorBody, renderSettings } from '../../../../test/support/web-pages.js';
import type { SettingsUser } from '../../../../test/support/web-pages.js';

const admin: SettingsUser = { id: 'a1', role: 'admin', displayName: 'Ada', username: 'ada' };
const person = (id: string, name: string, extra: object = {}): Record<string, unknown> => ({
  id,
  username: name.toLowerCase(),
  email: null,
  displayName: name,
  role: 'user',
  isActive: true,
  createdAt: '2026-12-01T00:00:00.000Z',
  lastSeenAt: null,
  ...extra,
});
const ada = person('a1', 'Ada', { role: 'admin' });
const bob = person('b2', 'Bob');
const list = (): Response => fakeResponse({ users: [ada, bob] });
const inviteCreated = (link: string): Response =>
  fakeResponse(
    { invite: { id: 'i1', role: 'user', expiresAt: '2026-12-24T00:00:00.000Z' }, link },
    201,
  );

describe('UsersTab', () => {
  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
  });

  it('shows no Users tab to non-admins and redirects the route', async () => {
    renderSettings(
      { 'GET /api/auth/sessions': () => fakeResponse({ sessions: [] }) },
      '/settings/users',
      { id: 'u9', role: 'user', displayName: 'Una', username: 'una' },
    );
    expect(await screen.findByRole('heading', { name: 'Profile' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Users' })).not.toBeInTheDocument();
  });

  it('lists users, never offers Anson, and shows the tab to admins', async () => {
    renderSettings({ 'GET /api/admin/users': list }, '/settings/users', admin);
    expect(await screen.findByRole('link', { name: 'Users' })).toBeInTheDocument();
    expect(await screen.findByRole('rowheader', { name: 'Bob' })).toBeInTheDocument();
    expect(screen.queryByText(/anson/i)).not.toBeInTheDocument();
  });

  it('shows a clear message when the server answers 403', async () => {
    renderSettings(
      { 'GET /api/admin/users': () => errorBody('forbidden', 403) },
      '/settings/users',
      admin,
    );
    expect(await screen.findByText('Only an admin can manage users.')).toBeInTheDocument();
  });

  it('offers a retry when the list fails to load', async () => {
    let calls = 0;
    renderSettings(
      { 'GET /api/admin/users': () => (++calls === 1 ? errorBody('internal', 500) : list()) },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('rowheader', { name: 'Bob' })).toBeInTheDocument();
  });

  it('promotes without a confirmation and updates the row', async () => {
    const calls = renderSettings(
      {
        'GET /api/admin/users': list,
        'PATCH /api/admin/users/b2': () => fakeResponse({ user: { ...bob, role: 'admin' } }),
      },
      '/settings/users',
      admin,
    );
    const select = await screen.findByRole('combobox', { name: 'Role for Bob' });
    await userEvent.selectOptions(select, 'admin');
    await waitFor(() => expect(select).toHaveValue('admin'));
    expect(bodyOf(calls, '/api/admin/users/b2')).toEqual({ role: 'admin' });
  });

  it('confirms before deactivating, and cancel changes nothing', async () => {
    const calls = renderSettings({ 'GET /api/admin/users': list }, '/settings/users', admin);
    const trigger = await screen.findByRole('button', { name: 'Deactivate Bob' });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Deactivate Bob?' });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(calls().some(([, init]) => init?.method === 'PATCH')).toBe(false);
  });

  it('Escape closes the confirmation', async () => {
    renderSettings({ 'GET /api/admin/users': list }, '/settings/users', admin);
    await userEvent.click(await screen.findByRole('button', { name: 'Deactivate Bob' }));
    const dialog = await screen.findByRole('dialog');
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('deactivates after confirming', async () => {
    const calls = renderSettings(
      {
        'GET /api/admin/users': list,
        'PATCH /api/admin/users/b2': () => fakeResponse({ user: { ...bob, isActive: false } }),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Deactivate Bob' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    expect(await screen.findByRole('button', { name: 'Reactivate Bob' })).toBeInTheDocument();
    expect(bodyOf(calls, '/api/admin/users/b2')).toEqual({ isActive: false });
    expect(screen.getByRole('button', { name: 'Create reset link for Bob' })).toBeDisabled();
  });

  it('shows a clear message for the last-admin 409 and keeps the role', async () => {
    renderSettings(
      {
        'GET /api/admin/users': list,
        'PATCH /api/admin/users/a1': () => errorBody('last_admin', 409),
      },
      '/settings/users',
      admin,
    );
    const select = await screen.findByRole('combobox', { name: 'Role for Ada' });
    await userEvent.selectOptions(select, 'user');
    await userEvent.click(await screen.findByRole('button', { name: 'Make user' }));
    expect(await screen.findByText(/last active admin/)).toBeInTheDocument();
    expect(select).toHaveValue('admin');
  });

  it('creates an invite and shows the link once with a copy button', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const setItem = jest.spyOn(Storage.prototype, 'setItem');
    const calls = renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/invites': () => inviteCreated('https://anson.test/invite/abc'),
      },
      '/settings/users',
      admin,
    );
    const create = await screen.findByRole('button', { name: 'Create invite link' });
    await userEvent.click(create);
    const dialog = await screen.findByRole('dialog', { name: 'Invite link' });
    expect(bodyOf(calls, '/api/admin/invites')).toEqual({ role: 'user', expiresInDays: 7 });
    expect(within(dialog).getByText(/shown once/)).toBeInTheDocument();
    expect(within(dialog).getByLabelText('Link')).toHaveValue('https://anson.test/invite/abc');
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy link' }));
    expect(writeText).toHaveBeenCalledWith('https://anson.test/invite/abc');
    expect(await within(dialog).findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    expect(setItem).not.toHaveBeenCalled();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue(/invite\/abc/)).not.toBeInTheDocument();
    expect(create).toHaveFocus();
    setItem.mockRestore();
  });

  it('tells the user when copying fails and offers no revoke for reset links', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: () => Promise.reject(new Error('no')) },
      configurable: true,
    });
    renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/users/b2/reset-link': () =>
          fakeResponse(
            { link: 'https://anson.test/reset/xyz', expiresAt: '2026-12-18T00:00:00.000Z' },
            201,
          ),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Create reset link for Bob' }));
    const dialog = await screen.findByRole('dialog', { name: 'Reset link for Bob' });
    expect(within(dialog).queryByRole('button', { name: 'Revoke invite' })).not.toBeInTheDocument();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText(/Could not copy automatically/)).toBeInTheDocument();
  });

  describe('open invites', () => {
    const open = (id: string, role: 'user' | 'admin'): Record<string, unknown> => ({
      id,
      role,
      createdBy: { id: 'a1', displayName: 'Ada' },
      createdAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2026-12-27T00:00:00.000Z',
    });

    it('lists the open invites made earlier, with who made them, and revokes one', async () => {
      let items = [open('i1', 'user'), open('i2', 'admin')];
      const calls = renderSettings(
        {
          'GET /api/admin/users': list,
          'GET /api/admin/invites': () => fakeResponse({ items, nextCursor: null }),
          'POST /api/admin/invites/i1/revoke': () => {
            items = items.filter((i) => i.id !== 'i1');
            return fakeResponse({ ok: true });
          },
        },
        '/settings/users',
        admin,
      );
      expect(await screen.findByText(/User invite, expires/)).toBeInTheDocument();
      expect(screen.getByText(/Admin invite, expires/)).toBeInTheDocument();
      expect(screen.getAllByText(/created by Ada/)).toHaveLength(2);
      await userEvent.click(screen.getByRole('button', { name: /^Revoke User invite 1 of 2/ }));
      await waitFor(() =>
        expect(screen.queryByText(/User invite, expires/)).not.toBeInTheDocument(),
      );
      expect(screen.getByText(/Admin invite, expires/)).toBeInTheDocument();
      expect(calls().some(([u]) => u === '/api/admin/invites/i1/revoke')).toBe(true);
    });

    it('keeps Revoke focusable, and moves focus to Create after a revoke, failed or not', async () => {
      let items = [open('i1', 'user'), open('i2', 'admin')];
      renderSettings(
        {
          'GET /api/admin/users': list,
          'GET /api/admin/invites': () => fakeResponse({ items, nextCursor: null }),
          'POST /api/admin/invites/i1/revoke': () => {
            items = items.filter((i) => i.id !== 'i1');
            return fakeResponse({ ok: true });
          },
          'POST /api/admin/invites/i2/revoke': () => {
            items = items.filter((i) => i.id !== 'i2');
            return errorBody('invalid_state', 409);
          },
        },
        '/settings/users',
        admin,
      );
      const first = await screen.findByRole('button', { name: /^Revoke User invite 1 of 2/ });
      expect(first).not.toBeDisabled();
      await userEvent.click(first);
      await waitFor(() =>
        expect(screen.queryByText(/User invite, expires/)).not.toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create invite link' })).toHaveFocus(),
      );
      await userEvent.click(screen.getByRole('button', { name: /^Revoke Admin invite/ }));
      expect(await screen.findByText(/not possible in the current state/)).toBeInTheDocument();
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Create invite link' })).toHaveFocus(),
      );
    });

    it('keeps showing the list when a refresh fails', async () => {
      let fail = false;
      const items = [open('i1', 'user')];
      renderSettings(
        {
          'GET /api/admin/users': list,
          'GET /api/admin/invites': () =>
            fail ? errorBody('internal', 500) : fakeResponse({ items, nextCursor: null }),
          'POST /api/admin/invites': () => {
            fail = true;
            return inviteCreated('https://x.test/invite/q');
          },
        },
        '/settings/users',
        admin,
      );
      expect(await screen.findByText(/User invite, expires/)).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Create invite link' }));
      const dialog = await screen.findByRole('dialog', { name: 'Invite link' });
      await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      await waitFor(() => expect(fail).toBe(true));
      expect(screen.getByText(/User invite, expires/)).toBeInTheDocument();
      expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
    });

    it('refreshes the list after a user is deactivated, as their invites are revoked', async () => {
      let items = [open('i1', 'user')];
      renderSettings(
        {
          'GET /api/admin/users': list,
          'GET /api/admin/invites': () => fakeResponse({ items, nextCursor: null }),
          'PATCH /api/admin/users/b2': () => {
            items = [];
            return fakeResponse({ user: { ...bob, isActive: false } });
          },
        },
        '/settings/users',
        admin,
      );
      expect(await screen.findByText(/User invite, expires/)).toBeInTheDocument();
      await userEvent.click(await screen.findByRole('button', { name: 'Deactivate Bob' }));
      const confirm = await screen.findByRole('dialog');
      await userEvent.click(within(confirm).getByRole('button', { name: 'Deactivate' }));
      await waitFor(() =>
        expect(screen.queryByText(/User invite, expires/)).not.toBeInTheDocument(),
      );
    });

    it('refreshes the list after an invite is created', async () => {
      let items: Record<string, unknown>[] = [];
      renderSettings(
        {
          'GET /api/admin/users': list,
          'GET /api/admin/invites': () => fakeResponse({ items, nextCursor: null }),
          'POST /api/admin/invites': () => {
            items = [open('i1', 'user')];
            return inviteCreated('https://x.test/invite/q');
          },
        },
        '/settings/users',
        admin,
      );
      expect(await screen.findByText('No open invite links.')).toBeInTheDocument();
      await userEvent.click(screen.getByRole('button', { name: 'Create invite link' }));
      const dialog = await screen.findByRole('dialog', { name: 'Invite link' });
      await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
      expect(await screen.findByText(/User invite, expires/)).toBeInTheDocument();
      expect(document.body.textContent).not.toContain('invite/q');
    });

    it('says so when the invite list cannot be loaded', async () => {
      renderSettings(
        {
          'GET /api/admin/users': list,
          'GET /api/admin/invites': () => errorBody('internal', 500),
        },
        '/settings/users',
        admin,
      );
      expect(await screen.findByText(/The open invites could not be loaded/)).toBeInTheDocument();
      expect(screen.getByRole('rowheader', { name: 'Bob' })).toBeInTheDocument();
    });
  });

  it('revokes an invite after confirming', async () => {
    const calls = renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/invites': () => inviteCreated('https://x.test/invite/q'),
        'POST /api/admin/invites/i1/revoke': () => fakeResponse({ ok: true }),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Create invite link' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Revoke invite' }));
    const confirm = await screen.findByRole('dialog', { name: 'Revoke this invite?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Revoke invite' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(calls().some(([u]) => u === '/api/admin/invites/i1/revoke')).toBe(true);
  });

  it('shows an error when invite creation fails', async () => {
    renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/invites': () => errorBody('internal', 500),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Create invite link' }));
    expect(await screen.findByText('Could not create the invite. Try again.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('keeps the trigger focusable while a request runs, so focus can return to it', async () => {
    let release: (r: Response) => void = () => undefined;
    renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/invites': () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      },
      '/settings/users',
      admin,
    );
    const create = await screen.findByRole('button', { name: 'Create invite link' });
    await userEvent.click(create);
    // A disabled button would drop focus to the body in a real browser.
    await waitFor(() => expect(create).toHaveAttribute('aria-disabled', 'true'));
    expect(create).not.toBeDisabled();
    expect(create).toHaveFocus();
    release(inviteCreated('https://anson.test/invite/late'));
    const dialog = await screen.findByRole('dialog', { name: 'Invite link' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(create).toHaveFocus();
    expect(create).not.toHaveAttribute('aria-disabled');
  });

  it('shows a failed revoke inside the open invite dialog', async () => {
    renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/invites': () => inviteCreated('https://x.test/invite/q'),
        'POST /api/admin/invites/i1/revoke': () => errorBody('invalid_state', 409),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Create invite link' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite link' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Revoke invite' }));
    const confirm = await screen.findByRole('dialog', { name: 'Revoke this invite?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Revoke invite' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(/not possible/);
  });

  it('shows the copy result inside the dialog', async () => {
    const writeText = jest.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderSettings(
      {
        'GET /api/admin/users': list,
        'POST /api/admin/invites': () => inviteCreated('https://x.test/invite/q'),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Create invite link' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite link' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Copy link' }));
    expect(await within(dialog).findByRole('status')).toHaveTextContent('Link copied');
  });

  it('renames a user, checking the name first', async () => {
    const calls = renderSettings(
      {
        'GET /api/admin/users': list,
        'PATCH /api/admin/users/b2': () =>
          fakeResponse({ user: { ...bob, displayName: 'Robert' } }),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Rename Bob' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename Bob' });
    const field = within(dialog).getByLabelText('Display name');
    await userEvent.clear(field);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save name' }));
    expect(field).toHaveAccessibleDescription('Enter a name of up to 200 characters.');
    await userEvent.type(field, 'Robert');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save name' }));
    expect(await screen.findByRole('rowheader', { name: 'Robert' })).toBeInTheDocument();
    expect(bodyOf(calls, '/api/admin/users/b2')).toEqual({ displayName: 'Robert' });
  });

  it('shows a server 422 on the rename field', async () => {
    renderSettings(
      {
        'GET /api/admin/users': list,
        'PATCH /api/admin/users/b2': () =>
          errorBody('validation_failed', 422, {
            fields: [{ path: 'displayName', message: 'Too long.' }],
          }),
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Rename Bob' }));
    const dialog = await screen.findByRole('dialog', { name: 'Rename Bob' });
    await userEvent.type(within(dialog).getByLabelText('Display name'), 'x');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Save name' }));
    await waitFor(() =>
      expect(within(dialog).getByLabelText('Display name')).toHaveAccessibleDescription(
        'Enter a name of up to 200 characters.',
      ),
    );
  });

  it('drops the Users tab after an admin demotes themselves', async () => {
    let session: SettingsUser = admin;
    renderSettings(
      {
        'GET /api/admin/users': list,
        'GET /api/auth/sessions': () => fakeResponse({ sessions: [] }),
        'GET /api/auth/session': () => fakeResponse({ csrfToken: 't', user: session }),
        'PATCH /api/admin/users/a1': () => {
          session = { ...admin, role: 'user' };
          return fakeResponse({ user: { ...ada, role: 'user' } });
        },
      },
      '/settings/users',
      admin,
    );
    await userEvent.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Ada' }),
      'user',
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Make user' }));
    expect(await screen.findByRole('heading', { name: 'Profile' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Users' })).not.toBeInTheDocument();
  });

  it('signs out after an admin deactivates themselves', async () => {
    let signedOut = false;
    renderSettings(
      {
        'GET /api/admin/users': list,
        'GET /api/auth/session': () =>
          signedOut
            ? errorBody('unauthenticated', 401)
            : fakeResponse({ csrfToken: 't', user: admin }),
        'PATCH /api/admin/users/a1': () => {
          signedOut = true;
          return fakeResponse({ user: { ...ada, isActive: false } });
        },
      },
      '/settings/users',
      admin,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Deactivate Ada' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Deactivate' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
  });
});
