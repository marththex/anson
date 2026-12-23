import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { BOARD_ROLES } from '../../../shared/commands/common.js';
import { api, useLatest } from '../../api/client.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { InviteLinkDialog } from '../settings/InviteLinkDialog.js';
import { StepHeading } from './WizardSteps.js';

type BoardRoleName = (typeof BOARD_ROLES)[number];

interface InviteBody {
  invite: { id: string; boardRole: string; expiresAt: string };
  link: string;
}

interface ShownInvite {
  id: string;
  role: BoardRoleName;
  expiresAt: string;
  link: string;
}

const ROLE_LABELS: Record<BoardRoleName, string> = {
  owner: 'Owner (manages the board)',
  member: 'Member (edits items)',
  viewer: 'Viewer (reads only)',
};

const ROLE_NAMES: Record<BoardRoleName, string> = {
  owner: 'Owner',
  member: 'Member',
  viewer: 'Viewer',
};

/**
 * Wizard step 4: invite people to the new board with a board role. Each link is shown once, in a
 * dialog; only the role and expiry stay on the page. Skipping is fine, invites can be made later.
 */
export function StepInvite({
  boardKey,
  finishing,
  onFinish,
}: {
  boardKey: string;
  finishing: boolean;
  /** Called with the number of invite links created in this step. */
  onFinish: (created: number) => void;
}): ReactNode {
  const roleId = useId();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [role, setRole] = useState<BoardRoleName>('member');
  const [busy, setBusy] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [dialogError, setDialogError] = useState<string | undefined>();
  const [shown, setShown] = useState<ShownInvite | undefined>();
  const [created, setCreated] = useState<
    Array<{ id: string; role: BoardRoleName; expiresAt: string }>
  >([]);

  const create = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await api.post<InviteBody>(
      `/api/boards/${encodeURIComponent(boardKey)}/invites`,
      { role },
    );
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      setProblem(
        result.error.code === 'rate_limited'
          ? 'Too many invite links. Try again later.'
          : 'Could not create the invite link. Try again.',
      );
      return;
    }
    const { invite, link } = result.value;
    const entry = { id: invite.id, role, expiresAt: invite.expiresAt };
    setCreated((list) => [...list, entry]);
    setDialogError(undefined);
    setShown({ ...entry, link });
    announce('Invite link created');
  };

  const revoke = async (): Promise<void> => {
    if (!shown || revoking) return;
    setRevoking(true);
    const current = begin();
    const result = await api.post<unknown>(
      `/api/boards/${encodeURIComponent(boardKey)}/invites/${encodeURIComponent(shown.id)}/revoke`,
    );
    if (!current()) return;
    setRevoking(false);
    if (!result.ok) {
      setDialogError('Could not revoke the invite. Try again.');
      return;
    }
    setCreated((list) => list.filter((entry) => entry.id !== shown.id));
    setShown(undefined);
    announce('Invite revoked');
  };

  return (
    <div>
      <StepHeading focusOnMount>Invite people</StepHeading>
      <p>
        Create an invite link and send it to a teammate. The link adds them to the board with the
        role you choose.
      </p>
      <div className="form-field">
        <label htmlFor={roleId}>Board role</label>
        <select
          id={roleId}
          value={role}
          onChange={(event) => setRole(event.target.value as BoardRoleName)}
        >
          {BOARD_ROLES.map((value) => (
            <option key={value} value={value}>
              {ROLE_LABELS[value]}
            </option>
          ))}
        </select>
      </div>
      {problem ? <p role="alert">{problem}</p> : null}
      <p>
        <button type="button" onClick={() => void create()} disabled={busy}>
          {busy ? 'Creating link' : 'Create invite link'}
        </button>
      </p>
      {created.length > 0 ? (
        <section aria-label="Invite links created">
          <h2>Links created</h2>
          <ul>
            {created.map((entry) => (
              <li key={entry.id}>
                {ROLE_NAMES[entry.role]} invite, expires{' '}
                {new Date(entry.expiresAt).toLocaleDateString()}. The link was shown once.
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <p>
        <button type="button" onClick={() => onFinish(created.length)} disabled={finishing}>
          {created.length > 0 ? 'Finish setup' : 'Skip and finish'}
        </button>
      </p>
      {shown ? (
        <InviteLinkDialog
          title={`Invite link for a ${ROLE_NAMES[shown.role]}`}
          link={shown.link}
          expiresAt={shown.expiresAt}
          error={dialogError}
          onRevoke={() => void revoke()}
          onClose={() => setShown(undefined)}
        />
      ) : null}
    </div>
  );
}
