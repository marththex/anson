import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { queryKeys } from '../live/queryKeys.js';
import { applyMove } from './boardItems.js';
import type { BoardItem, ColumnInfo, ItemList, MovePosition } from './boardItems.js';

/** How long the notice waits for the WIP count before it is shown anyway. */
const WIP_WAIT_MS = 3000;

function withTimeout(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    const done = (): void => {
      clearTimeout(timer);
      resolve(undefined);
    };
    promise.then(done, done);
  });
}

export interface MoveRequest {
  item: BoardItem;
  columnId: string;
  position?: MovePosition;
}

export interface PendingMove {
  columnId: string;
  position?: MovePosition;
}

export interface MoveNotice {
  kind: 'info' | 'warning' | 'error';
  text: string;
}

interface MoveValue {
  itemId: string;
  version: number;
  columnId: string;
  rank: string;
  wipWarning: { columnId: string; limit: number; count: number } | null;
}

interface MoveResponse {
  status: string;
  value?: MoveValue;
}

export interface MoveItem {
  move: (request: MoveRequest) => Promise<void>;
  /** Moves in flight by item id. The page shows them over fetched data until they settle. */
  pending: ReadonlyMap<string, PendingMove>;
  notice: MoveNotice | undefined;
  dismissNotice: () => void;
}

/**
 * Moves a card with `item.move` (REQ-ITM-06), shared by the Move to menu and drag. The list is
 * updated at once (optimistic) and put back on any failure. A response is applied only while the
 * cached card is still the one this move changed, so a newer refetch (a stream frame, a conflict
 * refresh) is never overwritten. A `version_conflict` rolls back, refetches and says what both
 * sides chose. The item's version is the `expectedVersion`.
 */
export function useMoveItem(
  boardKey: string,
  listKey: readonly unknown[],
  columns: readonly ColumnInfo[],
  /** Called after each change to the cached list (the move, or its rollback). */
  onPatched?: (itemId: string) => void,
): MoveItem {
  const queryClient = useQueryClient();
  const [pending, setPending] = useState<ReadonlyMap<string, PendingMove>>(new Map());
  const [notice, setNotice] = useState<MoveNotice | undefined>(undefined);
  const inFlight = useRef(new Map<string, PendingMove>());
  const patchedRef = useRef(onPatched);
  const mounted = useRef(true);
  const columnsRef = useRef(columns);
  useEffect(() => {
    columnsRef.current = columns;
    patchedRef.current = onPatched;
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const move = useCallback(
    async ({ item, columnId, position }: MoveRequest): Promise<void> => {
      const target = columnsRef.current.find((c) => c.id === columnId);
      if (!target || inFlight.current.has(item.id)) return;
      if (item.columnId === columnId && position === undefined) return;
      inFlight.current.set(item.id, position === undefined ? { columnId } : { columnId, position });
      setPending(new Map(inFlight.current));

      const read = (): ItemList | undefined => queryClient.getQueryData<ItemList>(listKey);
      const patch = (update: (items: BoardItem[]) => BoardItem[]): void => {
        queryClient.setQueryData<ItemList>(listKey, (old) =>
          old ? { ...old, items: update(old.items) } : old,
        );
        patchedRef.current?.(item.id);
      };
      const say = (next: MoveNotice): void => {
        if (mounted.current) setNotice(next);
      };

      // A running refetch would overwrite the optimistic list with the old order.
      await queryClient.cancelQueries({ queryKey: listKey });
      const before = read()?.items;
      patch((items) => applyMove(items, item.id, target, position));

      const result = await api.post<MoveResponse>(
        `/api/boards/${encodeURIComponent(boardKey)}/commands/item.move`,
        {
          input: {
            itemId: item.id,
            expectedVersion: item.version,
            columnId,
            ...(position === undefined ? {} : { position }),
          },
        },
      );
      inFlight.current.delete(item.id);
      if (mounted.current) setPending(new Map(inFlight.current));

      // Nothing newer has landed: the cached card is still at the version this move started from
      // (a refetch replaces it), whatever column it shows. A stale refetch that put it back in
      // its old column must not survive the move.
      const atStart = (): boolean =>
        read()?.items.find((i) => i.id === item.id)?.version === item.version;
      // The card still shows this move, for the rollback.
      const unchanged = (): boolean => {
        const cached = read()?.items.find((i) => i.id === item.id);
        return cached?.columnId === columnId && cached.version === item.version;
      };

      if (result.ok) {
        const value = result.value.value;
        if (value && atStart()) {
          patch((items) =>
            applyMove(items, item.id, target, position).map((i) =>
              i.id === item.id ? { ...i, version: value.version, rank: value.rank } : i,
            ),
          );
        }
        void queryClient.invalidateQueries({ queryKey: queryKeys.items(boardKey) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.sprints(boardKey) });
        // The column header count and the notice change together: wait for the count.
        if (item.columnId !== columnId) {
          await withTimeout(
            queryClient.invalidateQueries({ queryKey: queryKeys.wip(boardKey) }),
            WIP_WAIT_MS,
          );
        }
        const warning = value?.wipWarning ?? null;
        if (warning) {
          const name =
            columnsRef.current.find((c) => c.id === warning.columnId)?.name ?? target.name;
          say({
            kind: 'warning',
            text: `${item.key} moved to ${name}. ${name} is over limit: ${warning.count} cards, limit ${warning.limit}.`,
          });
        } else if (item.columnId !== columnId) {
          say({ kind: 'info', text: `${item.key} moved to ${target.name}.` });
        } else {
          say({ kind: 'info', text: `${item.key} reordered in ${target.name}.` });
        }
        return;
      }

      if (before !== undefined && unchanged()) {
        const original = before.find((i) => i.id === item.id);
        if (original) {
          // Put back the whole card and its place, but leave other cards as they are now.
          patch((items) => {
            const without = items.filter((i) => i.id !== item.id);
            const index = before.findIndex((i) => i.id === item.id);
            const prevId = before[index - 1]?.id;
            const at = prevId === undefined ? 0 : without.findIndex((i) => i.id === prevId) + 1;
            without.splice(at, 0, original);
            return without;
          });
        }
      }
      void queryClient.invalidateQueries({ queryKey: queryKeys.items(boardKey) });
      patchedRef.current?.(item.id);

      if (result.error.code === 'version_conflict') {
        const current = result.error.current as { columnId?: unknown } | undefined;
        const theirs = columnsRef.current.find((c) => c.id === current?.columnId)?.name;
        say({
          kind: 'error',
          text:
            `${item.key} was changed by someone else, so it was not moved. ` +
            `Their version: ${theirs ?? 'in another column'}. Your move: ${target.name}. ` +
            'The board has been refreshed; move it again if you still want to.',
        });
      } else {
        say({
          kind: 'error',
          text: `${item.key} could not be moved to ${target.name}. ${result.error.message}`,
        });
      }
    },
    [boardKey, listKey, queryClient],
  );

  const dismissNotice = useCallback(() => setNotice(undefined), []);
  return { move, pending, notice, dismissNotice };
}
