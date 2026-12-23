import { useIsFetching, useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { getJson } from '../api/query.js';
import { useBoard } from '../app/boardContext.js';
import { CreateSprintDialog } from '../features/backlog/CreateSprintDialog.js';
import type { PlanningActions } from '../features/backlog/sprintDetail.js';
import { api } from '../api/client.js';
import { itemUrl } from '../features/item/itemApi.js';
import type { ItemResponse } from '../features/item/itemApi.js';
import { ArchiveChildrenDialog, RestoreChildrenDialog } from '../features/item/ArchiveChoice.js';
import { FilterBar } from '../features/backlog/FilterBar.js';
import { SprintSection } from '../features/backlog/SprintSection.js';
import type { SectionSprint } from '../features/backlog/SprintSection.js';
import {
  hasBacklogFilters,
  isKeySearch,
  readBacklogFilters,
} from '../features/backlog/backlogFilters.js';
import { useBacklogCommands } from '../features/backlog/useBacklogCommands.js';
import { queryKeys } from '../features/live/queryKeys.js';
import type { BoardItem, MovePosition } from '../features/board/boardItems.js';

interface SprintRow {
  id: string;
  number: number;
  name: string;
  state: string;
  startDate?: string;
}

interface SprintList {
  items: SprintRow[];
}

interface MemberRow {
  userId: string;
  displayName: string;
  isActive?: boolean;
}

interface MemberList {
  items: MemberRow[];
}

/** Open sprints in the order the page shows them: the active one, then planned by number. */
function openSprints(rows: readonly SprintRow[]): SectionSprint[] {
  const rank = (s: SprintRow): number => (s.state === 'active' ? 0 : 1);
  return rows
    .filter((s) => s.state === 'active' || s.state === 'planned')
    .sort((a, b) => rank(a) - rank(b) || a.number - b.number)
    .map((s) => ({
      id: s.id,
      name: s.name,
      state: s.state,
      number: s.number,
      ...(s.startDate === undefined ? {} : { startDate: s.startDate }),
    }));
}

/**
 * The Backlog page (REQ-UI-04, design 16.5): the open sprints, then the Backlog, each an ordered
 * list with totals, a Rank menu, Add to sprint, Archive and an Add item form. Filters live in the
 * URL (REQ-ITM-10).
 */
export function BacklogPage({ debounceMs }: { debounceMs?: number } = {}): ReactNode {
  const { board, role } = useBoard();
  const [params] = useSearchParams();
  const filters = useMemo(() => readBacklogFilters(params), [params]);
  const filtered = hasBacklogFilters(filters);
  const canEdit = role !== 'viewer';
  // A key search lists in item-number order, so a rank against its neighbours would be arbitrary.
  const rankOff = isKeySearch(filters.q);
  const commands = useBacklogCommands(board.key);
  const { clearFocus, focusId } = commands;
  const h1 = useRef<HTMLHeadingElement>(null);

  const sprintsQuery = useQuery({
    queryKey: [...queryKeys.sprints(board.key), 'open'],
    queryFn: getJson<SprintList>(
      `/api/boards/${encodeURIComponent(board.key)}/sprints?state=active,planned&limit=100`,
    ),
  });
  const membersQuery = useQuery({
    queryKey: queryKeys.members(board.key),
    queryFn: getJson<MemberList>(`/api/boards/${encodeURIComponent(board.key)}/members`),
  });
  const sprints = useMemo(() => openSprints(sprintsQuery.data?.items ?? []), [sprintsQuery.data]);
  const members = useMemo(
    () =>
      (membersQuery.data?.items ?? [])
        .filter((m) => m.isActive !== false)
        .map((m) => ({ id: m.userId, name: m.displayName })),
    [membersQuery.data],
  );

  // A row takes the focus request when it mounts or its token flips; if no row took it once the
  // lists have settled, the item is not on the page (filtered out, archived): drop the request.
  const fetching = useIsFetching({ queryKey: queryKeys.items(board.key) });
  useEffect(() => {
    if (focusId !== undefined && fetching === 0) {
      // No section took a heading request (a Sprint filter hides it): focus the page heading.
      const active = document.activeElement;
      if (focusId.startsWith('heading:') && (active === null || active === document.body)) {
        h1.current?.focus();
      }
      clearFocus();
    }
  }, [focusId, fetching, clearFocus]);

  const { rank, setSprint, archive, create, sprintCommand, announce, fail, focus } = commands;
  const [creating, setCreating] = useState(false);
  const actions = useMemo<PlanningActions>(
    () => ({ run: sprintCommand, say: announce, fail, focus }),
    [sprintCommand, announce, fail, focus],
  );
  const onRank = useCallback(
    (item: BoardItem, listKey: readonly unknown[], position: MovePosition) =>
      void rank(item, listKey, position),
    [rank],
  );
  const onSetSprint = useCallback(
    (item: BoardItem, sprintId: string | null) => {
      const name = sprints.find((s) => s.id === sprintId)?.name ?? 'the sprint';
      void setSprint(item, sprintId, name);
    },
    [setSprint, sprints],
  );
  // An item with active children asks first: archive them too, or keep everything as it is.
  const [choice, setChoice] = useState<
    { item: BoardItem; focusAfter: string; message: string; working: boolean } | undefined
  >(undefined);
  const [restoreChoice, setRestoreChoice] = useState<
    { item: BoardItem; focusAfter: string; working: boolean } | undefined
  >(undefined);
  const onArchive = useCallback(
    (item: BoardItem, archived: boolean, focusAfter: string) => {
      if (!archived) {
        // A parent with children offers to bring back the ones archived with it (as the drawer does).
        void api.get<ItemResponse>(itemUrl(board.key, item.key)).then((detail) => {
          if (detail.ok && detail.value.item.childCount > 0) {
            setRestoreChoice({ item, focusAfter, working: false });
          } else {
            void archive(item, false, focusAfter);
          }
        });
        return;
      }
      void archive(item, archived, focusAfter).then((message) => {
        if (message !== undefined) setChoice({ item, focusAfter, message, working: false });
      });
    },
    [archive, board.key],
  );
  const restore = (withChildren: boolean): void => {
    if (!restoreChoice) return;
    setRestoreChoice({ ...restoreChoice, working: true });
    void archive(restoreChoice.item, false, restoreChoice.focusAfter, withChildren).then(() =>
      setRestoreChoice(undefined),
    );
  };
  const archiveAll = (): void => {
    if (!choice) return;
    setChoice({ ...choice, working: true });
    void archive(choice.item, true, choice.focusAfter, true).then(() => setChoice(undefined));
  };
  const onAdd = useCallback(
    (sprintId: string | undefined, type: string, title: string) =>
      create(sprintId === undefined ? { type, title } : { type, title, sprintId }),
    [create],
  );

  let show: SectionSprint[] = sprints;
  let showBacklog = true;
  if (filters.sprint === 'none') show = [];
  else if (filters.sprint === 'active') {
    show = sprints.filter((s) => s.state === 'active');
    showBacklog = false;
  } else if (filters.sprint !== '') {
    show = sprints.filter((s) => s.id === filters.sprint);
    showBacklog = false;
  }
  const choices = sprints.map((s) => ({ id: s.id, name: s.name }));
  // The server's "next sprint": the planned sprint with the earliest start date, then number.
  const plannedByStart = sprints
    .filter((s) => s.state === 'planned')
    .sort(
      (a, b) =>
        (a.startDate ?? '').localeCompare(b.startDate ?? '') || (a.number ?? 0) - (b.number ?? 0),
    )
    .map((s) => ({ id: s.id, name: s.name }));

  let body: ReactNode;
  if (sprintsQuery.data === undefined) {
    body = sprintsQuery.isError ? (
      <>
        <p role="alert">The sprints could not be loaded. Try again.</p>
        <button type="button" onClick={() => void sprintsQuery.refetch()}>
          Retry
        </button>
      </>
    ) : (
      <p role="status">Loading backlog</p>
    );
  } else {
    body = (
      <>
        {sprintsQuery.isError ? (
          <p role="alert">The sprints could not be refreshed. Showing the last loaded ones.</p>
        ) : null}
        {show.length === 0 && !showBacklog ? (
          <p>No open sprint matches the Sprint filter.</p>
        ) : null}
        {[...show, ...(showBacklog ? [null] : [])].map((sprint) => (
          <SprintSection
            key={sprint?.id ?? 'backlog'}
            boardKey={board.key}
            sprint={sprint}
            sprints={choices}
            filters={filters}
            filtered={filtered}
            canEdit={canEdit}
            busy={commands.busy}
            focusId={commands.focusId}
            onFocused={commands.clearFocus}
            onRank={onRank}
            onSetSprint={onSetSprint}
            onArchive={onArchive}
            onAdd={onAdd}
            rankOff={rankOff}
            planning={{
              actions,
              planned: plannedByStart.filter((c) => c.id !== sprint?.id),
              otherActive: sprints.some((s) => s.state === 'active' && s.id !== sprint?.id),
            }}
          />
        ))}
      </>
    );
  }

  const notice = commands.notice;
  return (
    <section>
      <h1 ref={h1} tabIndex={-1}>
        Backlog
      </h1>
      <p>{board.name}</p>
      <p role="status" className={notice ? `notice-${notice.kind}` : undefined}>
        {notice && notice.kind !== 'error' ? notice.text : ''}
      </p>
      {notice ? (
        <p role={notice.kind === 'error' ? 'alert' : undefined} className="notice-actions">
          {notice.kind === 'error' ? notice.text : null}{' '}
          <button type="button" onClick={commands.dismissNotice}>
            Dismiss
          </button>
        </p>
      ) : null}
      <FilterBar
        members={members}
        sprints={choices}
        {...(debounceMs === undefined ? {} : { debounceMs })}
      />
      {canEdit ? (
        <p>
          <button type="button" onClick={() => setCreating(true)}>
            Create sprint
          </button>
        </p>
      ) : null}
      {creating ? (
        <CreateSprintDialog actions={actions} onClose={() => setCreating(false)} />
      ) : null}
      {choice ? (
        <ArchiveChildrenDialog
          itemKey={choice.item.key}
          message={choice.message}
          busy={choice.working}
          onArchiveAll={archiveAll}
          onCancel={() => setChoice(undefined)}
        />
      ) : null}
      {restoreChoice ? (
        <RestoreChildrenDialog
          itemKey={restoreChoice.item.key}
          busy={restoreChoice.working}
          onRestore={restore}
          onCancel={() => setRestoreChoice(undefined)}
        />
      ) : null}
      {rankOff && canEdit ? (
        <p className="notice-warning">Ranking is off while searching by key.</p>
      ) : null}
      {body}
    </section>
  );
}
