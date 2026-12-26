import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  ID,
  failure,
  invite,
  makeKit,
  member,
  renderSettings,
  restoreEventSource,
} from './settingsTestKit.js';
import type { Kit } from './settingsTestKit.js';

afterEach(() => {
  restoreEventSource();
  Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
});

const MEMBERS = '/b/ANS/settings/members';
const posted = (kit: Kit, name: string): Array<Record<string, unknown>> =>
  kit.posts.filter((p) => p.name === name).map((p) => p.body);

describe('Members tab', () => {
  it('lists people with roles; Anson has no controls', async () => {
    renderSettings(makeKit(), MEMBERS);
    const bob = await screen.findByRole('combobox', { name: 'Role for Bob' });
    expect(bob).toHaveValue('member');
    expect(screen.getByRole('combobox', { name: 'Role for Me' })).toHaveValue('owner');
    expect(screen.getByRole('rowheader', { name: /Anson/ })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Role for Anson' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Anson' })).not.toBeInTheDocument();
  });

  it.each(['member', 'viewer'] as const)('is read-only for a %s', async (role) => {
    renderSettings(makeKit({ role }), MEMBERS);
    expect(await screen.findByText('Only an Owner can change members.')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create invite link' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('cell').map((c) => c.textContent)).toContain('Owner');
  });

  it('shows Members and Owners the same list', async () => {
    renderSettings(makeKit({ role: 'member' }), MEMBERS);
    expect(await screen.findByRole('rowheader', { name: /Bob/ })).toBeInTheDocument();
  });

  it('changes a role', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Bob' }),
      'viewer',
    );
    await waitFor(() =>
      expect(posted(kit, 'member.setRole')).toEqual([{ userId: ID.bob, role: 'viewer' }]),
    );
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: 'Role for Bob' })).toHaveValue('viewer'),
    );
  });

  it('shows the last-owner text and keeps the role when the server refuses', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) =>
      post.name === 'member.setRole'
        ? failure('last_owner', 409, 'A board needs at least one Owner.')
        : undefined;
    renderSettings(kit, MEMBERS);
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Me' }),
      'member',
    );
    const dialog = await screen.findByRole('dialog', { name: 'Give up Owner rights?' });
    await user.click(within(dialog).getByRole('button', { name: 'Become Member' }));
    expect(
      await screen.findByText(
        'A board needs at least one Owner. Make someone else an Owner first.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Role for Me' })).toHaveValue('owner');
  });

  it('asks before removing, returns focus on cancel, then removes', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    const opener = await screen.findByRole('button', { name: 'Remove Bob' });
    await user.click(opener);
    let dialog = await screen.findByRole('dialog', { name: 'Remove Bob?' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(opener).toHaveFocus());
    expect(posted(kit, 'member.remove')).toEqual([]);

    await user.click(opener);
    dialog = await screen.findByRole('dialog', { name: 'Remove Bob?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove from board' }));
    await waitFor(() => expect(posted(kit, 'member.remove')).toEqual([{ userId: ID.bob }]));
    await waitFor(() =>
      expect(screen.queryByRole('rowheader', { name: /Bob/ })).not.toBeInTheDocument(),
    );
  });

  it('shows the last-owner text when removing the only Owner', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.members = [member(ID.me, 'Me', 'owner'), member(ID.bob, 'Bob', 'member')];
    kit.override = (post) =>
      post.name === 'member.remove' ? failure('last_owner', 409) : undefined;
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: 'Remove Me' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Me?' });
    expect(within(dialog).getByText(/You will lose access/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Remove from board' }));
    expect(
      await screen.findByText(
        'A board needs at least one Owner. Make someone else an Owner first.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('leaves the board page after removing yourself', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: 'Remove Me' }));
    const dialog = await screen.findByRole('dialog', { name: 'Remove Me?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove from board' }));
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('offers a retry when the list fails to load', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ membersFail: true });
    renderSettings(kit, MEMBERS);
    expect(
      await screen.findByText('The members could not be loaded. Try again.'),
    ).toBeInTheDocument();
    kit.membersFail = false;
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: 'Role for Bob' })).toBeInTheDocument();
  });
});

describe('demoting yourself', () => {
  it('asks first and does nothing on Cancel', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Me' }),
      'member',
    );
    const dialog = await screen.findByRole('dialog', { name: 'Give up Owner rights?' });
    expect(dialog).toHaveTextContent('You will lose Owner rights on this board');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(posted(kit, 'member.setRole')).toEqual([]);
    expect(screen.getByRole('combobox', { name: 'Role for Me' })).toHaveValue('owner');
  });

  it('demotes on confirm, turns read-only and moves focus to the list', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) => {
      if (post.name !== 'member.setRole') return undefined;
      kit.role = 'member';
      return undefined;
    };
    renderSettings(kit, MEMBERS);
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Me' }),
      'member',
    );
    const dialog = await screen.findByRole('dialog', { name: 'Give up Owner rights?' });
    await user.click(within(dialog).getByRole('button', { name: 'Become Member' }));
    await waitFor(() =>
      expect(posted(kit, 'member.setRole')).toEqual([{ userId: ID.me, role: 'member' }]),
    );
    expect(await screen.findByText('Only an Owner can change members.')).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Members' })).toHaveFocus();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('does not ask when changing someone else', async () => {
    const user = userEvent.setup();
    renderSettings(makeKit(), MEMBERS);
    await user.selectOptions(
      await screen.findByRole('combobox', { name: 'Role for Bob' }),
      'viewer',
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('board invites', () => {
  it('creates a link shown once, then lists the invite from the server', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    await user.selectOptions(await screen.findByLabelText('Board role'), 'viewer');
    await user.type(screen.getByLabelText('Expires after (days, optional)'), '3');
    await user.click(screen.getByRole('button', { name: 'Create invite link' }));
    const dialog = await screen.findByRole('dialog', { name: 'Invite link for a Viewer' });
    expect(within(dialog).getByLabelText('Link')).toHaveValue('http://localhost/invite/SECRET');
    expect(kit.posts.find((p) => p.url === '/api/boards/ANS/invites')?.body).toEqual({
      role: 'viewer',
      expiresInDays: 3,
    });
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByDisplayValue('http://localhost/invite/SECRET')).not.toBeInTheDocument();
    expect(await screen.findByText(/Viewer invite, expires/)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('SECRET');
  });

  it('keeps Create invite link focusable (aria-disabled, not disabled) while the request runs', async () => {
    const user = userEvent.setup();
    let release: (r: Response) => void = () => undefined;
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    const create = await screen.findByRole('button', { name: 'Create invite link' });
    const realFetch = globalThis.fetch;
    let creates = 0;
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      if (url !== '/api/boards/ANS/invites' || init?.method !== 'POST') {
        return realFetch(url, init);
      }
      creates += 1;
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }) as typeof fetch;
    await user.click(create);
    await waitFor(() => expect(create).toHaveAttribute('aria-disabled', 'true'));
    expect(create).not.toBeDisabled();
    expect(create).toHaveFocus();
    // A second click while busy does nothing.
    await user.click(create);
    expect(creates).toBe(1);
    release(
      await realFetch('/api/boards/ANS/invites', { method: 'POST', body: '{"role":"member"}' }),
    );
    await screen.findByRole('dialog', { name: 'Invite link for a Member' });
    expect(create).not.toHaveAttribute('aria-disabled');
  });

  it('lists invites made earlier, with who made them', async () => {
    const kit = makeKit({ invites: [invite('i1', 'member'), invite('i2', 'viewer')] });
    renderSettings(kit, MEMBERS);
    expect(await screen.findByText(/Member invite, expires/)).toBeInTheDocument();
    expect(screen.getByText(/Viewer invite, expires/)).toBeInTheDocument();
    expect(screen.getAllByText(/created by Me/)).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: /^Revoke/ })).toHaveLength(2);
  });

  it('says so when there are no open invites', async () => {
    renderSettings(makeKit(), MEMBERS);
    expect(await screen.findByText('No open invite links.')).toBeInTheDocument();
  });

  it('keeps the list when you switch tabs and come back', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invites: [invite('i1')] });
    renderSettings(kit, MEMBERS);
    expect(await screen.findByText(/Viewer invite, expires/)).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Board' }));
    await user.click(await screen.findByRole('link', { name: 'Members' }));
    expect(await screen.findByText(/Viewer invite, expires/)).toBeInTheDocument();
  });

  it('gives each Revoke button its own name', async () => {
    const kit = makeKit({ invites: [invite('i1'), invite('i2')] });
    renderSettings(kit, MEMBERS);
    await screen.findByText('Open invite links');
    const names = screen
      .getAllByRole('button', { name: /^Revoke/ })
      .map((b) => b.getAttribute('aria-label'));
    expect(new Set(names).size).toBe(2);
    expect(names[0]).toMatch(/invite 1 of 2/);
  });

  it('revokes an earlier invite from the list and refreshes it', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invites: [invite('i1', 'member'), invite('i2', 'viewer')] });
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: /^Revoke Member invite/ }));
    await waitFor(() =>
      expect(screen.queryByText(/Member invite, expires/)).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/Viewer invite, expires/)).toBeInTheDocument();
    expect(kit.posts.map((p) => p.url)).toEqual(['/api/boards/ANS/invites/i1/revoke']);
    expect(screen.getByRole('button', { name: 'Create invite link' })).toHaveFocus();
  });

  it('keeps Revoke focusable while a revoke runs, and focuses Create after a failed one', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invites: [invite('i1')] });
    kit.override = (post) => (post.url.endsWith('/revoke') ? failure('forbidden', 403) : undefined);
    renderSettings(kit, MEMBERS);
    const revoke = await screen.findByRole('button', { name: /^Revoke Viewer invite/ });
    expect(revoke).not.toBeDisabled();
    await user.click(revoke);
    await screen.findByText('Only the Owner who created this invite can revoke it.');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create invite link' })).toHaveFocus(),
    );
  });

  it('keeps showing the list when a refresh fails', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invites: [invite('i1', 'member'), invite('i2', 'viewer')] });
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: /^Revoke Member invite/ }));
    kit.invitesFail = true;
    await waitFor(() => expect(kit.posts).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create invite link' })).toHaveFocus(),
    );
    expect(screen.getByText(/Viewer invite, expires/)).toBeInTheDocument();
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
  });

  it('revokes from the dialog that shows the link', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: 'Create invite link' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Revoke invite' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(await screen.findByText('No open invite links.')).toBeInTheDocument();
    expect(kit.invites).toEqual([]);
  });

  it('shows plain messages for create failures and a bad expiry', async () => {
    const user = userEvent.setup();
    const kit = makeKit();
    kit.override = (post) =>
      post.url === '/api/boards/ANS/invites'
        ? failure('rate_limited', 429, 'x', { retryAfterMs: 120000 })
        : undefined;
    renderSettings(kit, MEMBERS);
    await user.type(await screen.findByLabelText('Expires after (days, optional)'), '99');
    await user.click(screen.getByRole('button', { name: 'Create invite link' }));
    expect(await screen.findByText(/Choose an expiry from 1 to 30 days/)).toBeInTheDocument();
    expect(kit.posts).toEqual([]);
    await user.clear(screen.getByLabelText('Expires after (days, optional)'));
    await user.click(screen.getByRole('button', { name: 'Create invite link' }));
    expect(
      await screen.findByText('Too many attempts. Try again in 2 minutes.'),
    ).toBeInTheDocument();
  });

  it('says so when the invite was already closed and the refreshed list drops it', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invites: [invite('i1')] });
    kit.override = (post) => {
      if (!post.url.endsWith('/revoke')) return undefined;
      kit.invites = [];
      return failure('invalid_state', 409);
    };
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: /^Revoke Viewer invite/ }));
    expect(await screen.findByText('That invite is no longer open.')).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText(/Viewer invite, expires/)).not.toBeInTheDocument(),
    );
  });

  it("tells a non-creator Owner why they cannot revoke another Owner's invite", async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invites: [invite('i1')] });
    kit.override = (post) => (post.url.endsWith('/revoke') ? failure('forbidden', 403) : undefined);
    renderSettings(kit, MEMBERS);
    await user.click(await screen.findByRole('button', { name: /^Revoke Viewer invite/ }));
    expect(
      await screen.findByText('Only the Owner who created this invite can revoke it.'),
    ).toBeInTheDocument();
    expect(screen.getByText(/Viewer invite, expires/)).toBeInTheDocument();
  });

  it('offers a retry when the invite list cannot be loaded, and still lets you create', async () => {
    const user = userEvent.setup();
    const kit = makeKit({ invitesFail: true });
    renderSettings(kit, MEMBERS);
    expect(await screen.findByText(/The open invites could not be loaded/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create invite link' })).toBeEnabled();
    kit.invitesFail = false;
    kit.invites = [invite('i1')];
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Viewer invite, expires/)).toBeInTheDocument();
  });

  it('offers no invite creation on an archived board', async () => {
    const kit = makeKit();
    kit.board.archived = true;
    renderSettings(kit, MEMBERS);
    expect(
      await screen.findByText('An archived board cannot take new people.'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Role for Bob' })).not.toBeInTheDocument();
  });
});
