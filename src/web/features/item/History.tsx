import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { queryKeys } from '../live/queryKeys.js';
import { useMounted } from '../backlog/useMounted.js';
import { errorText, formatWhen, itemUrl } from './itemApi.js';
import type { HistoryChange, HistoryEvent, HistoryPage, ItemCommands } from './itemApi.js';
import { diffWords } from './textDiff.js';

/** The history page size the server uses. */
export const HISTORY_PAGE = 50;

/** Events that are never offered for undo, whatever their flag says. */
const NEVER_UNDO: ReadonlySet<string> = new Set([
  'sprint.startReverted',
  'sprint.completionReverted',
]);

/** Fields whose change is shown as a text diff. */
function isTextField(field: string): boolean {
  return field === 'description' || field === 'body';
}

/** True when `event` has an undo that was not itself undone, among the loaded events. */
function hasLiveUndo(event: HistoryEvent, all: readonly HistoryEvent[]): boolean {
  const undos = all.filter((u) => u.undoOf === event.id);
  if (undos.length === 0) return event.undone;
  return undos.some((u) => !all.some((r) => r.undoOf === u.id));
}

/**
 * Whether the history offers Undo for an event (REQ-CMD-07, P2-12, P3-34): only when the server
 * marks it `undoable` and no live undo exists; never for sprint start or completion reverts;
 * never for an event written on behalf of a parent's command (`extra.viaParentId`). An ordinary
 * command is undone through its primary event, so an event that is not the first of its command
 * among the loaded ones is not offered, except an undo event (`undoOf` set): one `undo.run`
 * writes an undo event for each change of the run under one command, and each live one can be
 * undone on its own.
 */
export function canUndo(event: HistoryEvent, all: readonly HistoryEvent[]): boolean {
  if (!event.undoable || NEVER_UNDO.has(event.type)) return false;
  if (hasLiveUndo(event, all)) return false;
  const extra = event.extra as { viaParentId?: unknown } | undefined;
  if (extra && extra.viaParentId !== undefined) return false;
  if (event.undoOf !== null) return true;
  return !all.some((e) => e.commandId === event.commandId && e.id < event.id);
}

const FIELD_NAMES: Readonly<Record<string, string>> = {
  title: 'title',
  description: 'description',
  criteria: 'acceptance criteria',
  points: 'story points',
  priority: 'priority',
  labels: 'labels',
  parentId: 'parent',
  blockedReason: 'blocked reason',
  assigneeId: 'assignee',
  columnId: 'column',
  sprintId: 'sprint',
  body: 'comment text',
  archived: 'archived',
  rank: 'position',
};

/** "blockedReason" to "blocked reason" when there is no better name. */
function humanize(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._]/g, ' ')
    .toLowerCase();
}

export function fieldName(field: string): string {
  return FIELD_NAMES[field] ?? humanize(field);
}

const EVENT_TEXT: Readonly<Record<string, string>> = {
  'item.created': 'Created the item',
  'item.moved': 'Moved the item',
  'item.ranked': 'Changed the order',
  'item.archived': 'Archived the item',
  'item.unarchived': 'Restored the item',
  'item.assigned': 'Changed the assignee',
  'item.criterionToggled': 'Ticked or unticked a criterion',
  'item.sprintSet': 'Changed the sprint',
  'item.linked': 'Added a link',
  'item.unlinked': 'Removed a link',
  'comment.added': 'Added a comment',
  'comment.edited': 'Edited a comment',
  'comment.archived': 'Removed a comment',
  'comment.unarchived': 'Restored a comment',
};

/** A plain sentence for an event type and the fields it changed: "Updated description". */
export function describeEvent(type: string, fields: readonly string[]): string {
  if (type === 'item.updated') {
    const names = fields.map(fieldName);
    return names.length > 0 ? `Updated ${names.join(', ')}` : 'Updated the item';
  }
  return EVENT_TEXT[type] ?? `Event: ${humanize(type)}`;
}

/** A plain sentence for an event: "Updated description", "Added a comment". */
export function eventText(event: HistoryEvent): string {
  return describeEvent(
    event.type,
    (event.changes ?? []).map((c) => c.field),
  );
}

function triggerText(trigger: { type: string; ref: string | null }): string {
  const named: Readonly<Record<string, string>> = {
    manual: 'a person',
    schedule: 'a schedule',
    event: 'a board event',
  };
  return named[trigger.type] ?? humanize(trigger.type);
}

export function showValue(value: unknown): string {
  if (value === null || value === undefined) return 'empty';
  if (typeof value === 'string') return value === '' ? 'empty' : value;
  if (Array.isArray(value)) {
    if (value.length === 0) return 'empty';
    return value
      .map((v) => {
        if (typeof v === 'object' && v !== null && 'text' in v) {
          const c = v as { text: unknown; done?: unknown };
          return `${c.done === true ? '[x]' : '[ ]'} ${typeof c.text === 'string' ? c.text : ''}`;
        }
        return typeof v === 'string' ? v : JSON.stringify(v);
      })
      .join('; ');
  }
  if (typeof value === 'object') return JSON.stringify(value);
  return typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : JSON.stringify(value);
}

function Change({ change }: { change: HistoryChange }): ReactNode {
  const before = typeof change.before === 'string' ? change.before : undefined;
  const after = typeof change.after === 'string' ? change.after : undefined;
  if (isTextField(change.field) && (before !== undefined || after !== undefined)) {
    const parts = diffWords(before ?? '', after ?? '');
    if (parts) {
      return (
        <li>
          <span className="history-field">{fieldName(change.field)}</span>:{' '}
          <span className="history-diff">
            {parts.map((p, i) =>
              p.op === 'add' ? (
                <ins key={i}>{p.text}</ins>
              ) : p.op === 'del' ? (
                <del key={i}>{p.text}</del>
              ) : (
                <span key={i}>{p.text}</span>
              ),
            )}
          </span>
        </li>
      );
    }
  }
  return (
    <li>
      <span className="history-field">{fieldName(change.field)}</span>:{' '}
      <del>{showValue(change.before)}</del> to <ins>{showValue(change.after)}</ins>
    </li>
  );
}

function who(event: HistoryEvent): string {
  if (event.actor.type === 'anson') return 'Anson';
  if (event.actor.type === 'system') return 'The system';
  return event.actor.displayName ?? 'Someone';
}

function EventRow({
  event,
  all,
  commands,
  readOnly,
}: {
  event: HistoryEvent;
  all: readonly HistoryEvent[];
  commands: ItemCommands;
  readOnly: boolean;
}): ReactNode {
  const mounted = useMounted();
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const offer = !readOnly && canUndo(event, all);
  const extra = event.extra as { viaParentId?: unknown } | undefined;

  const undo = async (): Promise<void> => {
    setProblem(undefined);
    const result = await commands.run('undo.event', () => ({ eventId: event.id }));
    if (mounted.current && !result.ok) setProblem(errorText(result.error));
  };

  return (
    <li className="history-event">
      <p>
        <strong>{who(event)}</strong> <span>{eventText(event).toLowerCase()}</span>{' '}
        <time dateTime={event.occurredAt}>{formatWhen(event.occurredAt)}</time>
        {event.undoOf !== null ? ' (an undo)' : ''}
        {event.undone && !offer && event.undoable ? ' (undone)' : ''}
      </p>
      {event.reason ? <p>Reason: {event.reason}</p> : null}
      {event.trigger ? <p>Started by {triggerText(event.trigger)}.</p> : null}
      {event.changes && event.changes.length > 0 ? (
        <ul>
          {event.changes.map((c) => (
            <Change key={c.field} change={c} />
          ))}
        </ul>
      ) : null}
      {offer ? (
        <button
          type="button"
          aria-label={`Undo: ${eventText(event).toLowerCase()} by ${who(event)}`}
          onClick={() => void undo()}
        >
          Undo
        </button>
      ) : null}
      {!readOnly && event.undoable && extra?.viaParentId !== undefined ? (
        <p className="form-hint">To undo this, use the history of the parent item.</p>
      ) : null}
      {problem ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
    </li>
  );
}

export interface HistoryProps {
  boardKey: string;
  itemKey: string;
  commands: ItemCommands;
  readOnly: boolean;
}

/** The item history, newest first, 50 per page, with Undo where it is allowed. */
export function History({ boardKey, itemKey, commands, readOnly }: HistoryProps): ReactNode {
  const id = useId();
  const query = useInfiniteQuery({
    queryKey: [...queryKeys.history(boardKey), itemKey],
    initialPageParam: '',
    queryFn: async ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: String(HISTORY_PAGE) });
      if (pageParam !== '') params.set('cursor', pageParam);
      const result = await api.get<HistoryPage>(
        `${itemUrl(boardKey, itemKey)}/history?${params.toString()}`,
        signal,
      );
      if (!result.ok) throw new Error(result.error.message);
      return result.value;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const events = (query.data?.pages ?? []).flatMap((p) => p.items);

  return (
    <section aria-labelledby={`${id}-h`} className="item-section">
      <h3 id={`${id}-h`}>History</h3>
      {query.isError ? (
        <p role="alert">
          The history could not be loaded.{' '}
          <button type="button" onClick={() => void query.refetch()}>
            Retry
          </button>
        </p>
      ) : null}
      {query.isPending ? <p role="status">Loading history</p> : null}
      {query.data && events.length === 0 ? <p>No history yet.</p> : null}
      <ol className="history-list">
        {events.map((e) => (
          <EventRow key={e.id} event={e} all={events} commands={commands} readOnly={readOnly} />
        ))}
      </ol>
      {query.hasNextPage ? (
        <button
          type="button"
          aria-disabled={query.isFetchingNextPage}
          onClick={() => {
            if (!query.isFetchingNextPage) void query.fetchNextPage();
          }}
        >
          {query.isFetchingNextPage ? 'Loading more history' : 'Load more history'}
        </button>
      ) : null}
    </section>
  );
}
