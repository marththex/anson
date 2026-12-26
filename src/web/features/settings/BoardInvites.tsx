import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BOARD_ROLES } from '../../../shared/commands/common.js';
import type { CommandError } from '../../../shared/index.js';
import { api, useLatest } from '../../api/client.js';
import { getJson } from '../../api/query.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { retryMessage } from '../../components/FormParts.js';
import { InviteLinkDialog } from './InviteLinkDialog.js';
import { OpenInviteList } from './OpenInviteList.js';

type BoardRoleName = (typeof BOARD_ROLES)[number];

/** The invite just made, for the dialog that shows its link once. The link is never kept. */
interface InviteEntry {
  id: string;
  role: BoardRoleName;
  expiresAt: string;
}

/** An open invite as `GET /api/boards/:key/invites` lists it. */
interface OpenBoardInvite {
  id: string;
  boardRole: BoardRoleName;
  createdBy: { id: string; displayName: string };
  createdAt: string;
  expiresAt: string;
}

interface InviteList {
  items: OpenBoardInvite[];
  nextCursor: string | null;
}

/** Under the board prefix, so a live update of the board reaches it too. */
export const boardInvitesKey = (boardKey: string): readonly unknown[] => [
  'board',
  boardKey,
  'invites',
];

interface InviteBody {
  invite: { id: string; boardRole: BoardRoleName; expiresAt: string };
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

const MAX_DAYS = 30;

function createProblem(error: CommandError): string {
  switch (error.code) {
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    case 'forbidden':
      return 'Only an Owner can create invite links.';
    case 'invalid_state':
      return error.message || 'Invite links cannot be created now.';
    case 'validation_failed':
      return `Choose an expiry from 1 to ${MAX_DAYS} days.`;
    default:
      return 'Could not create the invite link. Try again.';
  }
}

function revokeProblem(error: CommandError): string {
  switch (error.code) {
    case 'forbidden':
      return 'Only the Owner who created this invite can revoke it.';
    case 'invalid_state':
      return 'That invite is no longer open.';
    case 'not_found':
      return 'That invite no longer exists.';
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    default:
      return 'Could not revoke the invite. Try again.';
  }
}

/**
 * Board invite links (REQ-ACC-05): an Owner picks a board role and, optionally, a number of days,
 * and the link is shown once in a dialog. The open invites come from the server (also the ones
 * made earlier, by anyone), each with Revoke; create and revoke refresh the list.
 */
export function BoardInvites({
  boardKey,
  disabled,
}: {
  boardKey: string;
  disabled: boolean;
}): ReactNode {
  const roleId = useId();
  const daysId = useId();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const queryClient = useQueryClient();
  const createRef = useRef<HTMLButtonElement>(null);
  const focusCreate = useRef(false);
  const [role, setRole] = useState<BoardRoleName>('member');
  const [days, setDays] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [dialogError, setDialogError] = useState<string | undefined>();
  const [shown, setShown] = useState<(InviteEntry & { link: string }) | undefined>();
  const base = `/api/boards/${encodeURIComponent(boardKey)}/invites`;
  const query = useQuery({
    queryKey: boardInvitesKey(boardKey),
    queryFn: getJson<InviteList>(base),
  });
  const invites = query.data?.items;
  const refreshList = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: boardInvitesKey(boardKey) });

  // Once the revoked row is gone and the buttons are enabled again, focus goes to Create.
  useEffect(() => {
    if (focusCreate.current && !busy) {
      focusCreate.current = false;
      createRef.current?.focus();
    }
  }, [busy, invites]);

  const create = async (): Promise<void> => {
    if (busy) return;
    const trimmed = days.trim();
    if (
      trimmed !== '' &&
      !(/^\d{1,2}$/.test(trimmed) && Number(trimmed) >= 1 && Number(trimmed) <= MAX_DAYS)
    ) {
      setProblem(`Choose an expiry from 1 to ${MAX_DAYS} days, or leave it empty.`);
      return;
    }
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const body: { role: BoardRoleName; expiresInDays?: number } = { role };
    if (trimmed !== '') body.expiresInDays = Number(trimmed);
    const result = await api.post<InviteBody>(base, body);
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      setProblem(createProblem(result.error));
      return;
    }
    const { invite, link } = result.value;
    const entry = { id: invite.id, role: invite.boardRole, expiresAt: invite.expiresAt };
    void refreshList();
    setDialogError(undefined);
    setShown({ ...entry, link });
    announce('Invite link created');
  };

  const revoke = async (id: string, fromDialog: boolean): Promise<void> => {
    if (busy) return;
    setBusy(true);
    if (fromDialog) setDialogError(undefined);
    else setProblem(undefined);
    const current = begin();
    const result = await api.post<unknown>(`${base}/${encodeURIComponent(id)}/revoke`);
    if (!current()) return;
    if (!result.ok) {
      setBusy(false);
      const message = revokeProblem(result.error);
      if (fromDialog) setDialogError(message);
      else {
        setProblem(message);
        focusCreate.current = true;
      }
      // An invite that is already closed has nothing left to revoke: the list drops it.
      void refreshList();
      return;
    }
    if (fromDialog) setShown(undefined);
    announce('Invite revoked');
    focusCreate.current = true;
    await refreshList();
    if (!current()) return;
    setBusy(false);
  };

  return (
    <section aria-labelledby={`${roleId}-heading`}>
      <h3 id={`${roleId}-heading`}>Invite people</h3>
      {disabled ? (
        <p>An archived board cannot take new people.</p>
      ) : (
        <>
          <p>
            Create a link and send it to a teammate. It adds them to this board with the role you
            choose. A signed-in person joins with their own account; anyone else creates one.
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
          <div className="form-field">
            <label htmlFor={daysId}>Expires after (days, optional)</label>
            <input
              id={daysId}
              type="text"
              inputMode="numeric"
              autoComplete="off"
              value={days}
              onChange={(event) => setDays(event.target.value)}
            />
          </div>
          {problem ? <p role="alert">{problem}</p> : null}
          <p>
            <button
              ref={createRef}
              type="button"
              aria-disabled={busy || undefined}
              onClick={() => void create()}
            >
              Create invite link
            </button>
          </p>
        </>
      )}
      {query.isError && invites === undefined ? (
        <p role="alert">
          The open invites could not be loaded.{' '}
          <button type="button" onClick={() => void query.refetch()}>
            Retry
          </button>
        </p>
      ) : invites === undefined ? (
        <p role="status">Loading invites</p>
      ) : (
        <OpenInviteList
          heading="Open invite links"
          invites={invites.map((invite) => ({
            id: invite.id,
            roleName: ROLE_NAMES[invite.boardRole],
            createdBy: invite.createdBy,
            createdAt: invite.createdAt,
            expiresAt: invite.expiresAt,
          }))}
          busy={busy}
          onRevoke={(id) => void revoke(id, false)}
        />
      )}
      {shown ? (
        <InviteLinkDialog
          title={`Invite link for a ${ROLE_NAMES[shown.role]}`}
          link={shown.link}
          expiresAt={shown.expiresAt}
          error={dialogError}
          onRevoke={() => void revoke(shown.id, true)}
          onClose={() => setShown(undefined)}
        />
      ) : null}
    </section>
  );
}
