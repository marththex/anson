import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AUTONOMY_MODES } from '../../../shared/autonomy.js';
import type { AutonomyMode } from '../../../shared/autonomy.js';
import { SPRINT_LENGTHS } from '../../../shared/commands/boards.js';
import type { StatusGroupName } from '../../../shared/commands/common.js';
import { api, useLatest } from '../../api/client.js';
import { useAnnouncer } from '../../components/Announcer.js';
import {
  ErrorSummary,
  errorFor,
  fieldId,
  retryMessage,
  useFormProblems,
} from '../../components/FormParts.js';
import type { FieldProblem } from '../../components/FormParts.js';
import { queryKeys } from '../live/queryKeys.js';
import {
  KEY_MESSAGE,
  KEY_TAKEN_MESSAGE,
  MAX_COLUMNS,
  MIN_COLUMNS,
  SPRINT_LENGTH_LABELS,
  STATUS_GROUP_OPTIONS,
  WEEKDAYS,
  cleanKey,
  defaultTimeZone,
  fieldNames,
  initialDraft,
  serverProblems,
  suggestKey,
  timeZoneList,
  toInput,
  validateDraft,
} from './boardForm.js';
import type { BoardDraft, ColumnDraft } from './boardForm.js';

interface CreatedBody {
  value?: { key?: string };
}

const AUTONOMY_LABELS: Record<AutonomyMode, { label: string; help: string }> = {
  autopilot: {
    label: 'Autopilot',
    help: 'Anson makes changes on its own and you can undo them.',
  },
  supervised: {
    label: 'Supervised',
    help: 'Anson proposes changes and waits for your approval.',
  },
};

function describedBy(id: string, hint: boolean, error: string | undefined): string | undefined {
  return (
    [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined
  );
}

function Field({
  formId,
  name,
  label,
  hint,
  error,
  children,
}: {
  formId: string;
  name: string;
  label: string;
  hint?: string;
  error?: string | undefined;
  children: (props: {
    id: string;
    'aria-describedby': string | undefined;
    'aria-invalid': true | undefined;
  }) => ReactNode;
}): ReactNode {
  const id = fieldId(formId, name);
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="form-hint">
          {hint}
        </p>
      ) : null}
      {children({
        id,
        'aria-describedby': describedBy(id, Boolean(hint), error),
        'aria-invalid': error ? true : undefined,
      })}
      {error ? (
        <p id={`${id}-error`} className="form-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The create-board form (REQ-BRD-01), used by "Create your first board", the switcher's "New
 * board" and the setup wizard. It sends `board.create`, refreshes the board list and calls
 * `onCreated` with the new key; the caller decides where to go. The server stays the authority:
 * its field errors and `key_taken` are shown on the right fields.
 */
export function CreateBoardForm({
  onCreated,
  onCancel,
  submitLabel = 'Create board',
  onBusyChange,
}: {
  onCreated: (key: string) => void;
  onCancel?: (() => void) | undefined;
  submitLabel?: string;
  /** Tells the page while a create request is in flight (the wizard disables Skip). */
  onBusyChange?: ((busy: boolean) => void) | undefined;
}): ReactNode {
  const formId = useId().replace(/:/g, '');
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const zones = useMemo(() => timeZoneList(), []);
  const [draft, setDraft] = useState<BoardDraft>(() => initialDraft(defaultTimeZone(zones)));
  const [form, { formRef, summaryRef }] = useFormProblems(formId);
  const [busy, setBusy] = useState(false);
  const busyChange = useRef(onBusyChange);
  useEffect(() => {
    busyChange.current = onBusyChange;
  });
  useEffect(() => {
    busyChange.current?.(busy);
  }, [busy]);

  const update = (patch: Partial<BoardDraft>): void => setDraft((d) => ({ ...d, ...patch }));
  const updateColumn = (id: number, patch: Partial<ColumnDraft>): void =>
    setDraft((d) => ({
      ...d,
      columns: d.columns.map((c) => (c.id === id ? { ...c, ...patch } : c)),
    }));
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const addRef = useRef<HTMLButtonElement | null>(null);
  const pendingFocus = useRef<
    { kind: 'move'; id: number; dir: 'up' | 'down' } | { kind: 'remove'; index: number } | null
  >(null);
  const setButton =
    (id: number, kind: 'up' | 'down' | 'remove') =>
    (element: HTMLButtonElement | null): void => {
      const key = `${id}-${kind}`;
      if (element) buttons.current.set(key, element);
      else buttons.current.delete(key);
    };
  const labelOf = (column: ColumnDraft, index: number): string =>
    column.name.trim() || `Column ${index + 1}`;

  // After a move or remove the pressed button may be gone or disabled: put focus on the nearest
  // control that still works, so keyboard users do not fall back to the top of the page.
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null) return;
    pendingFocus.current = null;
    const usable = (el: HTMLButtonElement | null | undefined): el is HTMLButtonElement =>
      el !== null && el !== undefined && !el.disabled;
    const cols = draft.columns;
    if (target.kind === 'move') {
      const index = cols.findIndex((c) => c.id === target.id);
      const same = buttons.current.get(`${target.id}-${target.dir}`);
      const other = buttons.current.get(`${target.id}-${target.dir === 'up' ? 'down' : 'up'}`);
      if (index >= 0) (usable(same) ? same : other)?.focus();
      return;
    }
    const next = cols[target.index];
    const previous = cols[target.index - 1];
    const candidates = [
      next ? buttons.current.get(`${next.id}-remove`) : undefined,
      previous ? buttons.current.get(`${previous.id}-remove`) : undefined,
      addRef.current,
    ];
    candidates.find(usable)?.focus();
  }, [draft.columns]);

  const moveColumn = (index: number, by: number): void => {
    const column = draft.columns[index];
    const to = index + by;
    if (!column || to < 0 || to >= draft.columns.length) return;
    const columns = [...draft.columns];
    columns.splice(index, 1);
    columns.splice(to, 0, column);
    pendingFocus.current = { kind: 'move', id: column.id, dir: by < 0 ? 'up' : 'down' };
    update({ columns });
    announce(`${labelOf(column, index)} moved to position ${to + 1} of ${columns.length}`);
  };
  const removeColumn = (index: number): void => {
    const column = draft.columns[index];
    if (!column || draft.columns.length <= MIN_COLUMNS) return;
    pendingFocus.current = { kind: 'remove', index };
    update({ columns: draft.columns.filter((c) => c.id !== column.id) });
    announce(`${labelOf(column, index)} removed`);
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const problems = validateDraft(draft, zones);
    if (problems.length > 0) {
      form.fail(problems);
      return;
    }
    form.clear();
    setBusy(true);
    announce('Creating the board');
    const current = begin();
    const result = await api.post<CreatedBody>('/api/boards', { input: toInput(draft) });
    if (!current()) return;
    if (result.ok) {
      const key = result.value.value?.key ?? draft.key;
      await queryClient.invalidateQueries({ queryKey: queryKeys.boardsAll });
      announce(`Board ${draft.name.trim()} created`);
      onCreated(key);
      return; // stays busy: the caller navigates away from this form
    }
    setBusy(false);
    const error = result.error;
    if (error.code === 'key_taken') {
      form.fail([{ name: fieldNames.key, message: KEY_TAKEN_MESSAGE }]);
    } else if (error.code === 'validation_failed') {
      const list: FieldProblem[] = serverProblems(error.fields ?? [], draft.columns.length);
      form.fail(list, list.length === 0 ? 'The board details are not valid.' : undefined);
    } else if (error.code === 'rate_limited') {
      form.fail([], retryMessage(error.retryAfterMs));
    } else if (error.code === 'forbidden') {
      form.fail([], 'You are not allowed to create boards.');
    } else {
      form.fail([], 'Could not create the board. Try again.');
    }
  };

  const err = (name: string): string | undefined => errorFor(form.problems, name);
  const daysError = err(fieldNames.workingDays);
  const columnsError = err(fieldNames.columns);
  const autonomyError = err(fieldNames.autonomyMode);
  const columnsId = fieldId(formId, fieldNames.columns);

  return (
    <form
      ref={formRef}
      className="auth-form create-board-form"
      noValidate
      onSubmit={(event) => void submit(event)}
      aria-busy={busy}
    >
      <ErrorSummary
        formId={formId}
        problems={form.problems}
        general={form.general}
        extra={form.extra}
        summaryRef={summaryRef}
      />
      <Field formId={formId} name={fieldNames.name} label="Board name" error={err(fieldNames.name)}>
        {(props) => (
          <input
            {...props}
            name="name"
            type="text"
            required
            maxLength={100}
            autoComplete="off"
            value={draft.name}
            onChange={(event) => {
              const name = event.target.value;
              update(draft.keyTouched ? { name } : { name, key: suggestKey(name) });
            }}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name={fieldNames.key}
        label="Board key"
        hint={`${KEY_MESSAGE} Item keys look like ${draft.key || 'KEY'}-12. The key cannot be changed later.`}
        error={err(fieldNames.key)}
      >
        {(props) => (
          <input
            {...props}
            name="key"
            type="text"
            required
            maxLength={6}
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={draft.key}
            onChange={(event) => update({ key: cleanKey(event.target.value), keyTouched: true })}
          />
        )}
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
            name="timezone"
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
      <fieldset
        aria-describedby={describedBy(fieldId(formId, fieldNames.workingDays), false, daysError)}
      >
        <legend>Working days</legend>
        {WEEKDAYS.map((day, index) => {
          const checked = draft.workingDays.includes(day.value);
          return (
            <label key={day.value} className="check-label">
              <input
                type="checkbox"
                {...(index === 0
                  ? {
                      id: fieldId(formId, fieldNames.workingDays),
                      'aria-invalid': daysError ? (true as const) : undefined,
                      'aria-describedby': describedBy(
                        fieldId(formId, fieldNames.workingDays),
                        false,
                        daysError,
                      ),
                    }
                  : {})}
                checked={checked}
                onChange={() =>
                  update({
                    workingDays: checked
                      ? draft.workingDays.filter((d) => d !== day.value)
                      : [...draft.workingDays, day.value],
                  })
                }
              />{' '}
              {day.label}
            </label>
          );
        })}
        {daysError ? (
          <p id={`${fieldId(formId, fieldNames.workingDays)}-error`} className="form-error">
            {daysError}
          </p>
        ) : null}
      </fieldset>
      <Field
        formId={formId}
        name={fieldNames.sprintLengthDays}
        label="Sprint length"
        error={err(fieldNames.sprintLengthDays)}
      >
        {(props) => (
          <select
            {...props}
            name="sprintLengthDays"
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
        error={err(fieldNames.sprintStartDow)}
      >
        {(props) => (
          <select
            {...props}
            name="sprintStartDow"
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
      <fieldset aria-describedby={describedBy(columnsId, true, columnsError)}>
        <legend>Columns</legend>
        <p id={`${columnsId}-hint`} className="form-hint">
          {MIN_COLUMNS} to {MAX_COLUMNS} columns, in board order. You need a To Do and a Done
          column. A WIP limit warns when a column holds more cards than the limit.
        </p>
        <ol className="column-editor">
          {draft.columns.map((column, index) => (
            <li key={column.id}>
              <Field
                formId={formId}
                name={fieldNames.columnName(index)}
                label={`Column ${index + 1} name`}
                error={err(fieldNames.columnName(index))}
              >
                {(props) => (
                  <input
                    {...props}
                    type="text"
                    maxLength={60}
                    autoComplete="off"
                    value={column.name}
                    onChange={(event) => updateColumn(column.id, { name: event.target.value })}
                  />
                )}
              </Field>
              <Field
                formId={formId}
                name={fieldNames.columnGroup(index)}
                label={`Column ${index + 1} status group`}
                error={err(fieldNames.columnGroup(index))}
              >
                {(props) => (
                  <select
                    {...props}
                    value={column.statusGroup}
                    onChange={(event) =>
                      updateColumn(column.id, {
                        statusGroup: event.target.value as StatusGroupName,
                      })
                    }
                  >
                    {STATUS_GROUP_OPTIONS.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field
                formId={formId}
                name={fieldNames.columnWip(index)}
                label={`Column ${index + 1} WIP limit (optional)`}
                error={err(fieldNames.columnWip(index))}
              >
                {(props) => (
                  <input
                    {...props}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={column.wipLimit}
                    onChange={(event) => updateColumn(column.id, { wipLimit: event.target.value })}
                  />
                )}
              </Field>
              <div className="column-actions">
                <button
                  ref={setButton(column.id, 'up')}
                  type="button"
                  disabled={index === 0}
                  onClick={() => moveColumn(index, -1)}
                  aria-label={`Move up: ${labelOf(column, index)}`}
                >
                  Move up
                </button>
                <button
                  ref={setButton(column.id, 'down')}
                  type="button"
                  disabled={index === draft.columns.length - 1}
                  onClick={() => moveColumn(index, 1)}
                  aria-label={`Move down: ${labelOf(column, index)}`}
                >
                  Move down
                </button>
                <button
                  ref={setButton(column.id, 'remove')}
                  type="button"
                  disabled={draft.columns.length <= MIN_COLUMNS}
                  onClick={() => removeColumn(index)}
                  aria-label={`Remove: ${labelOf(column, index)}`}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
        {columnsError ? (
          <p id={`${columnsId}-error`} className="form-error">
            {columnsError}
          </p>
        ) : null}
        <button
          type="button"
          id={columnsId}
          ref={addRef}
          disabled={draft.columns.length >= MAX_COLUMNS}
          onClick={() =>
            update({
              columns: [
                ...draft.columns,
                { id: draft.nextColumnId, name: '', statusGroup: 'in_progress', wipLimit: '' },
              ],
              nextColumnId: draft.nextColumnId + 1,
            })
          }
        >
          Add column
        </button>
      </fieldset>
      <fieldset
        aria-describedby={describedBy(
          fieldId(formId, fieldNames.autonomyMode),
          true,
          autonomyError,
        )}
      >
        <legend>Anson autonomy</legend>
        <p id={`${fieldId(formId, fieldNames.autonomyMode)}-hint`} className="form-hint">
          The choice is saved with the board. Anson&apos;s assistant arrives in a later release.
        </p>
        {AUTONOMY_MODES.map((mode, index) => (
          <label key={mode} className="check-label">
            <input
              type="radio"
              name="autonomyMode"
              value={mode}
              {...(index === 0
                ? {
                    id: fieldId(formId, fieldNames.autonomyMode),
                  }
                : {})}
              checked={draft.autonomyMode === mode}
              onChange={() => update({ autonomyMode: mode })}
            />{' '}
            {AUTONOMY_LABELS[mode].label}: {AUTONOMY_LABELS[mode].help}
          </label>
        ))}
        {autonomyError ? (
          <p id={`${fieldId(formId, fieldNames.autonomyMode)}-error`} className="form-error">
            {autonomyError}
          </p>
        ) : null}
      </fieldset>
      <div className="form-actions">
        <button type="submit" disabled={busy}>
          {busy ? 'Creating board' : submitLabel}
        </button>
        {onCancel ? (
          <button type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        ) : null}
      </div>
    </form>
  );
}
