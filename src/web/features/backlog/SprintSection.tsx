import { keepPreviousData, useInfiniteQuery } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { ApiQueryError } from '../../api/query.js';
import { api } from '../../api/client.js';
import type { ItemList, MovePosition } from '../board/boardItems.js';
import type { BoardItem } from '../board/boardItems.js';
import { AddItemForm } from './AddItemForm.js';
import { PlanningPanel } from './PlanningPanel.js';
import type { PlannedChoice } from './CompleteSprintDialog.js';
import { dayText, plural, useSprintDetail } from './sprintDetail.js';
import type { PlanningActions } from './sprintDetail.js';
import { BacklogRow } from './BacklogRow.js';
import type { SprintChoice } from './BacklogRow.js';
import { sectionKey, sectionPath } from './backlogFilters.js';
import type { BacklogFilters } from './backlogFilters.js';
import { flatItems, rankPosition, totalsOf } from './backlogItems.js';
import type { RankAction } from './backlogItems.js';

export interface SectionSprint {
  id: string;
  name: string;
  state: string;
  /** YYYY-MM-DD; the server picks the next sprint by this, then by number. */
  startDate?: string;
  number?: number;
}

export interface SprintSectionProps {
  boardKey: string;
  /** Null for the Backlog section. */
  sprint: SectionSprint | null;
  sprints: readonly SprintChoice[];
  filters: BacklogFilters;
  filtered: boolean;
  canEdit: boolean;
  busy: ReadonlySet<string>;
  focusId: string | undefined;
  onFocused: () => void;
  onRank: (item: BoardItem, listKey: readonly unknown[], position: MovePosition) => void;
  onSetSprint: (item: BoardItem, sprintId: string | null) => void;
  onArchive: (item: BoardItem, archived: boolean, focusAfter: string) => void;
  /** Resolves to the failure text, or undefined when the item was added. */
  onAdd: (sprintId: string | undefined, type: string, title: string) => Promise<string | undefined>;
  /** Ranking is off (a key search lists in number order). */
  rankOff: boolean;
  /** Planning panel wiring (sprint sections only). */
  planning: {
    actions: PlanningActions;
    /** Planned sprints other than this one. */
    planned: readonly PlannedChoice[];
    otherActive: boolean;
  };
}

const STATE_TEXT: Record<string, string> = { active: 'Active', planned: 'Planned' };

/**
 * One section of the Backlog page: a planned or active sprint, or the Backlog. The items are an
 * ordered list in rank order, with totals, and "Add item" after the last row. The list is read
 * with the page's filters; a new filter set is a new query, so a cursor never outlives its filters.
 */
export function SprintSection({
  boardKey,
  sprint,
  sprints,
  filters,
  filtered,
  canEdit,
  busy,
  focusId,
  onFocused,
  onRank,
  onSetSprint,
  onArchive,
  onAdd,
  rankOff,
  planning,
}: SprintSectionProps): ReactNode {
  const headingId = useId();
  const scope = sprint?.id ?? 'none';
  const name = sprint ? sprint.name : 'Backlog';
  const listKey = useMemo(() => sectionKey(boardKey, filters, scope), [boardKey, filters, scope]);
  const query = useInfiniteQuery({
    queryKey: listKey,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }) => {
      const result = await api.get<ItemList>(
        sectionPath(boardKey, filters, scope, pageParam ?? undefined),
        signal,
      );
      if (!result.ok) throw new ApiQueryError(result.error.code, result.error.message);
      return result.value;
    },
    getNextPageParam: (last) => last.nextCursor,
    // Keep showing the old list while a new filter set loads: no flash, no error between keystrokes.
    placeholderData: keepPreviousData,
  });
  const detailQuery = useSprintDetail(boardKey, sprint?.id);
  const detail = detailQuery.data?.sprint;
  const heading = useRef<HTMLHeadingElement>(null);
  const headingFocus = focusId === `heading:${scope}`;
  useEffect(() => {
    if (!headingFocus) return;
    heading.current?.focus();
    onFocused();
  }, [headingFocus, onFocused]);
  // Rows of the previous filter set (placeholder) must not be ranked: their order may differ.
  const stale = query.isPlaceholderData;
  const rankDisabled = rankOff || stale;
  const items = flatItems(query.data);
  const totals = totalsOf(items);
  const more = query.hasNextPage;
  const title = sprint ? `${name} (${STATE_TEXT[sprint.state] ?? sprint.state})` : name;

  let body: ReactNode;
  if (query.data === undefined) {
    body = query.isError ? (
      <>
        <p role="alert">{name} could not be loaded.</p>
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </>
    ) : (
      <p role="status">Loading {name}</p>
    );
  } else {
    body = (
      <>
        {query.isError ? (
          <p role="alert">{name} could not be refreshed. Showing the last loaded items.</p>
        ) : null}
        {items.length === 0 ? (
          <p className="section-empty">
            {filtered
              ? `No items in ${name} match the filters.`
              : sprint
                ? `${name} has no items yet. Add one below or use Add to sprint on a Backlog item.`
                : 'The Backlog is empty. Add the first item below.'}
          </p>
        ) : (
          <ol className="backlog-list" aria-label={`${name} items`}>
            {items.map((item, index) => (
              <BacklogRow
                key={item.id}
                boardKey={boardKey}
                item={item}
                sprintId={sprint?.id ?? null}
                sprints={sprints}
                canEdit={canEdit}
                busy={busy.has(item.id)}
                available={{
                  up: rankPosition(items, index, 'up', more) !== undefined,
                  down: rankPosition(items, index, 'down', more) !== undefined,
                  top: rankPosition(items, index, 'top', more) !== undefined,
                  bottom: rankPosition(items, index, 'bottom', more) !== undefined,
                }}
                takeFocus={focusId === item.id}
                takeLinkFocus={focusId === `link:${item.id}`}
                onFocused={onFocused}
                onRank={(row: BoardItem, action: RankAction) => {
                  const position = rankPosition(items, index, action, more);
                  if (position) onRank(row, listKey, position);
                }}
                onSetSprint={onSetSprint}
                rankOff={rankDisabled}
                onArchive={(row, archived) => {
                  const near = [...items.slice(index + 1), ...items.slice(0, index).reverse()].find(
                    (i) => i.archived !== true,
                  );
                  // A disabled Rank button cannot take focus: use the row link instead.
                  const target = near
                    ? rankDisabled
                      ? `link:${near.id}`
                      : near.id
                    : `heading:${scope}`;
                  onArchive(row, archived, target);
                }}
              />
            ))}
          </ol>
        )}
        {more ? (
          <p>
            <span>More items are not loaded. Load them to move an item to the bottom. </span>
            <button
              type="button"
              disabled={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            >
              Load more items
            </button>
          </p>
        ) : null}
        {canEdit ? (
          <AddItemForm sectionName={name} onAdd={(type, title) => onAdd(sprint?.id, type, title)} />
        ) : null}
      </>
    );
  }

  return (
    <section aria-labelledby={headingId} className="backlog-section" aria-busy={stale}>
      <h2 id={headingId} ref={heading} tabIndex={-1}>
        {title}
      </h2>
      {query.data === undefined ? null : (
        <p className="section-totals">
          {more ? 'At least ' : ''}
          {plural(totals.count, 'item')}, {totals.points} points
          {totals.unestimated > 0 ? `, ${totals.unestimated} without points` : ''}
          {filtered ? ' (filtered)' : ''}
          {detail ? (
            <span className="section-capacity">
              {' '}
              Team capacity: {dayText(detail.capacity.team.capacityDays)}
            </span>
          ) : null}
        </p>
      )}
      {sprint === null ? null : detail ? (
        <PlanningPanel
          detail={detail}
          canEdit={canEdit}
          planned={planning.planned}
          otherActive={planning.otherActive}
          actions={planning.actions}
        />
      ) : detailQuery.isError ? (
        <p>
          The planning details could not be loaded.{' '}
          <button type="button" onClick={() => void detailQuery.refetch()}>
            Retry planning details
          </button>
        </p>
      ) : null}
      {body}
    </section>
  );
}
