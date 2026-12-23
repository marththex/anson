import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { err, ok } from '../../../shared/index.js';
import type { CommandError, Result } from '../../../shared/index.js';
import type { BoardItem, MovePosition } from '../board/boardItems.js';
import { queryKeys } from '../live/queryKeys.js';
import { applyRank, flatItems, patchItem } from './backlogItems.js';
import type { ItemPages } from './backlogItems.js';
import { isChildrenConflict } from '../item/ArchiveChoice.js';
import { itemUrl } from '../item/itemApi.js';
import type { ItemResponse } from '../item/itemApi.js';

export interface BacklogNotice {
  kind: 'info' | 'error';
  text: string;
}

export interface NewItem {
  type: string;
  title: string;
  /** Empty or missing: the backlog. */
  sprintId?: string;
}

export interface BacklogCommands {
  rank: (item: BoardItem, listKey: readonly unknown[], position: MovePosition) => Promise<void>;
  setSprint: (item: BoardItem, sprintId: string | null, sprintName: string) => Promise<void>;
  /**
   * `focusAfter` names the row or section heading that takes focus once the item has left.
   * Resolves to the server's message when the item has active children and `archiveChildren`
   * was not set: the caller then asks the person whether to archive them too.
   */
  archive: (
    item: BoardItem,
    archived: boolean,
    focusAfter: string,
    archiveChildren?: boolean,
  ) => Promise<string | undefined>;
  /**
   * Restores an archived item. The item is read first (inside the item's guard, so a double click
   * starts one read) and the restore sends the version of that read. An item with children is not
   * restored while `withChildren` is undefined: it resolves to the item (with the version just
   * read) and the caller asks whether to bring the children back too (call again with the answer).
   */
  restore: (
    item: BoardItem,
    focusAfter: string,
    withChildren?: boolean,
  ) => Promise<BoardItem | undefined>;
  /** Resolves to the failure text, or undefined when the item was added. */
  create: (input: NewItem) => Promise<string | undefined>;
  /** Runs a sprint command (planning panel and dialogs). Refreshes the lists either way. */
  sprintCommand: (
    name: string,
    input: unknown,
  ) => Promise<Result<Record<string, unknown> | undefined, CommandError>>;
  /** Shows an info message in the notice region. */
  announce: (text: string) => void;
  /** Shows an error in the notice region. */
  fail: (text: string) => void;
  /** Item ids with a command running. */
  busy: ReadonlySet<string>;
  notice: BacklogNotice | undefined;
  dismissNotice: () => void;
  /** The item whose row should take focus once it is on the page. */
  focusId: string | undefined;
  clearFocus: () => void;
  /** Asks for focus on a row or a `heading:<scope>` once the lists have settled. */
  focus: (id: string) => void;
}

interface Applied<V> {
  status: string;
  value?: V;
}

/**
 * The Backlog page's writes: `item.rank`, `item.setSprint`, `item.archive`, `item.unarchive` and
 * `item.create`. A rank change shows at once and is put back on failure, unless a newer refetch
 * has already replaced the card. One command per item at a time.
 */
export function useBacklogCommands(boardKey: string): BacklogCommands {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<BacklogNotice | undefined>(undefined);
  const [focusId, setFocusId] = useState<string | undefined>(undefined);
  const inFlight = useRef(new Set<string>());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const say = useCallback((next: BacklogNotice): void => {
    if (mounted.current) setNotice(next);
  }, []);

  const post = useCallback(
    <V>(name: string, input: unknown) =>
      api.post<Applied<V>>(`/api/boards/${encodeURIComponent(boardKey)}/commands/${name}`, {
        input,
      }),
    [boardKey],
  );

  const refresh = useCallback(
    (client: QueryClient): Promise<void> =>
      Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.items(boardKey) }),
        client.invalidateQueries({ queryKey: queryKeys.sprints(boardKey) }),
      ]).then(() => undefined),
    [boardKey],
  );

  /** Runs `body` for one item with the busy flag on, one at a time per item. */
  const exclusive = useCallback(
    async (itemId: string, body: () => Promise<void>): Promise<void> => {
      if (inFlight.current.has(itemId)) return;
      inFlight.current.add(itemId);
      if (mounted.current) setBusy(new Set(inFlight.current));
      try {
        await body();
      } finally {
        inFlight.current.delete(itemId);
        if (mounted.current) setBusy(new Set(inFlight.current));
      }
    },
    [],
  );

  const failure = useCallback(
    (item: BoardItem, did: string, error: { code: string; message: string }): BacklogNotice =>
      error.code === 'version_conflict'
        ? {
            kind: 'error',
            text: `${item.key} was changed by someone else, so it was not ${did}. The list has been refreshed; try again if you still want to.`,
          }
        : { kind: 'error', text: `${item.key} could not be ${did}. ${error.message}` },
    [],
  );

  const rank = useCallback(
    (item: BoardItem, listKey: readonly unknown[], position: MovePosition): Promise<void> =>
      exclusive(item.id, async () => {
        const read = (): ItemPages | undefined => queryClient.getQueryData<ItemPages>(listKey);
        // A list that has not loaded has no neighbours to rank against.
        if (read() === undefined) return;
        await queryClient.cancelQueries({ queryKey: listKey });
        const before = read();
        if (before)
          queryClient.setQueryData<ItemPages>(listKey, applyRank(before, item.id, position));
        setFocusId(item.id);
        const result = await post<{ version: number; rank: string }>('item.rank', {
          itemId: item.id,
          expectedVersion: item.version,
          position,
        });
        const cached = flatItems(read()).find((i) => i.id === item.id);
        // Newer data (a refetch) has a newer version: leave it alone.
        const atStart = cached?.version === item.version;
        if (result.ok) {
          const value = result.value.value;
          const now = read();
          if (value && atStart && now) {
            queryClient.setQueryData<ItemPages>(
              listKey,
              patchItem(now, item.id, { version: value.version, rank: value.rank }),
            );
          }
          void refresh(queryClient);
          say({ kind: 'info', text: `${item.key} moved.` });
          return;
        }
        if (before && atStart) queryClient.setQueryData<ItemPages>(listKey, before);
        void refresh(queryClient);
        say(failure(item, 'moved', result.error));
      }),
    [exclusive, queryClient, post, refresh, say, failure],
  );

  const setSprint = useCallback(
    (item: BoardItem, sprintId: string | null, sprintName: string): Promise<void> =>
      exclusive(item.id, async () => {
        const result = await post('item.setSprint', {
          itemId: item.id,
          expectedVersion: item.version,
          sprintId,
        });
        if (!result.ok) {
          void refresh(queryClient);
          say(failure(item, 'moved to that sprint', result.error));
          return;
        }
        await refresh(queryClient);
        say({
          kind: 'info',
          text:
            sprintId === null
              ? `${item.key} is in the Backlog.`
              : `${item.key} is in ${sprintName}.`,
        });
        setFocusId(item.id);
      }),
    [exclusive, queryClient, post, refresh, say, failure],
  );

  /** `item.archive` or `item.unarchive` and its notices. Runs inside the item's guard. */
  const applyArchive = useCallback(
    async (
      item: BoardItem,
      archived: boolean,
      focusAfter: string,
      archiveChildren: boolean,
    ): Promise<string | undefined> => {
      const result = await post<{ archivedChildIds?: unknown[]; unarchivedChildIds?: unknown[] }>(
        archived ? 'item.archive' : 'item.unarchive',
        {
          itemId: item.id,
          expectedVersion: item.version,
          ...(archiveChildren ? { archiveChildren: true } : {}),
        },
      );
      if (!result.ok) {
        if (archived && !archiveChildren && isChildrenConflict(result.error)) {
          return result.error.message;
        }
        void refresh(queryClient);
        say(failure(item, archived ? 'archived' : 'restored', result.error));
        return undefined;
      }
      await refresh(queryClient);
      const value = result.value.value;
      const n = (archived ? value?.archivedChildIds : value?.unarchivedChildIds)?.length ?? 0;
      say({
        kind: 'info',
        text:
          n > 0
            ? `${item.key} ${archived ? 'archived' : 'restored'} with ${n} child item${n === 1 ? '' : 's'}.`
            : `${item.key} ${archived ? 'archived' : 'restored'}.`,
      });
      setFocusId(focusAfter);
      return undefined;
    },
    [queryClient, post, refresh, say, failure],
  );

  const archive = useCallback(
    async (
      item: BoardItem,
      archived: boolean,
      focusAfter: string,
      archiveChildren = false,
    ): Promise<string | undefined> => {
      let needsChoice: string | undefined;
      await exclusive(item.id, async () => {
        needsChoice = await applyArchive(item, archived, focusAfter, archiveChildren);
      });
      return needsChoice;
    },
    [exclusive, applyArchive],
  );

  const restore = useCallback(
    async (
      item: BoardItem,
      focusAfter: string,
      withChildren?: boolean,
    ): Promise<BoardItem | undefined> => {
      let ask: BoardItem | undefined;
      await exclusive(item.id, async () => {
        // The read decides (children?) and gives the version the restore must send.
        const detail = await api.get<ItemResponse>(itemUrl(boardKey, item.key));
        let current = item;
        if (detail.ok) {
          current = { ...item, version: detail.value.item.version };
          if (withChildren === undefined && detail.value.item.childCount > 0) {
            ask = current;
            return;
          }
        }
        await applyArchive(current, false, focusAfter, withChildren === true);
      });
      return ask;
    },
    [boardKey, exclusive, applyArchive],
  );

  const create = useCallback(
    async (input: NewItem): Promise<string | undefined> => {
      const result = await post<{ key?: string }>('item.create', {
        type: input.type,
        title: input.title,
        ...(input.sprintId ? { sprintId: input.sprintId } : {}),
      });
      if (!result.ok) {
        return `The item could not be added. ${result.error.message}`;
      }
      await refresh(queryClient);
      const key = result.value.value?.key;
      say({ kind: 'info', text: key ? `${key} added.` : 'Item added.' });
      return undefined;
    },
    [queryClient, post, refresh, say],
  );

  const sprintCommand = useCallback(
    async (
      name: string,
      input: unknown,
    ): Promise<Result<Record<string, unknown> | undefined, CommandError>> => {
      const result = await post<Record<string, unknown>>(name, input);
      // A capacity change touches only sprint reads (the stream frame covers the rest).
      const settled =
        name === 'sprint.setCapacity'
          ? queryClient.invalidateQueries({ queryKey: queryKeys.sprints(boardKey) })
          : Promise.all([
              refresh(queryClient),
              queryClient.invalidateQueries({ queryKey: queryKeys.view(boardKey) }),
            ]);
      if (!result.ok) {
        void settled;
        return err(result.error);
      }
      await settled;
      return ok(result.value.value);
    },
    [boardKey, queryClient, post, refresh],
  );
  const announce = useCallback((text: string) => say({ kind: 'info', text }), [say]);
  const fail = useCallback((text: string) => say({ kind: 'error', text }), [say]);

  const dismissNotice = useCallback(() => setNotice(undefined), []);
  const clearFocus = useCallback(() => setFocusId(undefined), []);
  return {
    rank,
    setSprint,
    archive,
    restore,
    create,
    sprintCommand,
    announce,
    fail,
    focus: setFocusId,
    busy,
    notice,
    dismissNotice,
    focusId,
    clearFocus,
  };
}
