import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryKey } from '@tanstack/react-query';
import { useAuth } from '../../app/auth.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { queryKeys } from './queryKeys.js';
import { announcementFor, keysForFrame, minimalKeys } from './streamEvents.js';
import type { StreamFrame } from './streamEvents.js';
import { browserDeps, openBoardStream } from './streamTransport.js';
import type { TransportDeps } from './streamTransport.js';

export interface BoardStream {
  /** True after the stream ended and the reconnect was refused (401 or 404). */
  accessLost: boolean;
}

export interface BoardStreamOptions {
  /** Frames within this window share one round of invalidations. Default 150 ms. */
  flushMs?: number;
}

export const DEFAULT_FLUSH_MS = 150;

/**
 * Live updates for one board (design 4.5, 16.7). Frames become query invalidations and, for other
 * people's changes, a short line for the announcer. A burst of frames is collected and flushed
 * once: key prefixes are de-duplicated and the ones a broader prefix covers are dropped. A
 * `resync` refetches everything for the board. The transport is replaced in tests through `deps`;
 * it must be stable between renders.
 */
export function useBoardStream(
  key: string | undefined,
  deps?: TransportDeps,
  options: BoardStreamOptions = {},
): BoardStream {
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const { state } = useAuth();
  const myUserId = state.status === 'signed-in' ? state.user.id : undefined;
  const flushMs = options.flushMs ?? DEFAULT_FLUSH_MS;
  const [lostKey, setLostKey] = useState<string | undefined>(undefined);

  // The stream effect reads these through refs so it restarts only when the board changes.
  const announceRef = useRef(announce);
  const userRef = useRef(myUserId);
  useEffect(() => {
    announceRef.current = announce;
    userRef.current = myUserId;
  });

  useEffect(() => {
    if (!key) return undefined;
    let current = true;
    let lastId = 0;
    let pendingKeys: QueryKey[] = [];
    let pendingFrames: StreamFrame[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;

    const flush = (): void => {
      timer = undefined;
      const keys = minimalKeys(pendingKeys);
      const frames = pendingFrames;
      pendingKeys = [];
      pendingFrames = [];
      void Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }))).then(
        () => {
          if (!current) return;
          // Said after the refetch, so the item key and column name come from fresh data.
          for (const frame of frames) {
            const text = announcementFor(queryClient, key, frame, userRef.current);
            if (text) announceRef.current(text);
          }
        },
      );
    };

    const stop = openBoardStream(
      key,
      (frame) => {
        if (!current) return;
        if (frame.kind === 'lost') {
          current = false; // drop pending announcements and later frames
          if (timer !== undefined) clearTimeout(timer);
          timer = undefined;
          pendingKeys = [];
          pendingFrames = [];
          // The view stays until the board page is gone (BoardLive), so the page shows Not found
          // and not a Loading or error screen in between.
          queryClient.removeQueries({
            queryKey: queryKeys.boardAll(key),
            predicate: (query) => query.queryKey[2] !== 'view',
          });
          setLostKey(key);
          void queryClient.invalidateQueries({ queryKey: queryKeys.boardsAll });
          return;
        }
        if (frame.kind === 'board') {
          // Ids ascend per board; a relayed or replayed frame at or below the last is a duplicate.
          if (frame.data.id <= lastId) return;
          lastId = frame.data.id;
        } else if (frame.kind === 'resync' && frame.id !== undefined) {
          // EventSource resumes from this id (for example after a database restore).
          lastId = frame.id;
        }
        pendingKeys.push(...keysForFrame(key, frame));
        pendingFrames.push(frame);
        timer ??= setTimeout(flush, flushMs);
      },
      deps ?? browserDeps(),
    );
    return () => {
      current = false;
      stop();
      // Frames already received but not yet flushed still mean stale data: mark it, do not drop it.
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
        for (const queryKey of minimalKeys(pendingKeys)) {
          void queryClient.invalidateQueries({ queryKey });
        }
        pendingKeys = [];
        pendingFrames = [];
      }
    };
  }, [key, queryClient, deps, flushMs]);

  return { accessLost: key !== undefined && lostKey === key };
}
