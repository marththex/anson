import { useId, useRef, useState } from 'react';
import type { Dispatch, ReactNode, SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { BOARD_ROLES } from '../../../shared/commands/common.js';
import type { CommandError } from '../../../shared/index.js';
import { useLatest } from '../../api/client.js';
import { getJson } from '../../api/query.js';
import { useAuth } from '../../app/auth.js';
import { useBoard } from '../../app/boardContext.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { BusyConfirmDialog } from './BusyConfirmDialog.js';
import { queryKeys } from '../live/queryKeys.js';
import { BoardInvites } from './BoardInvites.js';
import type { InviteEntry } from './BoardInvites.js';
import { commonProblem, runBoardCommand } from './boardCommand.js';

type BoardRoleName = (typeof BOARD_ROLES)[number];

interface Member {
  userId: string;
  username: string;
  displayName: string;
  kind: 'human' | 'anson';
  isActive: boolean;
  role: BoardRoleName;
}

interface MemberList {
  items: Member[];
}

export const ROLE_NAMES: Record<BoardRoleName, string> = {
  owner: 'Owner',
  member: 'Member',
  viewer: 'Viewer',
};

export const LAST_OWNER_MESSAGE =
  'A board needs at least one Owner. Make someone else an Owner first.';

function memberProblem(error: CommandError, fallback: string): string {
  return error.code === 'last_owner' ? LAST_OWNER_MESSAGE : commonProblem(error, fallback);
}

/**
 * The Members tab (REQ-BRD-03, REQ-ACC-05): who is on the board with which role. Owners change a
 * role, remove a person and create or revoke board invite links; Members and Viewers read.
 */
export function MembersTab({
  invites,
  setInvites,
}: {
  invites: InviteEntry[];
  setInvites: Dispatch<SetStateAction<InviteEntry[]>>;
}): ReactNode {
  const { board, role } = useBoard();
  const { state } = useAuth();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const headingId = useId();
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  const canEdit = role === 'owner' && board.archived !== true;
  const query = useQuery({
    queryKey: queryKeys.members(board.key),
    queryFn: getJson<MemberList>(`/api/boards/${encodeURIComponent(board.key)}/members`),
  });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [removing, setRemoving] = useState<Member | undefined>();
  const [demoting, setDemoting] = useState<{ member: Member; next: BoardRoleName } | undefined>();
  const listRef = useRef<HTMLTableElement>(null);

  const refresh = (): Promise<void> =>
    queryClient.invalidateQueries({ queryKey: queryKeys.members(board.key) });

  const setRole = async (member: Member, next: BoardRoleName): Promise<void> => {
    if (busy || next === member.role) return;
    const own = demoting !== undefined;
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await runBoardCommand(board.key, 'member.setRole', {
      userId: member.userId,
      role: next,
    });
    if (!current()) return;
    if (result.ok) {
      announce(`${member.displayName} is now ${ROLE_NAMES[next]}`);
    } else {
      setProblem(memberProblem(result.error, 'Could not change the role. Try again.'));
    }
    // The own role may have changed: the board view carries it.
    await queryClient.invalidateQueries({ queryKey: queryKeys.boardAll(board.key) });
    if (!current()) return;
    setBusy(false);
    if (own) {
      // Closing the dialog and the select that may now be gone: focus the list.
      setDemoting(undefined);
      listRef.current?.focus();
    }
  };

  const remove = async (member: Member): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await runBoardCommand(board.key, 'member.remove', { userId: member.userId });
    if (!current()) return;
    if (!result.ok) {
      setBusy(false);
      setRemoving(undefined);
      setProblem(memberProblem(result.error, 'Could not remove the person. Try again.'));
      if (result.error.code === 'not_found') await refresh();
      return;
    }
    setRemoving(undefined);
    announce(`${member.displayName} removed from the board`);
    if (member.userId === userId) {
      await queryClient.invalidateQueries({ queryKey: queryKeys.boardsAll });
      if (!current()) return;
      setBusy(false);
      void navigate('/', { replace: true });
      return;
    }
    await refresh();
    if (!current()) return;
    setBusy(false);
    listRef.current?.focus();
  };

  const data = query.data;
  if (data === undefined) {
    return (
      <div>
        <h2>Members</h2>
        {query.isError ? (
          <>
            <p role="alert">The members could not be loaded. Try again.</p>
            <button type="button" onClick={() => void query.refetch()}>
              Retry
            </button>
          </>
        ) : (
          <p role="status">Loading members</p>
        )}
      </div>
    );
  }

  return (
    <div>
      <h2 id={headingId}>Members</h2>
      {canEdit ? null : (
        <p>
          {board.archived === true
            ? 'This board is archived and read-only.'
            : 'Only an Owner can change members.'}
        </p>
      )}
      {problem ? <p role="alert">{problem}</p> : null}
      <table ref={listRef} tabIndex={-1} aria-labelledby={headingId}>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col">Role</th>
            {canEdit ? (
              <th scope="col">
                <span className="visually-hidden">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {data.items.map((member) => {
            const editable = canEdit && member.kind === 'human';
            return (
              <tr key={member.userId}>
                <th scope="row">
                  {member.displayName}
                  {member.userId === userId ? ' (you)' : ''}
                  <span className="form-hint"> @{member.username}</span>
                </th>
                <td>
                  {editable ? (
                    <select
                      aria-label={`Role for ${member.displayName}`}
                      value={member.role}
                      onChange={(event) => {
                        const next = event.target.value as BoardRoleName;
                        if (
                          member.userId === userId &&
                          member.role === 'owner' &&
                          next !== 'owner'
                        ) {
                          setDemoting({ member, next });
                        } else {
                          void setRole(member, next);
                        }
                      }}
                    >
                      {BOARD_ROLES.map((value) => (
                        <option key={value} value={value}>
                          {ROLE_NAMES[value]}
                        </option>
                      ))}
                    </select>
                  ) : (
                    (ROLE_NAMES[member.role] ?? member.role)
                  )}
                </td>
                {canEdit ? (
                  <td>
                    {editable ? (
                      <button
                        type="button"
                        aria-label={`Remove ${member.displayName}`}
                        onClick={() => {
                          setRemoving(member);
                        }}
                      >
                        Remove
                      </button>
                    ) : null}
                  </td>
                ) : null}
              </tr>
            );
          })}
        </tbody>
      </table>
      {role === 'owner' ? (
        <BoardInvites
          boardKey={board.key}
          disabled={board.archived === true}
          invites={invites}
          setInvites={setInvites}
        />
      ) : null}
      {demoting ? (
        <BusyConfirmDialog
          title="Give up Owner rights?"
          message={`You will lose Owner rights on this board and become a ${ROLE_NAMES[demoting.next]}. Another Owner would have to make you an Owner again.`}
          confirmLabel={`Become ${ROLE_NAMES[demoting.next]}`}
          busy={busy}
          onConfirm={() => void setRole(demoting.member, demoting.next)}
          onCancel={() => setDemoting(undefined)}
        />
      ) : null}
      {removing ? (
        <BusyConfirmDialog
          title={`Remove ${removing.displayName}?`}
          message={
            removing.userId === userId
              ? 'You will lose access to this board. Another Owner would have to add you again.'
              : `${removing.displayName} loses access to this board. Their past changes stay in the history.`
          }
          confirmLabel="Remove from board"
          busy={busy}
          onConfirm={() => void remove(removing)}
          onCancel={() => setRemoving(undefined)}
        />
      ) : null}
    </div>
  );
}
