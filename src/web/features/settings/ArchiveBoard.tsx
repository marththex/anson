import { useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router';
import { useLatest } from '../../api/client.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { ConfirmDialog } from '../../components/ModalDialog.js';
import { queryKeys } from '../live/queryKeys.js';
import { commonProblem, runBoardCommand } from './boardCommand.js';

/**
 * Archive the board (REQ-BRD-06): it turns read-only and leaves the switcher. Only an Admin can
 * bring it back, so the confirmation says so. An archived board offers Restore to Admins.
 */
export function ArchiveBoard({
  boardKey,
  boardName,
  version,
  archived,
  canRestore,
}: {
  boardKey: string;
  boardName: string;
  version: number;
  archived: boolean;
  canRestore: boolean;
}): ReactNode {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const run = async (name: 'board.archive' | 'board.restore'): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await runBoardCommand(boardKey, name, { expectedVersion: version });
    if (!current()) return;
    setBusy(false);
    setConfirming(false);
    if (!result.ok) {
      setProblem(
        result.error.code === 'forbidden'
          ? 'Only an Owner can archive a board, and only an Admin can restore one.'
          : commonProblem(
              result.error,
              name === 'board.archive'
                ? 'Could not archive the board. Try again.'
                : 'Could not restore the board. Try again.',
            ),
      );
      return;
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.boardsAll });
    if (name === 'board.archive') {
      announce(`Board ${boardName} archived`);
      void navigate('/', { replace: true });
    } else {
      await queryClient.invalidateQueries({ queryKey: queryKeys.boardAll(boardKey) });
      announce(`Board ${boardName} restored`);
    }
  };

  return (
    <section aria-labelledby="archive-board-heading" className="settings-danger">
      <h3 id="archive-board-heading">{archived ? 'Restore board' : 'Archive board'}</h3>
      {archived ? (
        canRestore ? (
          <p>
            <button type="button" disabled={busy} onClick={() => void run('board.restore')}>
              Restore board
            </button>
          </p>
        ) : (
          <p>Only an Admin can restore an archived board.</p>
        )
      ) : (
        <>
          <p>
            An archived board is read-only and leaves the board switcher. Its history is kept. Only
            an Admin can restore it.
          </p>
          <p>
            <button type="button" disabled={busy} onClick={() => setConfirming(true)}>
              Archive board
            </button>
          </p>
        </>
      )}
      {problem ? <p role="alert">{problem}</p> : null}
      {confirming ? (
        <ConfirmDialog
          title={`Archive ${boardName}?`}
          message="The board becomes read-only and leaves the switcher for everyone. Only an Admin can restore it."
          confirmLabel="Archive board"
          busy={busy}
          onConfirm={() => void run('board.archive')}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
    </section>
  );
}
