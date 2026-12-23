import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { StatusGroupName } from '../../../shared/commands/common.js';
import { useLatest } from '../../api/client.js';
import type { BoardColumn } from '../../app/boardContext.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { ModalDialog } from '../../components/ModalDialog.js';
import { MAX_COLUMNS, MIN_COLUMNS, STATUS_GROUP_OPTIONS } from '../boards/boardForm.js';
import { queryKeys } from '../live/queryKeys.js';
import { commonProblem, runBoardCommand } from './boardCommand.js';

interface ColumnInfo {
  id: string;
  name: string;
  version: number;
  statusGroup: StatusGroupName;
  wipLimit: number | null;
}

interface Edit {
  name: string;
  wip: string;
  /** The column version the edit started from: the save sends it, so a clash is a conflict. */
  version: number;
}

type Focus = { kind: 'move'; id: string; dir: 'up' | 'down' } | { kind: 'archive'; index: number };

const GROUP_LABELS = new Map(STATUS_GROUP_OPTIONS.map((o) => [o.value, o.label]));
const GROUPS = new Set<string>(STATUS_GROUP_OPTIONS.map((o) => o.value));

function infoOf(column: BoardColumn): ColumnInfo {
  const group = typeof column.statusGroup === 'string' ? column.statusGroup : '';
  return {
    id: column.id,
    name: column.name,
    version: column.version,
    statusGroup: (GROUPS.has(group) ? group : 'todo') as StatusGroupName,
    wipLimit: typeof column.wipLimit === 'number' ? column.wipLimit : null,
  };
}

const WIP_MESSAGE = 'The WIP limit must be a whole number from 1 to 999, or empty.';
const NAME_MESSAGE = 'Enter a name of up to 60 characters.';

function nameOk(name: string): boolean {
  const trimmed = name.trim();
  return trimmed !== '' && [...trimmed].length <= 60;
}

function wipOk(wip: string): boolean {
  const trimmed = wip.trim();
  return trimmed === '' || (/^\d{1,3}$/.test(trimmed) && Number(trimmed) >= 1);
}

function without(edits: Record<string, Edit>, id: string): Record<string, Edit> {
  const next = { ...edits };
  delete next[id];
  return next;
}

function wipText(limit: number | null): string {
  return limit === null ? '' : String(limit);
}

/** The column to offer first when cards must move: a neighbour in the same status group, else the next one. */
function defaultTarget(columns: readonly ColumnInfo[], column: ColumnInfo): string {
  const others = columns.filter((c) => c.id !== column.id);
  return (others.find((c) => c.statusGroup === column.statusGroup) ?? others[0])?.id ?? '';
}

function ArchiveColumnDialog({
  column,
  others,
  initial,
  busy,
  problem,
  onConfirm,
  onCancel,
}: {
  column: ColumnInfo;
  others: readonly ColumnInfo[];
  initial: string;
  busy: boolean;
  problem: string | undefined;
  onConfirm: (moveTo: string) => void;
  onCancel: () => void;
}): ReactNode {
  const selectId = useId();
  const textId = useId();
  const [chosen, setChosen] = useState<string | undefined>();
  const stale = chosen !== undefined && !others.some((o) => o.id === chosen);
  const target = chosen !== undefined && !stale ? chosen : initial;
  return (
    <ModalDialog
      title={`Archive ${column.name}?`}
      onClose={onCancel}
      describedBy={textId}
      busy={busy}
    >
      <p id={textId}>
        The column leaves the board. Every card in it, archived cards too, moves to the column you
        choose and keeps its order. Moving to a Done column marks the cards done.
      </p>
      {stale ? (
        <p role="alert">The column you chose was archived elsewhere. Another one is selected.</p>
      ) : null}
      {problem ? <p role="alert">{problem}</p> : null}
      <div className="form-field">
        <label htmlFor={selectId}>Move cards to</label>
        <select id={selectId} value={target} onChange={(event) => setChosen(event.target.value)}>
          {others.map((other) => (
            <option key={other.id} value={other.id}>
              {other.name} ({GROUP_LABELS.get(other.statusGroup)})
            </option>
          ))}
        </select>
      </div>
      <div className="dialog-actions">
        <button type="button" data-autofocus disabled={busy} onClick={onCancel}>
          Cancel
        </button>
        <button type="button" disabled={busy || target === ''} onClick={() => onConfirm(target)}>
          Archive column
        </button>
      </div>
    </ModalDialog>
  );
}

/**
 * The columns editor (REQ-BRD-05). Every action is its own command with the column's `version`:
 * add, rename, set or clear a WIP limit, move, and archive with a column to move the cards to.
 * The list is the live `useBoard()` columns, so a change by someone else shows up at once.
 */
export function ColumnsEditor({
  boardKey,
  columns: rawColumns,
  canEdit,
}: {
  boardKey: string;
  columns: readonly BoardColumn[];
  canEdit: boolean;
}): ReactNode {
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const columns = rawColumns.map(infoOf);
  const headingId = useId();
  const [edits, setEdits] = useState<Record<string, Edit>>({});
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [archivingId, setArchivingId] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  const [ownArchive, setOwnArchive] = useState<string | undefined>();
  const [dialogProblem, setDialogProblem] = useState<string | undefined>();
  const [addName, setAddName] = useState('');
  const [addGroup, setAddGroup] = useState<StatusGroupName>('in_progress');
  const [addWip, setAddWip] = useState('');
  const [addProblem, setAddProblem] = useState<string | undefined>();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const inputs = useRef(new Map<string, HTMLInputElement>());
  const addRef = useRef<HTMLInputElement | null>(null);
  const pendingFocus = useRef<Focus | null>(null);

  // The dialog reads the live column, so its version and name never go stale.
  const archiving = columns.find((c) => c.id === archivingId);
  if (archivingId !== undefined && archiving === undefined) {
    // The column went away: close the dialog (and say so unless this page archived it).
    setArchivingId(undefined);
    if (ownArchive !== archivingId) {
      setNotice('The column you were archiving was archived or removed elsewhere.');
    }
  }

  const setProblem = (key: string, message: string | undefined): void =>
    setProblems((all) => {
      const next = { ...all };
      if (message === undefined) delete next[key];
      else next[key] = message;
      return next;
    });
  const button =
    (id: string, kind: 'up' | 'down' | 'archive') =>
    (element: HTMLButtonElement | null): void => {
      const key = `${id}-${kind}`;
      if (element) buttons.current.set(key, element);
      else buttons.current.delete(key);
    };
  const input = (id: string) => (element: HTMLInputElement | null) => {
    if (element) inputs.current.set(id, element);
    else inputs.current.delete(id);
  };

  // After a refresh the pressed button may be gone or disabled: put focus on the nearest control
  // that still works, so keyboard users do not fall back to the top of the page.
  const columnIds = columns.map((c) => c.id).join(',');
  useEffect(() => {
    const target = pendingFocus.current;
    if (target === null || busy || archiving !== undefined) return;
    pendingFocus.current = null;
    const usable = (el: HTMLElement | null | undefined): el is HTMLElement =>
      el !== null && el !== undefined && el.isConnected && !(el as HTMLButtonElement).disabled;
    if (target.kind === 'move') {
      const same = buttons.current.get(`${target.id}-${target.dir}`);
      const other = buttons.current.get(`${target.id}-${target.dir === 'up' ? 'down' : 'up'}`);
      (usable(same) ? same : other)?.focus();
      return;
    }
    const list = columnIds === '' ? [] : columnIds.split(',');
    const next = list[target.index];
    const previous = list[target.index - 1];
    [
      next ? buttons.current.get(`${next}-archive`) : undefined,
      previous ? buttons.current.get(`${previous}-archive`) : undefined,
      addRef.current,
    ]
      .find(usable)
      ?.focus();
  }, [columnIds, busy, archiving]);

  /** Runs one command, then refreshes the board. Returns true when it was applied. */
  const run = async (
    name: string,
    input: unknown,
    failed: (message: string) => void,
    fallback: string,
    options: { conflictKey?: string; validation?: string; onFailure?: () => void } = {},
  ): Promise<boolean> => {
    const { conflictKey, validation = fallback, onFailure } = options;
    if (busy) return false;
    setBusy(true);
    const current = begin();
    const result = await runBoardCommand(boardKey, name, input);
    if (!current()) return false;
    if (!result.ok) {
      const error = result.error;
      failed(
        error.code === 'version_conflict'
          ? 'This column was changed by someone else. The latest values are shown.'
          : error.code === 'validation_failed'
            ? validation
            : commonProblem(error, fallback),
      );
      // Before the refetch below: when the column is gone, the notice must not be hidden.
      onFailure?.();
      if (error.code === 'version_conflict' || error.code === 'not_found') {
        if (conflictKey !== undefined) {
          setEdits((all) => {
            const next = { ...all };
            delete next[conflictKey];
            return next;
          });
        }
        await queryClient.invalidateQueries({ queryKey: queryKeys.boardAll(boardKey) });
        if (!current()) return false;
      }
      setBusy(false);
      return false;
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.boardAll(boardKey) });
    if (!current()) return false;
    setBusy(false);
    return true;
  };

  const edit = (column: ColumnInfo, patch: Partial<Edit>): void =>
    setEdits((all) => ({
      ...all,
      [column.id]: {
        name: all[column.id]?.name ?? column.name,
        wip: all[column.id]?.wip ?? wipText(column.wipLimit),
        version: all[column.id]?.version ?? column.version,
        ...patch,
      },
    }));

  const save = async (column: ColumnInfo): Promise<void> => {
    const draft = edits[column.id];
    if (!draft) return;
    if (!nameOk(draft.name)) {
      setProblem(column.id, NAME_MESSAGE);
      inputs.current.get(column.id)?.focus();
      return;
    }
    if (!wipOk(draft.wip)) {
      setProblem(column.id, WIP_MESSAGE);
      return;
    }
    setProblem(column.id, undefined);
    const body: Record<string, unknown> = { columnId: column.id, expectedVersion: draft.version };
    const name = draft.name.trim();
    if (name !== column.name) body.name = name;
    const wip = draft.wip.trim() === '' ? null : Number(draft.wip);
    if (wip !== column.wipLimit) body.wipLimit = wip;
    if (Object.keys(body).length === 2) {
      setEdits((all) => without(all, column.id));
      return;
    }
    const ok = await run(
      'column.update',
      body,
      (message) => setProblem(column.id, message),
      'Could not save the column. Try again.',
      { conflictKey: column.id, validation: 'Check the column name and WIP limit.' },
    );
    if (ok) {
      setEdits((all) => without(all, column.id));
      announce(`${name} saved`);
    }
  };

  const move = async (column: ColumnInfo, index: number, by: number): Promise<void> => {
    const to = index + by;
    if (to < 0 || to >= columns.length) return;
    pendingFocus.current = { kind: 'move', id: column.id, dir: by < 0 ? 'up' : 'down' };
    setProblem(column.id, undefined);
    const ok = await run(
      'column.reorder',
      { columnId: column.id, expectedVersion: column.version, position: to },
      (message) => setProblem(column.id, message),
      'Could not move the column. Try again.',
    );
    if (ok) announce(`${column.name} moved to position ${to + 1} of ${columns.length}`);
  };

  const archive = async (column: ColumnInfo, index: number, moveTo: string): Promise<void> => {
    setDialogProblem(undefined);
    pendingFocus.current = { kind: 'archive', index };
    setOwnArchive(column.id);
    const ok = await run(
      'column.archive',
      { columnId: column.id, expectedVersion: column.version, moveItemsTo: moveTo },
      setDialogProblem,
      'Could not archive the column. Try again.',
      {
        validation: 'The column to move cards to is not valid. Choose another.',
        onFailure: () => setOwnArchive(undefined),
      },
    );
    if (ok) {
      const target = columns.find((c) => c.id === moveTo);
      setArchivingId(undefined);
      announce(`${column.name} archived, cards moved to ${target?.name ?? 'another column'}`);
    } else {
      pendingFocus.current = null;
    }
  };

  const add = async (): Promise<void> => {
    if (!nameOk(addName)) {
      setAddProblem(NAME_MESSAGE);
      addRef.current?.focus();
      return;
    }
    if (!wipOk(addWip)) {
      setAddProblem(WIP_MESSAGE);
      return;
    }
    setAddProblem(undefined);
    const name = addName.trim();
    const body: Record<string, unknown> = {
      name,
      statusGroup: addGroup,
      position: columns.length,
    };
    if (addWip.trim() !== '') body.wipLimit = Number(addWip);
    const ok = await run(
      'column.create',
      body,
      setAddProblem,
      'Could not add the column. Try again.',
      { validation: 'Check the column name and WIP limit.' },
    );
    if (ok) {
      setAddName('');
      setAddWip('');
      announce(`Column ${name} added`);
      addRef.current?.focus();
    }
  };

  if (!canEdit) {
    return (
      <section aria-labelledby={headingId}>
        <h3 id={headingId}>Columns</h3>
        <ol className="settings-columns">
          {columns.map((c) => (
            <li key={c.id}>
              {c.name} ({GROUP_LABELS.get(c.statusGroup)}
              {c.wipLimit === null ? '' : `, WIP limit ${c.wipLimit}`})
            </li>
          ))}
        </ol>
      </section>
    );
  }

  return (
    <section aria-labelledby={headingId}>
      <h3 id={headingId}>Columns</h3>
      <p className="form-hint">
        {MIN_COLUMNS} to {MAX_COLUMNS} columns, in board order. Each change is saved as you make it.
        A WIP limit warns when a column holds more cards than the limit. A column keeps its status
        group.
      </p>
      {notice ? <p role="status">{notice}</p> : null}
      <ol className="column-editor">
        {columns.map((column, index) => {
          const draft = edits[column.id];
          const name = draft?.name ?? column.name;
          const wip = draft?.wip ?? wipText(column.wipLimit);
          const dirty =
            draft !== undefined && (name !== column.name || wip !== wipText(column.wipLimit));
          const problem = problems[column.id];
          return (
            <li key={column.id}>
              <form
                className="column-row"
                noValidate
                onSubmit={(event) => {
                  event.preventDefault();
                  void save(column);
                }}
              >
                <div className="form-field">
                  <label
                    htmlFor={`${headingId}-name-${column.id}`}
                  >{`Column ${index + 1} name`}</label>
                  <input
                    id={`${headingId}-name-${column.id}`}
                    ref={input(column.id)}
                    type="text"
                    maxLength={60}
                    autoComplete="off"
                    value={name}
                    aria-invalid={problem === NAME_MESSAGE ? true : undefined}
                    aria-describedby={
                      problem === NAME_MESSAGE ? `${headingId}-problem-${column.id}` : undefined
                    }
                    onChange={(event) => edit(column, { name: event.target.value })}
                  />
                </div>
                <div className="form-field">
                  <label htmlFor={`${headingId}-wip-${column.id}`}>
                    {`Column ${index + 1} WIP limit (optional)`}
                  </label>
                  <input
                    id={`${headingId}-wip-${column.id}`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    value={wip}
                    aria-invalid={problem === WIP_MESSAGE ? true : undefined}
                    aria-describedby={
                      problem === WIP_MESSAGE ? `${headingId}-problem-${column.id}` : undefined
                    }
                    onChange={(event) => edit(column, { wip: event.target.value })}
                  />
                </div>
                <p>{GROUP_LABELS.get(column.statusGroup)}</p>
                <div className="column-actions">
                  <button type="submit" disabled={!dirty} aria-label={`Save: ${column.name}`}>
                    Save
                  </button>
                  <button
                    ref={button(column.id, 'up')}
                    type="button"
                    disabled={index === 0}
                    onClick={() => void move(column, index, -1)}
                    aria-label={`Move up: ${column.name}`}
                  >
                    Move up
                  </button>
                  <button
                    ref={button(column.id, 'down')}
                    type="button"
                    disabled={index === columns.length - 1}
                    onClick={() => void move(column, index, 1)}
                    aria-label={`Move down: ${column.name}`}
                  >
                    Move down
                  </button>
                  <button
                    ref={button(column.id, 'archive')}
                    type="button"
                    disabled={columns.length <= MIN_COLUMNS}
                    onClick={() => {
                      setDialogProblem(undefined);
                      setNotice(undefined);
                      setArchivingId(column.id);
                    }}
                    aria-label={`Archive: ${column.name}`}
                  >
                    Archive
                  </button>
                </div>
              </form>
              {problem ? (
                <p id={`${headingId}-problem-${column.id}`} role="alert" className="form-error">
                  {problem}
                </p>
              ) : null}
            </li>
          );
        })}
      </ol>
      <div className="column-add">
        <h4>Add a column</h4>
        <div className="form-field">
          <label htmlFor={`${headingId}-add-name`}>New column name</label>
          <input
            id={`${headingId}-add-name`}
            ref={addRef}
            type="text"
            maxLength={60}
            autoComplete="off"
            value={addName}
            onChange={(event) => setAddName(event.target.value)}
          />
        </div>
        <div className="form-field">
          <label htmlFor={`${headingId}-add-group`}>New column status group</label>
          <select
            id={`${headingId}-add-group`}
            value={addGroup}
            onChange={(event) => setAddGroup(event.target.value as StatusGroupName)}
          >
            {STATUS_GROUP_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor={`${headingId}-add-wip`}>New column WIP limit (optional)</label>
          <input
            id={`${headingId}-add-wip`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={addWip}
            onChange={(event) => setAddWip(event.target.value)}
          />
        </div>
        {addProblem ? (
          <p role="alert" className="form-error">
            {addProblem}
          </p>
        ) : null}
        <button type="button" disabled={columns.length >= MAX_COLUMNS} onClick={() => void add()}>
          Add column
        </button>
      </div>
      {archiving ? (
        <ArchiveColumnDialog
          column={archiving}
          others={columns.filter((c) => c.id !== archiving.id)}
          initial={defaultTarget(columns, archiving)}
          busy={busy}
          problem={dialogProblem}
          onConfirm={(moveTo) =>
            void archive(
              archiving,
              columns.findIndex((c) => c.id === archiving.id),
              moveTo,
            )
          }
          onCancel={() => setArchivingId(undefined)}
        />
      ) : null}
    </section>
  );
}
