import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ModalDialog } from '../../components/ModalDialog.js';
import { dayText, plural, problemText } from './sprintDetail.js';
import type { PlanningActions, SprintDetail } from './sprintDetail.js';
import { useMounted } from './useMounted.js';

/**
 * Start sprint (REQ-SPR-02). Shows what the server would commit (`commitments`, projected) and the
 * team capacity; nothing is recomputed here. An empty sprint needs an explicit confirmation.
 */
export function StartSprintDialog({
  detail,
  actions,
  onClose,
}: {
  detail: SprintDetail;
  actions: PlanningActions;
  onClose: () => void;
}): ReactNode {
  const id = useId();
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const { commitments, capacity } = detail;
  const empty = commitments.itemCount === 0;
  const unestimated = commitments.items.filter((i) => i.points === null).length;

  const start = (): void => {
    if (busy || (empty && !confirmEmpty)) return;
    setProblem(undefined);
    setBusy(true);
    const input = {
      sprintId: detail.id,
      expectedVersion: detail.version,
      ...(empty ? { allowEmpty: true } : {}),
    };
    void actions.run('sprint.start', input).then((result) => {
      if (result.ok) {
        actions.say(`${detail.name} started.`);
        actions.focus(`heading:${detail.id}`);
      }
      if (!result.ok && !mounted.current) actions.fail(problemText(result.error, detail.name));
      if (!mounted.current) return;
      setBusy(false);
      if (!result.ok) setProblem(problemText(result.error, detail.name));
      else onClose();
    });
  };

  return (
    <ModalDialog
      title={`Start ${detail.name}`}
      onClose={onClose}
      describedBy={`${id}-summary`}
      busy={busy}
    >
      <p role="alert" className="form-error">
        {problem ?? ''}
      </p>
      <div id={`${id}-summary`}>
        <p>
          Starting commits {plural(commitments.itemCount, 'item')} and {commitments.points} points
          {unestimated > 0 ? ` (${unestimated} without points)` : ''}.
        </p>
        <p>
          Team capacity: {dayText(capacity.team.capacityDays)} ({capacity.team.availableDays}{' '}
          available days) over {plural(capacity.workingDays, 'working day')}.
        </p>
        <p className="filter-hint">
          Items already in a Done or Parking Lot column are not committed.
        </p>
      </div>
      {commitments.items.length > 0 ? (
        // A scrollable list must be reachable by keyboard (axe: scrollable-region-focusable).
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
        <ul aria-label="Items that will be committed" className="dialog-list" tabIndex={0}>
          {commitments.items.map((i) => (
            <li key={i.itemId}>
              {i.key} {i.title} ({i.points === null ? 'no points' : `${i.points} points`})
            </li>
          ))}
        </ul>
      ) : null}
      {empty ? (
        <p>
          <label>
            <input
              type="checkbox"
              checked={confirmEmpty}
              onChange={(e) => setConfirmEmpty(e.target.checked)}
            />{' '}
            Start with no committed items
          </label>
        </p>
      ) : null}
      <div className="dialog-actions">
        <button type="button" data-autofocus disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" disabled={busy || (empty && !confirmEmpty)} onClick={start}>
          Start sprint
        </button>
      </div>
    </ModalDialog>
  );
}
