import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { DEFAULT_FOCUS_FACTOR, FOCUS_FACTOR_MAX, FOCUS_FACTOR_MIN } from '../../../shared/index.js';
import { CompleteSprintDialog } from './CompleteSprintDialog.js';
import type { PlannedChoice } from './CompleteSprintDialog.js';
import { StartSprintDialog } from './StartSprintDialog.js';
import { DATE_MAX, DATE_MIN, dayText, plural, problemFields, problemText } from './sprintDetail.js';
import type { CapacityMember, PlanningActions, SprintDetail } from './sprintDetail.js';
import { useMounted } from './useMounted.js';
import { sameNumber, useServerDraft } from './useServerDraft.js';
import type { ServerDraft } from './useServerDraft.js';

export interface PlanningPanelProps {
  detail: SprintDetail;
  canEdit: boolean;
  /** Planned sprints other than this one, earliest start date first (carry-over targets). */
  planned: readonly PlannedChoice[];
  /** Another sprint is active, so this planned sprint cannot start. */
  otherActive: boolean;
  actions: PlanningActions;
}

/** A days-off or focus value the server accepts, else the reason it does not. */
export function capacityProblem(
  daysOff: string,
  focus: string,
  workingDays: number,
): string | undefined {
  const off = Number(daysOff);
  if (daysOff.trim() === '' || !Number.isFinite(off) || off < 0 || off > workingDays) {
    return `Days off must be between 0 and ${workingDays}.`;
  }
  if (!Number.isInteger(off * 2)) return 'Days off must be a whole or half day.';
  const f = Number(focus);
  if (focus.trim() === '' || !Number.isFinite(f) || f < FOCUS_FACTOR_MIN || f > FOCUS_FACTOR_MAX) {
    return `Focus factor must be between ${FOCUS_FACTOR_MIN} and ${FOCUS_FACTOR_MAX}.`;
  }
  if (!Number.isInteger(Math.round(f * 1000) / 10)) return 'Focus factor has at most two decimals.';
  return undefined;
}

interface Aria {
  'aria-invalid'?: true;
  'aria-describedby'?: string;
}

/** `aria-invalid` and `aria-describedby` for a field: its stale hint and the shared error text. */
function ariaFor(
  draft: ServerDraft | undefined,
  id: string,
  invalid: boolean,
  errorId: string,
): Aria {
  const ids = [draft?.stale ? `${id}-stale` : '', invalid ? errorId : ''].filter(Boolean);
  return {
    ...(invalid ? { 'aria-invalid': true as const } : {}),
    ...(ids.length > 0 ? { 'aria-describedby': ids.join(' ') } : {}),
  };
}

function StaleHint({ id, draft }: { id: string; draft: ServerDraft }): ReactNode {
  return draft.stale ? (
    <span id={`${id}-stale`} className="filter-hint">
      {' '}
      Changed by someone else. Latest: {draft.server === '' ? '(empty)' : draft.server}
    </span>
  ) : null;
}

function CapacityRow({
  member,
  workingDays,
  sprintId,
  sprintName,
  canEdit,
  actions,
}: {
  member: CapacityMember;
  workingDays: number;
  sprintId: string;
  sprintName: string;
  canEdit: boolean;
  actions: PlanningActions;
}): ReactNode {
  const id = useId();
  const daysOff = useServerDraft(String(member.daysOff), sameNumber);
  const focus = useServerDraft(String(member.focusFactor), sameNumber);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const dirty = daysOff.dirty || focus.dirty;
  const errorId = `${id}-error`;

  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || !dirty) return;
    const invalid = capacityProblem(daysOff.value, focus.value, workingDays);
    if (invalid) {
      setProblem(invalid);
      return;
    }
    setProblem(undefined);
    setBusy(true);
    void actions
      .run('sprint.setCapacity', {
        sprintId,
        userId: member.userId,
        daysOff: Number(daysOff.value),
        focusFactor: Number(focus.value),
      })
      .then((result) => {
        if (result.ok) actions.say(`Capacity saved for ${member.displayName}.`);
        else if (!mounted.current) actions.fail(problemText(result.error, sprintName));
        if (!mounted.current) return;
        setBusy(false);
        if (!result.ok) setProblem(problemText(result.error, sprintName));
      });
  };

  const name = member.displayName;
  const invalid = problem !== undefined;
  return (
    <tr>
      <th scope="row">{name}</th>
      {canEdit ? (
        <>
          <td>
            <input
              type="number"
              form={`${id}-form`}
              aria-label={`Days off for ${name}`}
              min={0}
              max={workingDays}
              step={0.5}
              value={daysOff.value}
              onChange={(e) => daysOff.setValue(e.target.value)}
              {...ariaFor(daysOff, `${id}-off`, invalid, errorId)}
            />
            <StaleHint id={`${id}-off`} draft={daysOff} />
          </td>
          <td>
            <input
              type="number"
              form={`${id}-form`}
              aria-label={`Focus factor for ${name}`}
              min={FOCUS_FACTOR_MIN}
              max={FOCUS_FACTOR_MAX}
              step={0.05}
              value={focus.value}
              onChange={(e) => focus.setValue(e.target.value)}
              {...ariaFor(focus, `${id}-focus`, invalid, errorId)}
            />
            <StaleHint id={`${id}-focus`} draft={focus} />
          </td>
        </>
      ) : (
        <>
          <td>{member.daysOff}</td>
          <td>{member.focusFactor}</td>
        </>
      )}
      <td>{member.availableDays}</td>
      <td>{member.capacityDays}</td>
      {canEdit ? (
        <td>
          <form id={`${id}-form`} onSubmit={save} noValidate>
            <button
              type="submit"
              disabled={busy || !dirty}
              aria-label={`Save capacity for ${name}`}
            >
              Save
            </button>{' '}
            <span role="alert" id={errorId} className="form-error">
              {problem ?? ''}
            </span>
          </form>
        </td>
      ) : null}
    </tr>
  );
}

/**
 * The planning panel of a planned or active sprint (REQ-SPR-01 to 05): name, goal and dates, the
 * capacity table (days off and focus factor per person, with the server's available and capacity
 * days and the team total), and Start or Complete. All numbers come from the sprint detail read.
 * Each field keeps the person's text when the server's value moves under it (see useServerDraft).
 */
export function PlanningPanel({
  detail,
  canEdit,
  planned,
  otherActive,
  actions,
}: PlanningPanelProps): ReactNode {
  const id = useId();
  const name = useServerDraft(detail.name);
  const goal = useServerDraft(detail.goal ?? '');
  const startDate = useServerDraft(detail.startDate);
  const endDate = useServerDraft(detail.endDate);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'start' | 'complete' | undefined>(undefined);
  const mounted = useMounted();
  const errorId = `${id}-error`;

  const changes = {
    ...(name.dirty ? { name: name.value.trim() } : {}),
    ...(goal.dirty ? { goal: goal.value.trim() } : {}),
    ...(startDate.dirty ? { startDate: startDate.value } : {}),
    ...(endDate.dirty ? { endDate: endDate.value } : {}),
  };
  const dirty = Object.keys(changes).length > 0;
  const editable = canEdit && detail.state !== 'completed';

  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || !dirty) return;
    const empty = [
      ...(name.value.trim() === '' ? ['name'] : []),
      ...(startDate.value === '' ? ['startDate'] : []),
      ...(endDate.value === '' ? ['endDate'] : []),
    ];
    if (empty.length > 0) {
      setProblem('Name, start date and end date cannot be empty.');
      setInvalid(empty);
      return;
    }
    setProblem(undefined);
    setInvalid([]);
    setBusy(true);
    void actions
      .run('sprint.update', { sprintId: detail.id, expectedVersion: detail.version, ...changes })
      .then((result) => {
        if (result.ok) actions.say(`${detail.name} saved.`);
        else if (!mounted.current) actions.fail(problemText(result.error, detail.name));
        if (!mounted.current) return;
        setBusy(false);
        if (!result.ok) {
          setProblem(problemText(result.error, detail.name));
          setInvalid(problemFields(result.error));
        }
      });
  };

  const bad = (field: string): boolean => invalid.includes(field);
  const { capacity } = detail;
  const showCapacity = capacity.members.length > 0;
  return (
    <div role="group" aria-labelledby={`${id}-h`} className="planning-panel">
      <h3 id={`${id}-h`}>Planning for {detail.name}</h3>
      <p>
        {detail.startDate} to {detail.endDate}, {plural(capacity.workingDays, 'working day')}.
        {detail.goal ? ` Goal: ${detail.goal}` : ' No sprint goal yet.'}
      </p>
      {editable ? (
        <form onSubmit={save} aria-label={`Sprint details for ${detail.name}`} noValidate>
          <p role="alert" id={errorId} className="form-error">
            {problem ?? ''}
          </p>
          <p>
            <label htmlFor={`${id}-name`}>Name</label>{' '}
            <input
              id={`${id}-name`}
              type="text"
              maxLength={100}
              value={name.value}
              onChange={(e) => name.setValue(e.target.value)}
              {...ariaFor(name, `${id}-name`, bad('name'), errorId)}
            />
            <StaleHint id={`${id}-name`} draft={name} />
          </p>
          <p>
            <label htmlFor={`${id}-goal`}>Sprint goal</label>
            <br />
            <textarea
              id={`${id}-goal`}
              rows={2}
              maxLength={300}
              value={goal.value}
              onChange={(e) => goal.setValue(e.target.value)}
              {...ariaFor(goal, `${id}-goal`, bad('goal'), errorId)}
            />
            <StaleHint id={`${id}-goal`} draft={goal} />
          </p>
          <p>
            <label htmlFor={`${id}-start`}>Start date</label>{' '}
            <input
              id={`${id}-start`}
              type="date"
              min={DATE_MIN}
              max={DATE_MAX}
              value={startDate.value}
              onChange={(e) => startDate.setValue(e.target.value)}
              {...ariaFor(startDate, `${id}-start`, bad('startDate'), errorId)}
            />
            <StaleHint id={`${id}-start`} draft={startDate} />{' '}
            <label htmlFor={`${id}-end`}>End date</label>{' '}
            <input
              id={`${id}-end`}
              type="date"
              min={DATE_MIN}
              max={DATE_MAX}
              value={endDate.value}
              onChange={(e) => endDate.setValue(e.target.value)}
              {...ariaFor(endDate, `${id}-end`, bad('endDate'), errorId)}
            />
            <StaleHint id={`${id}-end`} draft={endDate} />
          </p>
          <button type="submit" disabled={busy || !dirty}>
            Save sprint details
          </button>
        </form>
      ) : null}

      <h4>Capacity</h4>
      {showCapacity ? (
        <table className="data-table">
          <caption>
            Capacity for {detail.name}, {plural(capacity.workingDays, 'working day')}
          </caption>
          <thead>
            <tr>
              <th scope="col">Person</th>
              <th scope="col">Days off</th>
              <th scope="col">Focus factor</th>
              <th scope="col">Available days</th>
              <th scope="col">Capacity days</th>
              {canEdit ? <th scope="col">Save</th> : null}
            </tr>
          </thead>
          <tbody>
            {capacity.members.map((m) => (
              <CapacityRow
                key={m.userId}
                member={m}
                workingDays={capacity.workingDays}
                sprintId={detail.id}
                sprintName={detail.name}
                canEdit={canEdit && detail.state !== 'completed'}
                actions={actions}
              />
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row">Team total</th>
              <td />
              <td />
              <td>{capacity.team.availableDays}</td>
              <td>{capacity.team.capacityDays}</td>
              {canEdit ? <td /> : null}
            </tr>
          </tfoot>
        </table>
      ) : (
        <p>No Owners or Members to plan capacity for.</p>
      )}
      <p className="filter-hint">
        Capacity days are available days times the focus factor (default {DEFAULT_FOCUS_FACTOR}).
        Team capacity: {dayText(capacity.team.capacityDays)}.
      </p>

      {canEdit && detail.state === 'planned' ? (
        <p>
          <button type="button" disabled={otherActive} onClick={() => setDialog('start')}>
            Start sprint
          </button>
          {otherActive ? (
            <span className="filter-hint"> Another sprint is active. Complete it first.</span>
          ) : null}
        </p>
      ) : null}
      {canEdit && detail.state === 'active' ? (
        <p>
          <button type="button" onClick={() => setDialog('complete')}>
            Complete sprint
          </button>
        </p>
      ) : null}
      {dialog === 'start' ? (
        <StartSprintDialog detail={detail} actions={actions} onClose={() => setDialog(undefined)} />
      ) : null}
      {dialog === 'complete' ? (
        <CompleteSprintDialog
          detail={detail}
          planned={planned}
          actions={actions}
          onClose={() => setDialog(undefined)}
        />
      ) : null}
    </div>
  );
}
