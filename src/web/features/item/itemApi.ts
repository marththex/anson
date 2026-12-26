import { useCallback, useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { err, ok } from '../../../shared/index.js';
import type { CommandError, Result } from '../../../shared/index.js';
import { queryKeys } from '../live/queryKeys.js';
import type { AnsonMarkView } from '../anson/AnsonMarker.js';
import { useMounted } from '../backlog/useMounted.js';

export interface ItemRefView {
  id: string;
  key: string;
  title: string;
  type: string;
}

export interface ItemLinkView {
  id: string;
  type: string;
  direction: 'outgoing' | 'incoming';
  label: string;
  item: ItemRefView & { statusGroup: string; archived: boolean };
}

export interface CommentView {
  id: string;
  author: { id: string; displayName: string; kind: string };
  body: string | null;
  createdAt: string;
  editedAt: string | null;
  archived: boolean;
  archivedAt: string | null;
  archivedBy: { id: string; displayName: string } | null;
  version: number;
}

/** `GET /api/boards/:key/items/:itemKey` → `{item}`. */
export interface ItemDetail {
  id: string;
  key: string;
  type: string;
  title: string;
  description: string;
  points: number | null;
  priority: string;
  labels: string[];
  columnName: string;
  assignee: { id: string; username: string; displayName: string; kind: string } | null;
  parent: ItemRefView | null;
  blocked: boolean;
  blockedReason: string | null;
  archived: boolean;
  version: number;
  ansonMark?: AnsonMarkView | null;
  childCount: number;
  criteria: { done: number; total: number; items: { id: string; text: string; done: boolean }[] };
  sprint: { id: string; number: number; name: string; state: string } | null;
  links: ItemLinkView[];
  comments: CommentView[];
  commentCount: number;
}

export interface ItemResponse {
  item: ItemDetail;
}

export interface HistoryChange {
  field: string;
  before: unknown;
  after: unknown;
}

export interface HistoryEvent {
  id: number;
  type: string;
  occurredAt: string;
  actor: { type: string; id: string | null; displayName: string | null };
  trigger: { type: string; ref: string | null } | null;
  reason: string | null;
  commandId: string;
  undoOf: number | null;
  undoable: boolean;
  undone: boolean;
  changes?: HistoryChange[];
  extra?: unknown;
}

export interface HistoryPage {
  items: HistoryEvent[];
  nextCursor: string | null;
}

export const itemUrl = (boardKey: string, itemKey: string): string =>
  `/api/boards/${encodeURIComponent(boardKey)}/items/${encodeURIComponent(itemKey)}`;

/** The text for a failed command: the field messages when there are any, else the message. */
export function errorText(error: CommandError): string {
  const fields = (error.fields ?? []).map((f) => f.message).filter((m) => m !== '');
  return fields.length > 0 ? fields.join(' ') : error.message;
}

export function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

interface Applied<V> {
  status: string;
  value?: V;
}

export interface ItemCommands {
  /**
   * Runs a command after the ones before it have finished, so a field saved right after another
   * uses the version the first one produced. `build` gets the version to send; `version` forces
   * one (the conflict choice "Use mine").
   */
  run: <V = Record<string, unknown>>(
    name: string,
    build: (version: number) => unknown,
    version?: number,
  ) => Promise<Result<V | undefined, CommandError>>;
  /** A command is in flight. */
  busy: boolean;
  /** Registers a save in progress (resolves true when it worked), so closing can wait for it. */
  track: (save: Promise<boolean>) => void;
  /** A field has text that is not saved (an error or a conflict is open): closing must not drop it. */
  setUnsaved: (field: string, unsaved: boolean) => void;
  /**
   * Waits for every tracked save and queued command. False when a save failed, and once when a
   * field still holds unsaved text (the person sees its error); asking again returns true.
   */
  drain: () => Promise<boolean>;
}

/**
 * The drawer's writes. One command at a time per drawer; after each the item is read again (and
 * awaited), and the lists, history and sprints are refreshed.
 */
export function useItemCommands(
  boardKey: string,
  itemKey: string,
  itemId: string,
  currentVersion: number,
): ItemCommands {
  const queryClient = useQueryClient();
  const mounted = useMounted();
  const [pending, setPending] = useState(0);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const tracked = useRef(new Set<Promise<boolean>>());
  const unsaved = useRef(new Set<string>());
  /** The person was already told about the unsaved fields: the next drain lets them go. */
  const warned = useRef(false);
  const versionRef = useRef(currentVersion);
  useEffect(() => {
    versionRef.current = Math.max(versionRef.current, currentVersion);
  }, [currentVersion]);

  const run = useCallback(
    <V>(
      name: string,
      build: (version: number) => unknown,
      version?: number,
    ): Promise<Result<V | undefined, CommandError>> => {
      if (mounted.current) setPending((n) => n + 1);
      const job = queue.current.then(async (): Promise<Result<V | undefined, CommandError>> => {
        try {
          const result = await api.post<Applied<V>>(
            `/api/boards/${encodeURIComponent(boardKey)}/commands/${name}`,
            { input: build(version ?? versionRef.current) },
          );
          if (!result.ok) {
            void queryClient.invalidateQueries({ queryKey: queryKeys.item(boardKey, itemKey) });
            return err(result.error);
          }
          const value = result.value.value;
          // Only a result about this item carries the item's version (a comment command's
          // `version` is the comment's).
          const about = value as { itemId?: unknown; version?: unknown } | undefined;
          if (about?.itemId === itemId && typeof about.version === 'number') {
            versionRef.current = Math.max(versionRef.current, about.version);
          }
          void queryClient.invalidateQueries({ queryKey: queryKeys.items(boardKey) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.history(boardKey) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.sprints(boardKey) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.wip(boardKey) });
          await queryClient.invalidateQueries({ queryKey: queryKeys.item(boardKey, itemKey) });
          return ok(value);
        } finally {
          if (mounted.current) setPending((n) => n - 1);
        }
      });
      queue.current = job.catch(() => undefined);
      return job;
    },
    [boardKey, itemKey, itemId, mounted, queryClient],
  );

  const track = useCallback((save: Promise<boolean>): void => {
    tracked.current.add(save);
    void save.finally(() => tracked.current.delete(save));
  }, []);
  const setUnsaved = useCallback((field: string, value: boolean): void => {
    if (value) {
      // A field that newly fails has not been shown yet: its first Close must stay open too.
      if (!unsaved.current.has(field)) warned.current = false;
      unsaved.current.add(field);
    } else unsaved.current.delete(field);
    if (unsaved.current.size === 0) warned.current = false;
  }, []);
  const drain = useCallback(async (): Promise<boolean> => {
    const results = await Promise.all([...tracked.current]);
    await queue.current;
    const failed = !results.every(Boolean);
    if (unsaved.current.size > 0) {
      // A save failed now, or a field kept its text from an earlier failure: show it once.
      if (failed || !warned.current) {
        warned.current = true;
        return false;
      }
      return true;
    }
    return !failed;
  }, []);

  return { run, busy: pending > 0, track, setUnsaved, drain };
}

/** Finds an item of this board by its key (any case); `undefined` when there is none. */
export async function findItemByKey(
  boardKey: string,
  key: string,
): Promise<Result<{ id: string; key: string } | undefined, CommandError>> {
  const wanted = key.trim().toLowerCase();
  const params = new URLSearchParams({ q: wanted, limit: '20' });
  const result = await api.get<{ items: { id: string; key: string }[] }>(
    `/api/boards/${encodeURIComponent(boardKey)}/items?${params.toString()}`,
  );
  if (!result.ok) return err(result.error);
  const found = result.value.items.find((i) => i.key.toLowerCase() === wanted);
  return ok(found);
}
