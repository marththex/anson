import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { ModalDialog } from '../../components/ModalDialog.js';
import { DATE_MAX, DATE_MIN, problemFields, problemText } from './sprintDetail.js';
import type { PlanningActions } from './sprintDetail.js';
import { useMounted } from './useMounted.js';

/** Create sprint (REQ-SPR-01). Name, goal and end date may be left to the server's defaults. */
export function CreateSprintDialog({
  actions,
  onClose,
}: {
  actions: PlanningActions;
  onClose: () => void;
}): ReactNode {
  const id = useId();
  const [name, setName] = useState('');
  const [goal, setGoal] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const bad = (field: string): { 'aria-invalid': true; 'aria-describedby': string } | object =>
    invalid.includes(field) ? { 'aria-invalid': true, 'aria-describedby': `${id}-problem` } : {};

  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (busy) return;
    if (startDate === '') {
      setProblem('Choose a start date.');
      setInvalid(['startDate']);
      return;
    }
    setProblem(undefined);
    setInvalid([]);
    setBusy(true);
    const input = {
      startDate,
      ...(name.trim() === '' ? {} : { name: name.trim() }),
      ...(goal.trim() === '' ? {} : { goal: goal.trim() }),
      ...(endDate === '' ? {} : { endDate }),
    };
    void actions.run('sprint.create', input).then((result) => {
      if (result.ok) {
        const created = result.value?.['name'];
        actions.say(typeof created === 'string' ? `${created} created.` : 'Sprint created.');
      } else if (!mounted.current) {
        actions.fail(problemText(result.error, 'The board'));
      }
      if (!mounted.current) return;
      setBusy(false);
      if (!result.ok) {
        setProblem(problemText(result.error, 'The board'));
        setInvalid(problemFields(result.error));
      } else onClose();
    });
  };

  return (
    <ModalDialog title="Create sprint" onClose={onClose} busy={busy}>
      <form onSubmit={submit} noValidate>
        <p role="alert" id={`${id}-problem`} className="form-error">
          {problem ?? ''}
        </p>
        <p>
          <label htmlFor={`${id}-start`}>Start date</label>{' '}
          <input
            id={`${id}-start`}
            type="date"
            required
            min={DATE_MIN}
            max={DATE_MAX}
            data-autofocus
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            {...bad('startDate')}
          />
        </p>
        <p>
          <label htmlFor={`${id}-end`}>End date</label>{' '}
          <input
            id={`${id}-end`}
            type="date"
            min={DATE_MIN}
            max={DATE_MAX}
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            {...(invalid.includes('endDate')
              ? { 'aria-invalid': true, 'aria-describedby': `${id}-end-hint ${id}-problem` }
              : { 'aria-describedby': `${id}-end-hint` })}
          />
          <br />
          <span id={`${id}-end-hint`} className="filter-hint">
            Leave empty to use the board&apos;s sprint length. A sprint is at most 90 days and may
            not overlap another planned or active sprint.
          </span>
        </p>
        <p>
          <label htmlFor={`${id}-name`}>Name</label>{' '}
          <input
            id={`${id}-name`}
            type="text"
            maxLength={100}
            placeholder="Sprint number by default"
            value={name}
            onChange={(e) => setName(e.target.value)}
            {...bad('name')}
          />
        </p>
        <p>
          <label htmlFor={`${id}-goal`}>Sprint goal</label>
          <br />
          <textarea
            id={`${id}-goal`}
            rows={3}
            maxLength={300}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
            {...bad('goal')}
          />
        </p>
        <div className="dialog-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" disabled={busy}>
            Create sprint
          </button>
        </div>
      </form>
    </ModalDialog>
  );
}
