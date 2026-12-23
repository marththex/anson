import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  closestCorners,
} from '@dnd-kit/core';
import type { Announcements, DragEndEvent } from '@dnd-kit/core';
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable';
import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api } from '../api/client.js';
import { ApiQueryError, getJson } from '../api/query.js';
import { useAuth } from '../app/auth.js';
import { useBoard } from '../app/boardContext.js';
import {
  hasFilters,
  matchesFilters,
  readFilters,
  withFilter,
} from '../features/board/boardFilters.js';
import {
  ITEMS_LIMIT,
  boardItemsKey,
  boardItemsPath,
  columnInfo,
  dropTargetFor,
} from '../features/board/boardItems.js';
import type { BoardItem, ItemList } from '../features/board/boardItems.js';
import { Column } from '../features/board/Column.js';
import { queryKeys } from '../features/live/queryKeys.js';
import { useMoveItem } from '../features/board/useMoveItem.js';
import { applyMove } from '../features/board/boardItems.js';
import { ITEM_TYPES, PRIORITIES } from '../../shared/index.js';

interface SprintView {
  id: string;
  name: string;
  goal: string | null;
  state: string;
}

function readSprint(value: Record<string, unknown> | null): SprintView | undefined {
  if (value === null || typeof value.id !== 'string') return undefined;
  return {
    id: value.id,
    name: typeof value.name === 'string' ? value.name : 'Sprint',
    goal: typeof value.goal === 'string' && value.goal !== '' ? value.goal : null,
    state: typeof value.state === 'string' ? value.state : '',
  };
}

/** Pages read for the WIP counts; past this the header says "n or more". */
const WIP_PAGES = 3;

interface WipCounts {
  counts: Record<string, number>;
  /** More cards exist than were read, so each count is a lower bound. */
  more: boolean;
}

/**
 * Cards per column for the columns with a WIP limit, counted the way the server does: every
 * unarchived item of the board in the column, whatever its sprint (REQ-BRD-05#6). Reads at most
 * WIP_PAGES pages; beyond that the counts are lower bounds (`more`).
 */
async function loadWipCounts(
  boardKey: string,
  columnIds: readonly string[],
  signal: AbortSignal,
): Promise<WipCounts> {
  const counts: Record<string, number> = {};
  let cursor: string | null = null;
  for (let page = 0; page < WIP_PAGES; page += 1) {
    const params = new URLSearchParams({ column: columnIds.join(','), limit: String(ITEMS_LIMIT) });
    if (cursor !== null) params.set('cursor', cursor);
    const result: Awaited<ReturnType<typeof api.get<ItemList>>> = await api.get<ItemList>(
      `/api/boards/${encodeURIComponent(boardKey)}/items?${params.toString()}`,
      signal,
    );
    if (!result.ok) throw new ApiQueryError(result.error.code, result.error.message);
    for (const item of result.value.items) counts[item.columnId] = (counts[item.columnId] ?? 0) + 1;
    cursor = result.value.nextCursor;
    if (cursor === null) break;
  }
  return { counts, more: cursor !== null };
}

const STATE_TEXT: Record<string, string> = { active: 'Active', planned: 'Planned' };

function Filters(): ReactNode {
  const [params, setParams] = useSearchParams();
  const filters = readFilters(params);
  const set = (name: Parameters<typeof withFilter>[1], value: string): void =>
    setParams((current) => withFilter(current, name, value), { replace: true });
  return (
    <form
      className="board-filters"
      aria-label="Filter cards"
      onSubmit={(event) => event.preventDefault()}
    >
      <label>
        Search
        <input type="search" value={filters.q} onChange={(e) => set('q', e.target.value)} />
      </label>
      <label>
        Type
        <select value={filters.type} onChange={(e) => set('type', e.target.value)}>
          <option value="">Any</option>
          {ITEM_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>
      <label>
        Priority
        <select value={filters.priority} onChange={(e) => set('priority', e.target.value)}>
          <option value="">Any</option>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </label>
      <label>
        Assignee
        <select value={filters.assignee} onChange={(e) => set('assignee', e.target.value)}>
          <option value="">Anyone</option>
          <option value="me">Me</option>
          <option value="none">Unassigned</option>
        </select>
      </label>
      <label>
        Label
        <input type="text" value={filters.label} onChange={(e) => set('label', e.target.value)} />
      </label>
      <label>
        <input
          type="checkbox"
          checked={filters.blocked}
          onChange={(e) => set('blocked', e.target.checked ? 'true' : '')}
        />{' '}
        Blocked only
      </label>
      {hasFilters(filters) ? (
        <button type="button" onClick={() => setParams(new URLSearchParams(), { replace: true })}>
          Clear filters
        </button>
      ) : null}
    </form>
  );
}

/** The board page (REQ-UI-03): the current sprint's cards in columns, with Move to and drag. */
export function BoardPage(): ReactNode {
  const { board, columns: rawColumns, role, sprint: rawSprint } = useBoard();
  const { state } = useAuth();
  const myUserId = state.status === 'signed-in' ? state.user.id : undefined;
  const [params] = useSearchParams();
  const sprint = readSprint(rawSprint);
  const columns = useMemo(() => rawColumns.map(columnInfo), [rawColumns]);
  const canMove = role !== 'viewer';
  const sprintId = sprint?.id ?? '';
  const listKey = useMemo(() => boardItemsKey(board.key, sprintId), [board.key, sprintId]);

  const query = useQuery({
    queryKey: listKey,
    queryFn: getJson<ItemList>(boardItemsPath(board.key, sprintId)),
    enabled: sprint !== undefined,
  });
  const limited = useMemo(
    () => columns.filter((c) => c.wipLimit !== null).map((c) => c.id),
    [columns],
  );
  const wipQuery = useQuery({
    queryKey: [...queryKeys.wip(board.key), limited.join(',')],
    queryFn: ({ signal }) => loadWipCounts(board.key, limited, signal),
    enabled: limited.length > 0,
  });

  // After a move (or its rollback) the card sits in another column: its menu is a new element,
  // so focus goes to it, else the keyboard user would restart from the top of the page.
  const focusItem = useRef<string | undefined>(undefined);
  const onPatched = useCallback((itemId: string) => {
    focusItem.current = itemId;
  }, []);
  const { move, pending, notice, dismissNotice } = useMoveItem(
    board.key,
    listKey,
    columns,
    onPatched,
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  // A refetch that lands while a move is running still shows the old column: keep showing the move.
  const fetched = query.data?.items;
  const items = useMemo(() => {
    if (fetched === undefined || pending.size === 0) return fetched;
    let list = fetched;
    for (const [id, p] of pending) {
      const target = columns.find((c) => c.id === p.columnId);
      if (target) list = applyMove(list, id, target, p.position);
    }
    return list;
  }, [fetched, pending, columns]);

  useEffect(() => {
    const id = focusItem.current;
    if (id === undefined) return;
    const select = Array.from(
      document.querySelectorAll<HTMLSelectElement>('select[data-item-id]'),
    ).find((el) => el.dataset.itemId === id);
    if (!select) {
      // The card is not on this page (filtered out, archived, or gone): nothing to focus later.
      const shown = items?.some(
        (i) => i.id === id && matchesFilters(i, readFilters(params), myUserId),
      );
      if (items !== undefined && !shown) focusItem.current = undefined;
      return;
    }
    focusItem.current = undefined;
    if (document.activeElement === null || document.activeElement === document.body) select.focus();
  }, [items, params, myUserId]);
  const filters = readFilters(params);
  const filtered = hasFilters(filters);

  const onMove = useCallback(
    (item: BoardItem, columnId: string) => void move({ item, columnId }),
    [move],
  );

  const announcements = useMemo<Announcements>(() => {
    const nameOf = (id: unknown): string => {
      const text = String(id);
      const item = items?.find((i) => i.id === text);
      if (item) return item.key;
      return columns.find((c) => `column:${c.id}` === text)?.name ?? 'a column';
    };
    return {
      onDragStart: ({ active }) => `Picked up ${nameOf(active.id)}.`,
      onDragOver: ({ active, over }) =>
        over ? `${nameOf(active.id)} is over ${nameOf(over.id)}.` : undefined,
      onDragEnd: ({ active, over }) =>
        over
          ? `${nameOf(active.id)} was dropped on ${nameOf(over.id)}.`
          : `${nameOf(active.id)} was dropped.`,
      onDragCancel: ({ active }) => `Move of ${nameOf(active.id)} cancelled.`,
    };
  }, [items, columns]);

  const onDragEnd = useCallback(
    ({ active, over }: DragEndEvent) => {
      if (!items || !over) return;
      const item = items.find((i) => i.id === String(active.id));
      const target = dropTargetFor(items, String(active.id), String(over.id));
      if (!item || !target) return;
      void move(
        target.position
          ? { item, columnId: target.columnId, position: target.position }
          : { item, columnId: target.columnId },
      );
    },
    [items, move],
  );

  let body: ReactNode;
  if (sprint === undefined) {
    body = (
      <p>
        There is no sprint to show yet. Create one on the <Link to="../backlog">Backlog page</Link>{' '}
        and start it to fill this board.
      </p>
    );
  } else if (items === undefined) {
    body = query.isError ? (
      <>
        <p role="alert">The cards could not be loaded. Try again.</p>
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </>
    ) : (
      <p role="status">Loading cards</p>
    );
  } else if (items.length === 0) {
    body = (
      <p>
        This sprint has no cards. Add items to it on the <Link to="../backlog">Backlog page</Link>.
      </p>
    );
  } else {
    const visible = items.filter((i) => matchesFilters(i, filters, myUserId));
    body = (
      <>
        {query.isError ? (
          <p role="alert">The board could not be refreshed. Showing the last loaded cards.</p>
        ) : null}
        {query.data && query.data.nextCursor !== null ? (
          <p>Showing the first {ITEMS_LIMIT} cards of this sprint.</p>
        ) : null}
        <DndContext
          sensors={sensors}
          collisionDetection={closestCorners}
          accessibility={{ announcements }}
          onDragEnd={onDragEnd}
        >
          <div className="board-columns">
            {columns.map((column) => (
              <Column
                key={column.id}
                boardKey={board.key}
                column={column}
                columns={columns}
                items={visible.filter((i) => i.columnId === column.id)}
                total={items.filter((i) => i.columnId === column.id).length}
                wipCount={
                  column.wipLimit === null
                    ? 0
                    : (wipQuery.data?.counts[column.id] ?? (wipQuery.data ? 0 : undefined))
                }
                wipMore={wipQuery.data?.more === true}
                wipUnreadable={wipQuery.data === undefined && wipQuery.isError}
                wipStale={wipQuery.data !== undefined && wipQuery.isError}
                filtered={filtered}
                canMove={canMove}
                pending={pending}
                onMove={onMove}
              />
            ))}
          </div>
        </DndContext>
      </>
    );
  }

  return (
    <section>
      <h1>Board</h1>
      <p>{board.name}</p>
      {sprint ? (
        <p className="sprint-summary">
          <strong>{sprint.name}</strong> ({STATE_TEXT[sprint.state] ?? sprint.state}).{' '}
          {sprint.goal ? `Goal: ${sprint.goal}` : 'No sprint goal.'}
        </p>
      ) : null}
      <p role="status" className={notice ? `notice-${notice.kind}` : undefined}>
        {notice && notice.kind !== 'error' ? notice.text : ''}
      </p>
      {notice ? (
        <p role={notice.kind === 'error' ? 'alert' : undefined} className="notice-actions">
          {notice.kind === 'error' ? notice.text : null}{' '}
          <button type="button" onClick={dismissNotice}>
            Dismiss
          </button>
        </p>
      ) : null}
      {sprint ? <Filters /> : null}
      {body}
    </section>
  );
}
