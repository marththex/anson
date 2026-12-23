import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { ModalDialog } from '../../components/ModalDialog.js';
import { plural, problemText } from './sprintDetail.js';
import type { PlanningActions, SprintDetail } from './sprintDetail.js';
import { useMounted } from './useMounted.js';

export interface PlannedChoice {
  id: string;
  name: string;
}

type Default = 'next_sprint' | 'backlog';

/**
 * Complete sprint (REQ-SPR-03). Every unfinished item carries over: to the next planned sprint
 * (default), to the Backlog, or to a named planned sprint. Items in a Done column stay in the
 * sprint. The payload is `defaultCarryOver` plus one `carryOver` entry per item that differs.
 */
export function CompleteSprintDialog({
  detail,
  planned,
  actions,
  onClose,
}: {
  detail: SprintDetail;
  /** Planned sprints other than this one, earliest start date first: the first one is the next sprint. */
  planned: readonly PlannedChoice[];
  actions: PlanningActions;
  onClose: () => void;
}): ReactNode {
  const id = useId();
  const [fallback, setFallback] = useState<Default>('next_sprint');
  const [overrides, setOverrides] = useState<Readonly<Record<string, string>>>({});
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();

  const unfinished = detail.items.filter((i) => i.archived !== true && i.statusGroup !== 'done');
  const doneCount = detail.items.filter(
    (i) => i.archived !== true && i.statusGroup === 'done',
  ).length;
  const nextLabel = planned[0] ? `Next sprint (${planned[0].name})` : 'Next sprint (a new sprint)';
  const choiceOf = (itemId: string): string => overrides[itemId] ?? fallback;
  const needsNew = planned.length === 0 && unfinished.some((i) => choiceOf(i.id) === 'next_sprint');

  const setChoice = (itemId: string, to: string): void => {
    setOverrides((current) => {
      const next = { ...current };
      if (to === fallback) delete next[itemId];
      else next[itemId] = to;
      return next;
    });
  };

  const complete = (): void => {
    if (busy) return;
    setProblem(undefined);
    setBusy(true);
    const carryOver = unfinished
      .filter((i) => overrides[i.id] !== undefined)
      .map((i) => ({ itemId: i.id, to: overrides[i.id] as string }));
    const input = {
      sprintId: detail.id,
      expectedVersion: detail.version,
      defaultCarryOver: fallback,
      ...(carryOver.length > 0 ? { carryOver } : {}),
    };
    void actions.run('sprint.complete', input).then((result) => {
      // The section may be gone already (a completed sprint leaves the page): the page-level
      // notice and focus still apply, local state does not.
      if (result.ok) {
        const carried = result.value?.['carried'];
        const count = Array.isArray(carried) ? carried.length : unfinished.length;
        actions.say(`${detail.name} completed. ${plural(count, 'item')} carried over.`);
        actions.focus('heading:none');
      }
      if (!result.ok && !mounted.current) actions.fail(problemText(result.error, detail.name));
      if (!mounted.current) return;
      setBusy(false);
      if (!result.ok) setProblem(problemText(result.error, detail.name));
      else onClose();
    });
  };

  const { completed } = detail.totals;
  return (
    <ModalDialog
      title={`Complete ${detail.name}`}
      onClose={onClose}
      describedBy={`${id}-summary`}
      busy={busy}
    >
      <p role="alert" className="form-error">
        {problem ?? ''}
      </p>
      <p id={`${id}-summary`}>
        {plural(completed.itemCount, 'item')} ({completed.points} points) counted as completed.{' '}
        {doneCount} in a Done column stay in the sprint, including any finished before the sprint
        started.{' '}
        {unfinished.length === 0
          ? 'Nothing is unfinished, so nothing carries over.'
          : `${plural(unfinished.length, 'unfinished item')} will carry over.`}
      </p>
      {unfinished.length > 0 ? (
        <>
          <p>
            <label htmlFor={`${id}-default`}>Carry unfinished items to</label>{' '}
            <select
              id={`${id}-default`}
              data-autofocus
              value={fallback}
              onChange={(e) =>
                setFallback(e.target.value === 'backlog' ? 'backlog' : 'next_sprint')
              }
            >
              <option value="next_sprint">{nextLabel}</option>
              <option value="backlog">Backlog</option>
            </select>
          </p>
          {needsNew ? (
            <p className="filter-hint">
              No sprint is planned, so a new one is created for the items going to the next sprint.
            </p>
          ) : null}
          <ul aria-label="Unfinished items" className="dialog-list">
            {unfinished.map((i) => (
              <li key={i.id}>
                <label>
                  <span>
                    {i.key} {i.title}
                  </span>{' '}
                  <select
                    aria-label={`Carry ${i.key} to`}
                    value={choiceOf(i.id)}
                    onChange={(e) => setChoice(i.id, e.target.value)}
                  >
                    <option value="next_sprint">{nextLabel}</option>
                    <option value="backlog">Backlog</option>
                    {planned.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </label>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <div className="dialog-actions">
        <button
          type="button"
          data-autofocus={unfinished.length === 0 ? '' : undefined}
          disabled={busy}
          onClick={onClose}
        >
          Cancel
        </button>
        <button type="button" disabled={busy} onClick={complete}>
          Complete sprint
        </button>
      </div>
    </ModalDialog>
  );
}
