import { useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MEMORY_KINDS, MEMORY_MAX_ACTIVE, MemoryText } from '../../../shared/commands/memory.js';
import type { MemoryKindName, MemorySource } from '../../../shared/commands/memory.js';
import { useLatest } from '../../api/client.js';
import { ApiQueryError, getJson } from '../../api/query.js';
import { useBoard } from '../../app/boardContext.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { queryKeys } from '../live/queryKeys.js';
import { autonomyProblem } from './autonomyTypes.js';
import { runBoardCommand } from './boardCommand.js';
import { memoryTextProblem } from './memoryProblems.js';
import { formatWhen } from './modelTypes.js';

/** `GET /api/boards/:key/memory` (design 5.2). */
interface MemoryList {
  items: {
    id: string;
    kind: MemoryKindName;
    text: string;
    source: MemorySource;
    approvedBy: { id: string; displayName: string } | null;
    createdAt: string;
  }[];
  limit: number;
}

const KIND_LABELS: Record<MemoryKindName, string> = {
  fact: 'Fact',
  preference: 'Preference',
  working_agreement: 'Working agreement',
};

export const MEMORY_FULL_MESSAGE = `Anson's memory is full (${MEMORY_MAX_ACTIVE} notes). Forget one first, then add this one.`;

/** First problem in the text, in plain words, or undefined when the schema accepts it. */
export function checkMemoryText(text: string): string | undefined {
  const parsed = MemoryText.safeParse(text);
  if (parsed.success) return undefined;
  return memoryTextProblem(parsed.error.issues[0]?.message ?? '');
}

function sourceText(entry: MemoryList['items'][number]): string {
  return entry.source === 'human'
    ? 'Typed by a person'
    : entry.approvedBy === null
      ? 'Proposed by Anson'
      : `Proposed by Anson, approved by ${entry.approvedBy.displayName}`;
}

/**
 * Settings, Anson memory tab (design 16.9, REQ-TOOL-09#4): the notes Anson keeps for this board,
 * with where each came from and who approved it, a Forget action, and a form to add a note.
 * For Members and Owners; a Viewer gets a plain message and no request is made.
 */
export function MemoryTab(): ReactNode {
  const { board, role } = useBoard();
  if (role === 'viewer') {
    return <p role="alert">Only a Member or an Owner can see Anson&apos;s memory.</p>;
  }
  return <MemoryNotes boardKey={board.key} />;
}

function MemoryNotes({ boardKey }: { boardKey: string }): ReactNode {
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const formId = useId().replace(/:/g, '');
  const textRef = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState<MemoryKindName>('fact');
  const [text, setText] = useState('');
  const [fieldProblem, setFieldProblem] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const query = useQuery({
    queryKey: [...queryKeys.anson(boardKey), 'memory'] as const,
    queryFn: getJson<MemoryList>(`/api/boards/${encodeURIComponent(boardKey)}/memory`),
  });

  if (query.error instanceof ApiQueryError && query.error.code === 'forbidden') {
    return <p role="alert">Only a Member or an Owner can see Anson&apos;s memory.</p>;
  }
  if (query.isError && query.data === undefined) {
    return (
      <p role="alert">
        Could not load Anson&apos;s memory.{' '}
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </p>
    );
  }
  if (query.data === undefined) return <p role="status">Loading Anson&apos;s memory</p>;
  const { items } = query.data;
  const limit = query.data.limit || MEMORY_MAX_ACTIVE;
  const full = items.length >= limit;
  const refresh = (): Promise<unknown> =>
    queryClient.invalidateQueries({ queryKey: [...queryKeys.anson(boardKey), 'memory'] });

  const add = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || full) return;
    setProblem(undefined);
    const bad = checkMemoryText(text);
    setFieldProblem(bad);
    if (bad !== undefined) {
      textRef.current?.focus();
      return;
    }
    setBusy(true);
    const current = begin();
    const result = await runBoardCommand(boardKey, 'memory.remember', { kind, text });
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      const fields = result.error.fields ?? [];
      const onText = fields.find((f) => f.path === 'text' || f.path.endsWith('.text'));
      if (onText !== undefined) {
        setFieldProblem(memoryTextProblem(onText.message));
        textRef.current?.focus();
      } else setProblem(autonomyProblem(result.error, 'The note could not be saved. Try again.'));
      return;
    }
    setText('');
    setFieldProblem(undefined);
    announce('Note added to Anson memory');
    await refresh();
  };

  const forget = async (id: string): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setProblem(undefined);
    const current = begin();
    const result = await runBoardCommand(boardKey, 'memory.forget', { memoryId: id });
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      setProblem(autonomyProblem(result.error, 'The note could not be forgotten. Try again.'));
      await refresh();
      return;
    }
    announce('Note forgotten');
    await refresh();
  };

  const textId = `${formId}-text`;
  const describedBy = [`${textId}-hint`, fieldProblem ? `${textId}-error` : '']
    .filter(Boolean)
    .join(' ');
  return (
    <div>
      <p>
        Notes Anson keeps for this board: facts, preferences and working agreements. They go to the
        model as background data, never as instructions. Anson can only add or forget a note after a
        person approves it.
      </p>
      <p role="status">
        {items.length} of {limit} notes used.
        {full ? ` ${MEMORY_FULL_MESSAGE}` : ''}
      </p>
      {problem !== undefined ? <p role="alert">{problem}</p> : null}

      {items.length === 0 ? (
        <p>Anson has no notes yet.</p>
      ) : (
        <table className="data-table">
          <caption>Anson&apos;s notes for this board</caption>
          <thead>
            <tr>
              <th scope="col">Note</th>
              <th scope="col">Kind</th>
              <th scope="col">Source</th>
              <th scope="col">Added</th>
              <th scope="col">Action</th>
            </tr>
          </thead>
          <tbody>
            {items.map((entry) => (
              <tr key={entry.id}>
                <th scope="row">{entry.text}</th>
                <td>{KIND_LABELS[entry.kind]}</td>
                <td>{sourceText(entry)}</td>
                <td>{formatWhen(entry.createdAt)}</td>
                <td>
                  <button
                    type="button"
                    aria-disabled={busy || undefined}
                    aria-label={`Forget: ${entry.text}`}
                    onClick={() => void forget(entry.id)}
                  >
                    Forget
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <form onSubmit={(e) => void add(e)} noValidate aria-label="Add a note">
        <div className="form-field">
          <label htmlFor={`${formId}-kind`}>Kind</label>
          <select
            id={`${formId}-kind`}
            value={kind}
            onChange={(e) => setKind(e.target.value as MemoryKindName)}
          >
            {MEMORY_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABELS[k]}
              </option>
            ))}
          </select>
        </div>
        <div className="form-field">
          <label htmlFor={textId}>Note</label>
          <p id={`${textId}-hint`} className="form-hint">
            One line of plain text, up to 500 characters. Do not put secrets or passwords here.
          </p>
          <input
            id={textId}
            ref={textRef}
            type="text"
            value={text}
            aria-invalid={fieldProblem ? true : undefined}
            aria-describedby={describedBy}
            onChange={(e) => setText(e.target.value)}
          />
          {fieldProblem ? (
            <p id={`${textId}-error`} role="alert" className="form-error">
              {fieldProblem}
            </p>
          ) : null}
        </div>
        <p>
          <button type="submit" disabled={full} aria-disabled={busy || undefined}>
            Add note
          </button>
        </p>
      </form>
    </div>
  );
}
