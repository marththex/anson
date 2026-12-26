import { useCallback } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import type { CommandError } from '../../../shared/index.js';
import type { DirectCommand } from '../../../shared/directCommands.js';
import { itemUrl } from '../item/itemApi.js';
import type { ItemResponse } from '../item/itemApi.js';
import { queryKeys } from '../live/queryKeys.js';

/** What a direct command did, in words for the toast and the live region (ids and names only). */
export interface DirectOutcome {
  ok: boolean;
  message: string;
}

interface Applied {
  status: string;
  value?: { key?: string } & Record<string, unknown>;
}

/** The failure in plain words: what was tried, and why it did not happen. */
export function failureText(did: string, subject: string, error: CommandError): string {
  switch (error.code) {
    case 'forbidden':
      return `You do not have permission to ${did}. Nothing was changed.`;
    case 'not_found':
      return `${subject} was not found. Nothing was changed.`;
    case 'version_conflict':
      return `${subject} was changed by someone else, so nothing was changed. Run the command again.`;
    default:
      return `Could not ${did}. ${error.message}`;
  }
}

interface SprintRows {
  items: { id: string; version: number }[];
}

/**
 * Runs a parsed direct command as the person, through the same command endpoint as every other
 * screen (so the same permissions and errors apply). Items and sprints are read first for their
 * current version. Never involves Anson.
 */
export function useDirectCommand(boardKey: string | undefined): {
  run: (command: DirectCommand) => Promise<DirectOutcome>;
} {
  const queryClient = useQueryClient();

  const run = useCallback(
    async (command: DirectCommand): Promise<DirectOutcome> => {
      if (boardKey === undefined) {
        return { ok: false, message: 'Open a board first: this command works on a board.' };
      }
      const base = `/api/boards/${encodeURIComponent(boardKey)}`;
      const post = (name: string, input: unknown) =>
        api.post<Applied>(`${base}/commands/${name}`, { input });
      const refresh = (): void => {
        for (const key of [
          queryKeys.items(boardKey),
          queryKeys.itemDetails(boardKey),
          queryKeys.history(boardKey),
          queryKeys.sprints(boardKey),
          queryKeys.view(boardKey),
          queryKeys.wip(boardKey),
          queryKeys.anson(boardKey),
          queryKeys.panel(boardKey),
        ]) {
          void queryClient.invalidateQueries({ queryKey: key });
        }
      };

      if (command.name === 'item.create') {
        const result = await post('item.create', { type: command.type, title: command.title });
        if (!result.ok) {
          return { ok: false, message: failureText('create the task', 'The board', result.error) };
        }
        refresh();
        const key = result.value.value?.key;
        return { ok: true, message: key ? `Task ${key} created.` : 'Task created.' };
      }

      if (command.name === 'anson.pause' || command.name === 'anson.resume') {
        const pause = command.name === 'anson.pause';
        const result = await post(command.name, {});
        if (!result.ok) {
          return {
            ok: false,
            message: failureText(pause ? 'pause Anson' : 'resume Anson', 'The board', result.error),
          };
        }
        refresh();
        return { ok: true, message: pause ? 'Anson is paused.' : 'Anson is resumed.' };
      }

      if (command.name === 'sprint.start' || command.name === 'sprint.complete') {
        const start = command.name === 'sprint.start';
        const did = `${start ? 'start' : 'complete'} ${command.sprintName}`;
        const list = await api.get<SprintRows>(`${base}/sprints?state=active,planned&limit=100`);
        if (!list.ok)
          return { ok: false, message: failureText(did, command.sprintName, list.error) };
        const sprint = list.value.items.find((s) => s.id === command.sprintId);
        if (!sprint) {
          return {
            ok: false,
            message: `${command.sprintName} is no longer open, so nothing was changed.`,
          };
        }
        const result = await post(
          command.name,
          start
            ? { sprintId: sprint.id, expectedVersion: sprint.version }
            : {
                sprintId: sprint.id,
                expectedVersion: sprint.version,
                defaultCarryOver:
                  command.name === 'sprint.complete' ? command.carryOver : 'backlog',
              },
        );
        if (!result.ok) {
          const empty = start && result.error.message.includes('allowEmpty');
          return {
            ok: false,
            message: empty
              ? `${command.sprintName} has no items, so it was not started. Add items to it first.`
              : failureText(did, command.sprintName, result.error),
          };
        }
        refresh();
        return {
          ok: true,
          message: `${command.sprintName} ${start ? 'started' : 'completed'}.`,
        };
      }

      // The rest act on one item and need its id and current version.
      const key = command.itemKey;
      const read = await api.get<ItemResponse>(itemUrl(boardKey, key));
      if (!read.ok) {
        return { ok: false, message: failureText(`change ${key}`, key, read.error) };
      }
      const { id, version } = read.value.item;
      switch (command.name) {
        case 'item.move': {
          const result = await post('item.move', {
            itemId: id,
            expectedVersion: version,
            columnId: command.columnId,
          });
          if (!result.ok) {
            return {
              ok: false,
              message: failureText(`move ${key} to ${command.columnName}`, key, result.error),
            };
          }
          refresh();
          return { ok: true, message: `${key} moved to ${command.columnName}.` };
        }
        case 'item.assign': {
          const result = await post('item.assign', {
            itemId: id,
            expectedVersion: version,
            assigneeId: command.assigneeId,
          });
          const did =
            command.assigneeName === null
              ? `unassign ${key}`
              : `assign ${key} to ${command.assigneeName}`;
          if (!result.ok) return { ok: false, message: failureText(did, key, result.error) };
          refresh();
          return {
            ok: true,
            message:
              command.assigneeName === null
                ? `${key} is unassigned.`
                : `${key} assigned to ${command.assigneeName}.`,
          };
        }
        case 'item.points': {
          const result = await post('item.update', {
            itemId: id,
            expectedVersion: version,
            changes: { points: command.points },
          });
          if (!result.ok) {
            return {
              ok: false,
              message: failureText(`set the points of ${key}`, key, result.error),
            };
          }
          refresh();
          return {
            ok: true,
            message:
              command.points === null
                ? `Points of ${key} cleared.`
                : `${key} set to ${command.points} ${command.points === 1 ? 'point' : 'points'}.`,
          };
        }
        case 'comment.add': {
          const result = await post('comment.add', { itemId: id, body: command.body });
          if (!result.ok) {
            return { ok: false, message: failureText(`comment on ${key}`, key, result.error) };
          }
          refresh();
          return { ok: true, message: `Comment added to ${key}.` };
        }
      }
    },
    [boardKey, queryClient],
  );
  return { run };
}
