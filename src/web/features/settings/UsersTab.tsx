import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, useLatest } from '../../api/client.js';
import { getJson } from '../../api/query.js';
import type { CommandError } from '../../../shared/index.js';
import { useAuth } from '../../app/auth.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { ConfirmDialog } from '../../components/ModalDialog.js';
import { InviteLinkDialog } from './InviteLinkDialog.js';
import { OpenInviteList } from './OpenInviteList.js';
import { RenameDialog } from './RenameDialog.js';

export interface AdminUserRow {
  id: string;
  username: string;
  email: string | null;
  displayName: string;
  role: 'admin' | 'user';
  isActive: boolean;
  createdAt: string;
  lastSeenAt: string | null;
}

type ListState =
  | { status: 'loading' }
  | { status: 'error' }
  | { status: 'forbidden' }
  | { status: 'ready'; users: AdminUserRow[] };

/** An open instance invite as `GET /api/admin/invites` lists it (never the token). */
interface OpenInstanceInvite {
  id: string;
  role: 'admin' | 'user';
  createdBy: { id: string; displayName: string };
  createdAt: string;
  expiresAt: string;
}

const INSTANCE_INVITES_KEY = ['admin', 'invites'] as const;

interface Pending {
  user: AdminUserRow;
  changes: { role?: 'admin' | 'user'; isActive?: boolean };
  title: string;
  message: string;
  confirmLabel: string;
}

interface LinkView {
  title: string;
  link: string;
  expiresAt?: string;
  inviteId?: string;
}

const LAST_ADMIN_MESSAGE =
  'This is the last active admin, so it cannot be demoted or deactivated. Make another user an admin first.';

/** One message per failure, shared by every admin action. */
function problemFor(error: CommandError, fallback: string): string {
  switch (error.code) {
    case 'last_admin':
      return LAST_ADMIN_MESSAGE;
    case 'forbidden':
      return 'Only an admin can do that.';
    case 'not_found':
      return 'That user no longer exists. The list was refreshed.';
    case 'invalid_state':
      return 'That is not possible in the current state. The list was refreshed.';
    case 'rate_limited':
      return 'Too many requests. Wait a moment and try again.';
    default:
      return fallback;
  }
}

function formatTime(value: string | null): string {
  if (value === null) return 'Never';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

export function UsersTab(): ReactNode {
  const { state: auth, refresh } = useAuth();
  const { announce } = useAnnouncer();
  const loadToken = useLatest();
  const actionToken = useLatest();
  const formId = useId().replace(/:/g, '');
  const [list, setList] = useState<ListState>({ status: 'loading' });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [pending, setPending] = useState<Pending | undefined>();
  const [linkView, setLinkView] = useState<LinkView | undefined>();
  const [revoking, setRevoking] = useState(false);
  const [renaming, setRenaming] = useState<AdminUserRow | undefined>();
  const queryClient = useQueryClient();
  const createRef = useRef<HTMLButtonElement>(null);
  const selfId = auth.status === 'signed-in' ? auth.user.id : undefined;

  const inviteQuery = useQuery({
    queryKey: INSTANCE_INVITES_KEY,
    queryFn: getJson<{ items: OpenInstanceInvite[] }>('/api/admin/invites'),
    enabled: list.status === 'ready',
  });
  const refreshInvites = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: INSTANCE_INVITES_KEY });

  const fetchUsers = useCallback(
    async (signal?: AbortSignal): Promise<ListState | 'signed-out' | undefined> => {
      try {
        const result = await api.get<{ users: AdminUserRow[] }>('/api/admin/users', signal);
        if (result.ok) {
          return Array.isArray(result.value?.users)
            ? { status: 'ready', users: result.value.users }
            : { status: 'error' };
        }
        if (result.error.code === 'forbidden') return { status: 'forbidden' };
        if (result.error.code === 'unauthenticated') return 'signed-out';
        return { status: 'error' };
      } catch {
        return undefined; // aborted on unmount
      }
    },
    [],
  );

  const apply = useCallback(
    (next: ListState | 'signed-out' | undefined, current: () => boolean): void => {
      if (!next || !current()) return;
      if (next === 'signed-out') void refresh();
      else setList(next);
    },
    [refresh],
  );

  const load = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      const current = loadToken();
      apply(await fetchUsers(signal), current);
    },
    [loadToken, fetchUsers, apply],
  );

  useEffect(() => {
    const controller = new AbortController();
    const current = loadToken();
    void fetchUsers(controller.signal).then((next) => apply(next, current));
    return () => controller.abort();
  }, [loadToken, fetchUsers, apply]);

  /** Runs a mutation: one at a time, ignored when stale, errors shown in one place. */
  const run = async <T,>(
    action: () => Promise<{ ok: true; value: T } | { ok: false; error: CommandError }>,
    onOk: (value: T) => void | Promise<void>,
    fallback: string,
  ): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    const current = actionToken();
    const result = await action();
    if (!current()) return;
    setBusy(false);
    if (result.ok) {
      await onOk(result.value);
      return;
    }
    if (result.error.code === 'unauthenticated') {
      void refresh();
      return;
    }
    if (result.error.code === 'forbidden') setList({ status: 'forbidden' });
    setProblem(problemFor(result.error, fallback));
    if (result.error.code === 'not_found' || result.error.code === 'invalid_state') await load();
  };

  const patch = (user: AdminUserRow, changes: Pending['changes'], done: string): Promise<void> =>
    run(
      () =>
        api.request<{ user: AdminUserRow }>('PATCH', `/api/admin/users/${user.id}`, {
          body: changes,
        }),
      (value) => {
        setList((prev) =>
          prev.status === 'ready'
            ? { status: 'ready', users: prev.users.map((u) => (u.id === user.id ? value.user : u)) }
            : prev,
        );
        announce(done);
        // Deactivating or demoting a user revokes their open invites on the server.
        if (changes.isActive === false || changes.role === 'user') void refreshInvites();
        // Own demotion or deactivation changes what this browser may do: re-read the session.
        if (user.id === selfId && (value.user.role !== 'admin' || !value.user.isActive)) {
          return refresh().then(() => undefined);
        }
        return undefined;
      },
      'Could not save the change. Try again.',
    );

  const requestChange = (user: AdminUserRow, changes: Pending['changes']): void => {
    if (busy) return;
    if (changes.role === 'user') {
      setPending({
        user,
        changes,
        title: `Remove admin rights from ${user.displayName}?`,
        message: `${user.displayName} will no longer be able to manage users or invites.`,
        confirmLabel: 'Make user',
      });
    } else if (changes.isActive === false) {
      setPending({
        user,
        changes,
        title: `Deactivate ${user.displayName}?`,
        message: `${user.displayName} is signed out everywhere and cannot sign in until reactivated. Their open invites and reset links stop working.`,
        confirmLabel: 'Deactivate',
      });
    } else {
      void patch(
        user,
        changes,
        changes.role ? `${user.displayName} is now an admin` : `${user.displayName} reactivated`,
      );
    }
  };

  const confirmPending = async (): Promise<void> => {
    if (!pending) return;
    const { user, changes } = pending;
    setPending(undefined);
    await patch(
      user,
      changes,
      changes.isActive === false
        ? `${user.displayName} deactivated`
        : `${user.displayName} is now a user`,
    );
  };

  const createInvite = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const data = new FormData(event.currentTarget);
    const role = data.get('role') === 'admin' ? 'admin' : 'user';
    const days = Number(data.get('expiresInDays'));
    const expiresInDays = Number.isInteger(days) && days >= 1 && days <= 30 ? days : 7;
    await run(
      () =>
        api.post<{ invite: { id: string; expiresAt: string }; link: string }>(
          '/api/admin/invites',
          { role, expiresInDays },
        ),
      (value) => {
        void refreshInvites();
        announce('Invite created');
        setLinkView({
          title: 'Invite link',
          link: value.link,
          expiresAt: value.invite.expiresAt,
          inviteId: value.invite.id,
        });
      },
      'Could not create the invite. Try again.',
    );
  };

  const createResetLink = (user: AdminUserRow): Promise<void> =>
    run(
      () => api.post<{ link: string; expiresAt: string }>(`/api/admin/users/${user.id}/reset-link`),
      (value) => {
        announce('Reset link created');
        setLinkView({
          title: `Reset link for ${user.displayName}`,
          link: value.link,
          expiresAt: value.expiresAt,
        });
      },
      'Could not create the reset link. Try again.',
    );

  const revokeInvite = async (): Promise<void> => {
    const id = linkView?.inviteId;
    if (!id) return;
    setRevoking(false);
    await run(
      () => api.post(`/api/admin/invites/${encodeURIComponent(id)}/revoke`),
      () => {
        setLinkView(undefined);
        announce('Invite revoked');
        return refreshInvites();
      },
      'Could not revoke the invite. Try again.',
    );
  };

  /** Revoke from the list of open invites (also those made before this page was opened). */
  const revokeListed = async (id: string): Promise<void> => {
    if (busy) return;
    await run(
      () => api.post(`/api/admin/invites/${encodeURIComponent(id)}/revoke`),
      () => {
        announce('Invite revoked');
      },
      'Could not revoke the invite. Try again.',
    );
    // A closed invite (409, 404) is gone from the server's list too.
    await refreshInvites();
    createRef.current?.focus();
  };

  if (list.status === 'loading') return <p role="status">Loading users</p>;
  if (list.status === 'forbidden') {
    return <p role="alert">Only an admin can manage users.</p>;
  }
  if (list.status === 'error') {
    return (
      <p role="alert">
        Could not load users.{' '}
        <button type="button" onClick={() => void load()}>
          Retry
        </button>
      </p>
    );
  }

  return (
    <div>
      {problem && !linkView ? <p role="alert">{problem}</p> : null}
      <section aria-labelledby={`${formId}-invite`}>
        <h2 id={`${formId}-invite`}>Invite someone</h2>
        <form className="auth-form" onSubmit={(event) => void createInvite(event)}>
          <div className="form-field">
            <label htmlFor={`${formId}-role`}>Role</label>
            <select id={`${formId}-role`} name="role" defaultValue="user">
              <option value="user">User</option>
              <option value="admin">Admin</option>
            </select>
          </div>
          <div className="form-field">
            <label htmlFor={`${formId}-days`}>Expires after (days)</label>
            <input
              id={`${formId}-days`}
              name="expiresInDays"
              type="number"
              min={1}
              max={30}
              required
              defaultValue={7}
            />
          </div>
          <button ref={createRef} type="submit" aria-disabled={busy || undefined}>
            Create invite link
          </button>
        </form>
      </section>
      <section aria-labelledby={`${formId}-open`}>
        <h2 id={`${formId}-open`}>Open invites</h2>
        {inviteQuery.isError && inviteQuery.data === undefined ? (
          <p role="alert">
            The open invites could not be loaded.{' '}
            <button type="button" onClick={() => void inviteQuery.refetch()}>
              Retry
            </button>
          </p>
        ) : inviteQuery.data === undefined ? (
          <p role="status">Loading invites</p>
        ) : (
          <OpenInviteList
            heading="Open invite links"
            invites={inviteQuery.data.items.map((invite) => ({
              id: invite.id,
              roleName: invite.role === 'admin' ? 'Admin' : 'User',
              createdBy: invite.createdBy,
              createdAt: invite.createdAt,
              expiresAt: invite.expiresAt,
            }))}
            busy={busy}
            onRevoke={(id) => void revokeListed(id)}
          />
        )}
      </section>
      <section aria-labelledby={`${formId}-users`}>
        <h2 id={`${formId}-users`}>Users</h2>
        <table className="data-table" aria-labelledby={`${formId}-users`}>
          <thead>
            <tr>
              <th scope="col">Name</th>
              <th scope="col">Username</th>
              <th scope="col">Role</th>
              <th scope="col">Status</th>
              <th scope="col">Last seen</th>
              <th scope="col">Actions</th>
            </tr>
          </thead>
          <tbody>
            {list.users.map((user) => (
              <tr key={user.id}>
                <th scope="row">
                  {user.displayName}
                  {user.id === selfId ? ' (you)' : ''}
                </th>
                <td>{user.username}</td>
                <td>
                  <select
                    aria-label={`Role for ${user.displayName}`}
                    value={user.role}
                    aria-disabled={busy || undefined}
                    onChange={(event) =>
                      requestChange(user, {
                        role: event.target.value === 'admin' ? 'admin' : 'user',
                      })
                    }
                  >
                    <option value="user">User</option>
                    <option value="admin">Admin</option>
                  </select>
                </td>
                <td>{user.isActive ? 'Active' : 'Deactivated'}</td>
                <td>{formatTime(user.lastSeenAt)}</td>
                <td>
                  <button
                    type="button"
                    aria-disabled={busy || undefined}
                    aria-label={`${user.isActive ? 'Deactivate' : 'Reactivate'} ${user.displayName}`}
                    onClick={() => requestChange(user, { isActive: !user.isActive })}
                  >
                    {user.isActive ? 'Deactivate' : 'Reactivate'}
                  </button>{' '}
                  <button
                    type="button"
                    disabled={!user.isActive}
                    aria-disabled={busy || undefined}
                    aria-label={`Create reset link for ${user.displayName}`}
                    onClick={() => {
                      if (!busy) void createResetLink(user);
                    }}
                  >
                    Reset link
                  </button>{' '}
                  <button
                    type="button"
                    aria-disabled={busy || undefined}
                    aria-label={`Rename ${user.displayName}`}
                    onClick={() => {
                      if (!busy) setRenaming(user);
                    }}
                  >
                    Rename
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {pending ? (
        <ConfirmDialog
          title={pending.title}
          message={pending.message}
          confirmLabel={pending.confirmLabel}
          busy={busy}
          onConfirm={() => void confirmPending()}
          onCancel={() => setPending(undefined)}
        />
      ) : null}
      {linkView ? (
        <InviteLinkDialog
          title={linkView.title}
          link={linkView.link}
          expiresAt={linkView.expiresAt}
          onClose={() => {
            setRevoking(false);
            setProblem(undefined);
            setLinkView(undefined);
          }}
          onRevoke={linkView.inviteId ? () => setRevoking(true) : undefined}
          error={problem}
        />
      ) : null}
      {renaming ? (
        <RenameDialog
          user={renaming}
          onClose={() => setRenaming(undefined)}
          onSaved={(saved) => {
            setList((prev) =>
              prev.status === 'ready'
                ? { status: 'ready', users: prev.users.map((u) => (u.id === saved.id ? saved : u)) }
                : prev,
            );
            announce(`Renamed to ${saved.displayName}`);
            setRenaming(undefined);
            if (saved.id === selfId) void refresh();
          }}
        />
      ) : null}
      {linkView && revoking ? (
        <ConfirmDialog
          title="Revoke this invite?"
          message="The link will stop working. Nobody who has not used it yet can join with it."
          confirmLabel="Revoke invite"
          busy={busy}
          onConfirm={() => void revokeInvite()}
          onCancel={() => setRevoking(false)}
        />
      ) : null}
    </div>
  );
}
