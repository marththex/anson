import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useMounted } from '../backlog/useMounted.js';
import { describeEvent } from '../item/History.js';
import { formatWhen } from '../item/itemApi.js';
import { refreshAfterChange } from './NeedsYou.js';
import {
  countText,
  plainName,
  problemText,
  skippedReason,
  undoEvent,
  undoRun,
  useActivity,
} from './panelApi.js';
import type { ActivityRun, RunEvent, UndoRunValue } from './panelApi.js';

const triggerWords: Readonly<Record<string, string>> = {
  request: 'a request in the chat',
  schedule: 'a schedule',
  event: 'a board event',
  manual: 'a person',
};

/** "Moved the item (ANS-3)": a plain sentence for one change. */
export function changeText(event: RunEvent): string {
  const what = describeEvent(event.type, event.changedFields);
  return event.itemKey === null ? what : `${what} (${event.itemKey})`;
}

interface Conflict {
  /** The run's counts when the conflict was found: it holds only until the run changes. */
  signature: string;
  message: string;
  lines: string[];
}

const signatureOf = (run: ActivityRun): string =>
  `${run.eventCount}:${run.undoneCount}:${run.status ?? ''}`;

/** The plain-words lines after `undo.run`: what was left alone, and why. */
function outcomeLines(run: ActivityRun, value: UndoRunValue | undefined): string[] {
  const lines: string[] = [];
  const named = new Map(run.events.map((e) => [e.id, e]));
  const nameOf = (id: number, type: string): string => {
    const known = named.get(id);
    return known === undefined ? describeEvent(type, []) : changeText(known);
  };
  for (const s of value?.skippedEvents ?? []) {
    lines.push(`${nameOf(s.eventId, s.type)} ${skippedReason(s.reason)}.`);
  }
  for (const s of value?.skipped ?? []) {
    const known = named.get(s.eventId);
    const what = known === undefined ? 'A change' : changeText(known);
    lines.push(
      `${what}: ${s.fields.map(plainName).join(', ')} left as it is, because it changed again.`,
    );
  }
  return lines;
}

function RunCard({
  run,
  boardKey,
  canAct,
}: {
  run: ActivityRun;
  boardKey: string;
  canAct: boolean;
}): ReactNode {
  const id = useId();
  const client = useQueryClient();
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [report, setReport] = useState<string[]>([]);
  const [summary, setSummary] = useState('');
  const [conflict, setConflict] = useState<Conflict | undefined>(undefined);
  const titleRef = useRef<HTMLHeadingElement>(null);
  // The pressed button goes away with its result: focus the run's title, never <body>.
  const keepFocus = (): void => titleRef.current?.focus();
  const running = run.status === 'running';
  const blocked = conflict !== undefined && conflict.signature === signatureOf(run);

  const undoWholeRun = async (): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    setReport([]);
    setSummary('');
    const result = await undoRun(boardKey, run.runId);
    if (!mounted.current) return;
    setBusy(false);
    if (result.ok) {
      const value = result.value.value;
      setConflict(undefined);
      setSummary(`Undid ${countText(value?.undoneEventIds.length ?? 0, 'change', 'changes')}.`);
      setReport(outcomeLines(run, value));
      refreshAfterChange(client, boardKey);
      keepFocus();
      return;
    }
    if (result.error.code === 'undo_conflict') {
      const named = new Map(run.events.map((e) => [`events.${e.id}`, e]));
      const lines = (result.error.fields ?? []).map((f) => {
        const known = named.get(f.path);
        return known === undefined ? f.message : `${changeText(known)}: ${f.message}`;
      });
      setConflict({ signature: signatureOf(run), message: result.error.message, lines });
      refreshAfterChange(client, boardKey);
      keepFocus();
      return;
    }
    setProblem(problemText(result.error));
  };

  return (
    <li className="run-card" aria-labelledby={`${id}-t`}>
      <h3 id={`${id}-t`} ref={titleRef} tabIndex={-1}>
        {run.task ?? 'Anson at work'}
      </h3>
      <p className="run-meta">
        <time dateTime={run.startedAt}>{formatWhen(run.startedAt)}</time>
        {run.trigger !== null
          ? ` · started by ${triggerWords[run.trigger.type] ?? plainName(run.trigger.type)}`
          : ''}
        {running ? ' · still working' : ''}
        {run.undone ? ' · all undone' : ''}
      </p>
      <p>
        {countText(run.eventCount, 'change', 'changes')}
        {run.undoneCount > 0 ? `, ${run.undoneCount} undone` : ''}
      </p>
      {canAct && run.undoable && !blocked ? (
        <div className="run-actions">
          <button
            type="button"
            disabled={busy || running}
            aria-describedby={running ? `${id}-running` : undefined}
            onClick={() => void undoWholeRun()}
          >
            Undo run
          </button>
          {running ? (
            <p id={`${id}-running`} className="form-hint">
              Anson is still working on this run. Undo run is available when it finishes; you can
              undo single changes now.
            </p>
          ) : null}
        </div>
      ) : null}
      {blocked && conflict !== undefined ? (
        <section className="run-conflict" aria-label="This run cannot be undone">
          <p role="alert">{conflict.message}</p>
          {conflict.lines.length > 0 ? (
            <ul>
              {conflict.lines.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          ) : null}
          <button type="button" onClick={() => setConflict(undefined)}>
            Check again
          </button>
        </section>
      ) : null}
      {summary !== '' ? <p role="status">{summary}</p> : null}
      {report.length > 0 ? (
        <ul className="run-report" aria-label="Left as they are">
          {report.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      ) : null}
      {problem !== undefined ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
      <ul className="run-events" aria-label={`Changes in ${run.task ?? 'this run'}`}>
        {run.events.map((e) => (
          <EventLine
            key={e.id}
            event={e}
            boardKey={boardKey}
            canAct={canAct}
            onUndone={keepFocus}
          />
        ))}
      </ul>
      {run.eventsTruncated ? (
        <p className="form-hint">
          Showing the newest {run.events.length} of {run.eventCount} changes.
        </p>
      ) : null}
    </li>
  );
}

function EventLine({
  event,
  boardKey,
  canAct,
  onUndone,
}: {
  event: RunEvent;
  boardKey: string;
  canAct: boolean;
  onUndone: () => void;
}): ReactNode {
  const client = useQueryClient();
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string[]>([]);
  const text = changeText(event);

  const undo = async (): Promise<void> => {
    setBusy(true);
    setProblem([]);
    const result = await undoEvent(boardKey, event.id);
    if (!mounted.current) return;
    setBusy(false);
    if (result.ok) {
      refreshAfterChange(client, boardKey);
      onUndone();
      return;
    }
    const fields = (result.error.fields ?? []).map((f) => f.message).filter((m) => m !== '');
    setProblem(
      result.error.code === 'undo_conflict'
        ? [result.error.message, ...fields]
        : [problemText(result.error)],
    );
  };

  return (
    <li className="run-event">
      <p>
        {text} <time dateTime={event.occurredAt}>{formatWhen(event.occurredAt)}</time>
        {event.undone ? ' (undone)' : ''}
        {event.approvedBy !== null ? ' (approved by a person)' : ''}
      </p>
      {event.reason !== null && event.reason !== '' ? <p>Why: {event.reason}</p> : null}
      {canAct && event.undoable && !event.undone ? (
        <button
          type="button"
          disabled={busy}
          aria-label={`Undo: ${text}`}
          onClick={() => void undo()}
        >
          Undo
        </button>
      ) : null}
      {problem.length > 0 ? (
        <div role="alert" className="form-error">
          <p>{problem[0]}</p>
          {problem.length > 1 ? (
            <ul>
              {problem.slice(1).map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export interface WhatAnsonDidProps {
  boardKey: string;
  /** False for a Viewer: no Undo buttons. */
  canAct: boolean;
}

/** "What Anson did" (design 16.3, REQ-AUTO-05): Anson's runs with each change, its reason and Undo. */
export function WhatAnsonDid({ boardKey, canAct }: WhatAnsonDidProps): ReactNode {
  const id = useId();
  const query = useActivity(boardKey);
  const runs = (query.data?.pages ?? []).flatMap((p) => p.items);
  return (
    <section aria-labelledby={`${id}-h`} className="panel-section">
      <h2 id={`${id}-h`}>What Anson did</h2>
      {query.isPending ? <p role="status">Loading what Anson did</p> : null}
      {query.isError ? (
        <p role="alert">
          What Anson did could not be loaded.{' '}
          <button type="button" onClick={() => void query.refetch()}>
            Retry
          </button>
        </p>
      ) : null}
      {query.data !== undefined && runs.length === 0 ? (
        <p>Anson has not changed anything yet.</p>
      ) : null}
      {runs.length > 0 ? (
        <ul className="panel-cards" aria-label="Anson's runs">
          {runs.map((run) => (
            <RunCard key={run.runId} run={run} boardKey={boardKey} canAct={canAct} />
          ))}
        </ul>
      ) : null}
      {query.hasNextPage ? (
        <button
          type="button"
          aria-disabled={query.isFetchingNextPage}
          onClick={() => {
            if (!query.isFetchingNextPage) void query.fetchNextPage();
          }}
        >
          {query.isFetchingNextPage ? 'Loading older runs' : 'Show older runs'}
        </button>
      ) : null}
    </section>
  );
}
