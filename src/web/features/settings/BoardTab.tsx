import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { SPRINT_LENGTHS } from '../../../shared/commands/boards.js';
import { useBoard } from '../../app/boardContext.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { ErrorSummary, errorFor, fieldId, useFormProblems } from '../../components/FormParts.js';
import type { FieldProblem } from '../../components/FormParts.js';
import { useLatest } from '../../api/client.js';
import { Field, describedBy } from '../boards/Field.js';
import {
  SPRINT_LENGTH_LABELS,
  WEEKDAYS,
  fieldNames,
  serverProblems,
  timeZoneList,
} from '../boards/boardForm.js';
import { queryKeys } from '../live/queryKeys.js';
import { ArchiveBoard } from './ArchiveBoard.js';
import { ColumnsEditor } from './ColumnsEditor.js';
import { commonProblem, runBoardCommand } from './boardCommand.js';

interface Values {
  name: string;
  timezone: string;
  workingDays: number[];
  sprintLengthDays: number;
  sprintStartDow: number;
}

interface Base {
  version: number;
  values: Values;
}

/** The fields of `GET /api/boards/:key` that this tab edits. */
function valuesOf(board: Record<string, unknown>): Values {
  const days = Array.isArray(board.workingDays) ? (board.workingDays as number[]) : [];
  return {
    name: typeof board.name === 'string' ? board.name : '',
    timezone: typeof board.timezone === 'string' ? board.timezone : 'UTC',
    workingDays: [...days].sort((a, b) => a - b),
    sprintLengthDays: typeof board.sprintLengthDays === 'number' ? board.sprintLengthDays : 14,
    sprintStartDow: typeof board.sprintStartDow === 'number' ? board.sprintStartDow : 1,
  };
}

function sameValues(a: Values, b: Values): boolean {
  return (
    a.name === b.name &&
    a.timezone === b.timezone &&
    a.sprintLengthDays === b.sprintLengthDays &&
    a.sprintStartDow === b.sprintStartDow &&
    a.workingDays.length === b.workingDays.length &&
    a.workingDays.every((day, index) => day === b.workingDays[index])
  );
}

function validate(values: Values, zones: readonly string[]): FieldProblem[] {
  const problems: FieldProblem[] = [];
  const name = values.name.trim();
  if (name === '' || [...name].length > 100) {
    problems.push({
      name: fieldNames.name,
      message: 'Enter a board name of up to 100 characters.',
    });
  }
  if (!zones.includes(values.timezone)) {
    problems.push({ name: fieldNames.timezone, message: 'Choose a time zone from the list.' });
  }
  if (values.workingDays.length === 0) {
    problems.push({ name: fieldNames.workingDays, message: 'Choose at least one working day.' });
  }
  return problems;
}

function dayNames(days: readonly number[]): string {
  return WEEKDAYS.filter((d) => days.includes(d.value))
    .map((d) => d.label)
    .join(', ');
}

/** What a Member or Viewer sees: the same facts, nothing to edit. */
function ReadOnlyBoard({ values, boardKey }: { values: Values; boardKey: string }): ReactNode {
  const start = WEEKDAYS.find((d) => d.value === values.sprintStartDow)?.label ?? '';
  return (
    <>
      <p>Only an Owner can change these settings.</p>
      <dl className="settings-facts">
        <dt>Name</dt>
        <dd>{values.name}</dd>
        <dt>Key</dt>
        <dd>{boardKey}</dd>
        <dt>Time zone</dt>
        <dd>{values.timezone}</dd>
        <dt>Working days</dt>
        <dd>{dayNames(values.workingDays)}</dd>
        <dt>Sprint length</dt>
        <dd>
          {SPRINT_LENGTH_LABELS[values.sprintLengthDays] ?? `${values.sprintLengthDays} days`}
        </dd>
        <dt>Sprint start day</dt>
        <dd>{start}</dd>
      </dl>
    </>
  );
}

/**
 * The Board settings tab (REQ-BRD-03, REQ-BRD-05, REQ-BRD-06): board details, the columns editor
 * and archiving. Owners (and Admins, who act as Owners) edit; everyone else reads. Saves use the
 * board `version` the edits started from, so a change made elsewhere is a visible conflict.
 */
export function BoardTab({ canRestore }: { canRestore: boolean }): ReactNode {
  const { board, columns, role } = useBoard();
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const formId = useId().replace(/:/g, '');
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const archived = board.archived === true;
  const canEdit = role === 'owner' && !archived;
  const fromBoard = useMemo(() => valuesOf(board), [board]);
  const zones = useMemo(() => {
    const list = timeZoneList();
    return list.includes(fromBoard.timezone) ? list : [fromBoard.timezone, ...list];
  }, [fromBoard.timezone]);

  const [base, setBase] = useState<Base>({ version: board.version, values: fromBoard });
  const [draft, setDraft] = useState<Values>(fromBoard);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const latest = useRef({ version: board.version, values: fromBoard });
  useEffect(() => {
    latest.current = { version: board.version, values: fromBoard };
  });

  // A change from elsewhere (live update) replaces the form while it has no unsaved edits. The
  // state is adjusted while rendering, so the form never shows the old values for a frame.
  if (board.version > base.version && sameValues(draft, base.values)) {
    setBase({ version: board.version, values: fromBoard });
    setDraft(fromBoard);
  }

  const dirty = !sameValues(draft, base.values);
  const update = (patch: Partial<Values>): void => setDraft((d) => ({ ...d, ...patch }));

  const loadLatest = async (): Promise<void> => {
    await queryClient.refetchQueries({ queryKey: queryKeys.view(board.key) });
    setBase(latest.current);
    setDraft(latest.current.values);
    setConflict(false);
    form.clear();
    announce('Loaded the latest board settings');
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy || !canEdit || !dirty) return;
    const problems = validate(draft, zones);
    if (problems.length > 0) {
      form.fail(problems);
      return;
    }
    form.clear();
    setConflict(false);
    setBusy(true);
    const current = begin();
    const input: Record<string, unknown> = { expectedVersion: base.version };
    const name = draft.name.trim();
    if (name !== base.values.name) input.name = name;
    if (draft.timezone !== base.values.timezone) input.timezone = draft.timezone;
    if (dayNames(draft.workingDays) !== dayNames(base.values.workingDays)) {
      input.workingDays = [...draft.workingDays].sort((a, b) => a - b);
    }
    if (draft.sprintLengthDays !== base.values.sprintLengthDays) {
      input.sprintLengthDays = draft.sprintLengthDays;
    }
    if (draft.sprintStartDow !== base.values.sprintStartDow) {
      input.sprintStartDow = draft.sprintStartDow;
    }
    const result = await runBoardCommand<{ version?: number }>(board.key, 'board.update', input);
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      const error = result.error;
      if (error.code === 'version_conflict') {
        setConflict(true);
        form.fail([], commonProblem(error, ''));
      } else if (error.code === 'validation_failed') {
        const list = serverProblems(error.fields ?? [], 0);
        form.fail(list, list.length === 0 ? 'The board settings are not valid.' : undefined);
      } else {
        form.fail([], commonProblem(error, 'Could not save the board settings. Try again.'));
      }
      return;
    }
    const version = result.value.value?.version;
    const saved = { ...draft, name };
    setDraft(saved);
    setBase({ version: typeof version === 'number' ? version : base.version + 1, values: saved });
    announce('Board settings saved');
    await queryClient.invalidateQueries({ queryKey: queryKeys.boardAll(board.key) });
    await queryClient.invalidateQueries({ queryKey: queryKeys.boardsAll });
  };

  const err = (name: string): string | undefined => errorFor(form.problems, name);
  const daysError = err(fieldNames.workingDays);
  const daysId = fieldId(formId, fieldNames.workingDays);

  return (
    <div>
      <h2>Board</h2>
      {archived ? (
        <p role="status">
          This board is archived and read-only.
          {canRestore ? '' : ' An Admin can restore it.'}
        </p>
      ) : null}
      {canEdit ? (
        <form
          ref={formRef}
          className="auth-form settings-board-form"
          noValidate
          onSubmit={(event) => void submit(event)}
          aria-busy={busy}
        >
          <ErrorSummary
            formId={formId}
            problems={form.problems}
            general={form.general}
            extra={
              conflict ? (
                <p>
                  <button type="button" onClick={() => void loadLatest()}>
                    Load latest settings
                  </button>
                </p>
              ) : null
            }
            summaryRef={summaryRef}
          />
          <Field formId={formId} name={fieldNames.name} label="Board name" error={err('name')}>
            {(props) => (
              <input
                {...props}
                type="text"
                required
                maxLength={100}
                autoComplete="off"
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
              />
            )}
          </Field>
          <Field
            formId={formId}
            name="key"
            label="Board key"
            hint="The key cannot be changed. Item keys look like KEY-12."
          >
            {(props) => <input {...props} type="text" readOnly value={board.key} />}
          </Field>
          <Field
            formId={formId}
            name={fieldNames.timezone}
            label="Time zone"
            hint="Sprint dates and working days follow this zone."
            error={err(fieldNames.timezone)}
          >
            {(props) => (
              <select
                {...props}
                value={draft.timezone}
                onChange={(event) => update({ timezone: event.target.value })}
              >
                {zones.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <fieldset aria-describedby={describedBy(daysId, false, daysError)}>
            <legend>Working days</legend>
            {WEEKDAYS.map((day, index) => {
              const checked = draft.workingDays.includes(day.value);
              return (
                <label key={day.value} className="check-label">
                  <input
                    type="checkbox"
                    {...(index === 0
                      ? {
                          id: daysId,
                          'aria-invalid': daysError ? (true as const) : undefined,
                          'aria-describedby': describedBy(daysId, false, daysError),
                        }
                      : {})}
                    checked={checked}
                    onChange={() =>
                      update({
                        workingDays: checked
                          ? draft.workingDays.filter((d) => d !== day.value)
                          : [...draft.workingDays, day.value].sort((a, b) => a - b),
                      })
                    }
                  />{' '}
                  {day.label}
                </label>
              );
            })}
            {daysError ? (
              <p id={`${daysId}-error`} className="form-error">
                {daysError}
              </p>
            ) : null}
          </fieldset>
          <Field
            formId={formId}
            name={fieldNames.sprintLengthDays}
            label="Sprint length"
            hint="Applies to sprints you plan later; running sprints keep their dates."
            error={err(fieldNames.sprintLengthDays)}
          >
            {(props) => (
              <select
                {...props}
                value={draft.sprintLengthDays}
                onChange={(event) => update({ sprintLengthDays: Number(event.target.value) })}
              >
                {SPRINT_LENGTHS.map((days) => (
                  <option key={days} value={days}>
                    {SPRINT_LENGTH_LABELS[days]}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field
            formId={formId}
            name={fieldNames.sprintStartDow}
            label="Sprint start day"
            hint="Applies to sprints you plan later; running sprints keep their dates."
            error={err(fieldNames.sprintStartDow)}
          >
            {(props) => (
              <select
                {...props}
                value={draft.sprintStartDow}
                onChange={(event) => update({ sprintStartDow: Number(event.target.value) })}
              >
                {WEEKDAYS.map((day) => (
                  <option key={day.value} value={day.value}>
                    {day.label}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div className="form-actions">
            <button type="submit" disabled={busy || !dirty}>
              {busy ? 'Saving' : 'Save board settings'}
            </button>
          </div>
        </form>
      ) : (
        <ReadOnlyBoard values={fromBoard} boardKey={board.key} />
      )}
      <ColumnsEditor boardKey={board.key} columns={columns} canEdit={canEdit} />
      {role === 'owner' ? (
        <ArchiveBoard
          boardKey={board.key}
          boardName={board.name}
          version={board.version}
          archived={archived}
          canRestore={canRestore}
        />
      ) : null}
    </div>
  );
}
