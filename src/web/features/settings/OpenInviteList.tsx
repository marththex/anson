import type { ReactNode } from 'react';

/** One open invite as the server lists it (`GET .../invites`). Never holds a link or token. */
export interface OpenInvite {
  id: string;
  /** Board role name for a board invite, instance role name for an instance invite. */
  roleName: string;
  createdBy: { id: string; displayName: string };
  createdAt: string;
  expiresAt: string;
}

const formatDate = (value: string): string => new Date(value).toLocaleDateString();

/**
 * The open invites with a Revoke button each (`aria-disabled`, not `disabled`, while busy, so the
 * button keeps keyboard focus). Every Revoke button has its own name ("n of m").
 * The link itself was shown once at creation and cannot be shown again.
 */
export function OpenInviteList({
  heading,
  invites,
  busy,
  onRevoke,
}: {
  heading: string;
  invites: readonly OpenInvite[];
  busy: boolean;
  onRevoke: (id: string) => void;
}): ReactNode {
  if (invites.length === 0) return <p>No open invite links.</p>;
  return (
    <>
      <h4>{heading}</h4>
      <ul>
        {invites.map((invite, position) => (
          <li key={invite.id}>
            {invite.roleName} invite, expires {formatDate(invite.expiresAt)}, created by{' '}
            {invite.createdBy.displayName} on {formatDate(invite.createdAt)}. The link was shown
            once.{' '}
            <button
              type="button"
              aria-disabled={busy || undefined}
              aria-label={`Revoke ${invite.roleName} invite ${position + 1} of ${invites.length}, expiring ${formatDate(invite.expiresAt)}`}
              onClick={() => {
                if (!busy) onRevoke(invite.id);
              }}
            >
              Revoke
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}
