import { useMemo } from 'react';
import type { ReactNode } from 'react';
import { useIsFetching, useQuery, useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { err, PRIORITIES } from '../../../shared/index.js';
import { getJson } from '../../api/query.js';
import { queryKeys } from '../live/queryKeys.js';
import { FieldEditor, refuse } from './FieldEditor.js';
import type { Commit, SelectOption } from './FieldEditor.js';
import { findItemByKey } from './itemApi.js';
import type { ItemCommands, ItemDetail } from './itemApi.js';

/** The story point scale (REQ-ITM-02#2). */
export const POINTS_SCALE = [0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40] as const;
const LABEL = /^[A-Za-z0-9_.:-]{1,30}$/;

interface MemberRow {
  userId: string;
  displayName: string;
  kind?: string;
  isActive?: boolean;
  role?: string;
}

/** Labels typed as a list split on commas and spaces, de-duplicated. */
export function parseLabels(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((l) => l !== ''))];
}

/** Two label lists are the same when they hold the same labels in the same order. */
export function sameLabels(a: string, b: string): boolean {
  return parseLabels(a).join(',') === parseLabels(b).join(',');
}

const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');

interface CachedRef {
  id?: unknown;
  key?: unknown;
  title?: unknown;
}

/** An item of this board by id from any list or detail already in the cache, or undefined. */
function cachedItem(
  client: QueryClient,
  boardKey: string,
  id: string,
): { key: string; title: string } | undefined {
  const queries = [
    ...client.getQueriesData({ queryKey: queryKeys.items(boardKey) }),
    ...client.getQueriesData({ queryKey: queryKeys.itemDetails(boardKey) }),
  ];
  for (const [, data] of queries) {
    if (typeof data !== 'object' || data === null) continue;
    const record = data as { items?: unknown; item?: unknown; pages?: unknown };
    const pages = Array.isArray(record.pages)
      ? (record.pages as { items?: unknown }[]).flatMap((p) =>
          p && Array.isArray(p.items) ? (p.items as unknown[]) : [],
        )
      : [];
    const list = Array.isArray(record.items) ? record.items : record.item ? [record.item] : pages;
    for (const candidate of list as CachedRef[]) {
      if (candidate?.id === id && typeof candidate.key === 'string') {
        return { key: candidate.key, title: stringOf(candidate.title) };
      }
    }
  }
  return undefined;
}

export interface ItemFieldsProps {
  boardKey: string;
  item: ItemDetail;
  commands: ItemCommands;
  readOnly: boolean;
}

/** The edit-on-blur fields of the drawer (REQ-UI-05, REQ-ITM-02, REQ-ITM-09). */
export function ItemFields({ boardKey, item, commands, readOnly }: ItemFieldsProps): ReactNode {
  const members = useQuery({
    queryKey: queryKeys.members(boardKey),
    queryFn: getJson<{ items: MemberRow[] }>(`/api/boards/${encodeURIComponent(boardKey)}/members`),
    enabled: !readOnly,
  });
  const people = members.data?.items;
  const queryClient = useQueryClient();
  // The conflict re-reads the item; while that runs, their parent may still be unknown.
  const rereading = useIsFetching({ queryKey: queryKeys.item(boardKey, item.key) }) > 0;
  const nameOf = (id: unknown): string => {
    if (typeof id !== 'string' || id === '') return 'Unassigned';
    if (item.assignee?.id === id) return item.assignee.displayName;
    return people?.find((m) => m.userId === id)?.displayName ?? 'another person';
  };

  const assignOptions = useMemo<SelectOption[]>(() => {
    const list = (people ?? [])
      .filter((m) => m.kind !== 'anson' && m.isActive !== false && m.role !== 'viewer')
      .map((m) => ({ value: m.userId, label: m.displayName }));
    const current = item.assignee;
    if (current && !list.some((o) => o.value === current.id)) {
      list.push({ value: current.id, label: current.displayName });
    }
    return [{ value: '', label: 'Unassigned' }, ...list];
  }, [people, item.assignee]);

  const update = (changes: Record<string, unknown>): Commit => {
    return (_text, version) =>
      commands.run(
        'item.update',
        (v) => ({
          itemId: item.id,
          expectedVersion: v,
          changes,
        }),
        version,
      );
  };
  /** A field saved through `item.update` with the value computed from the text. */
  const field =
    (name: string, toValue: (text: string) => unknown): Commit =>
    (text, version) =>
      update({ [name]: toValue(text) })(text, version);

  const commitParent: Commit = async (text, version) => {
    const key = text.trim();
    if (key === '') return update({ parentId: null })(text, version);
    const found = await findItemByKey(boardKey, key);
    if (!found.ok) return err(found.error);
    if (!found.value) return refuse(`No item ${key.toUpperCase()} on this board.`);
    return update({ parentId: found.value.id })(text, version);
  };
  const commitLabels: Commit = (text, version) => {
    const labels = parseLabels(text);
    if (labels.length > 10) return Promise.resolve(refuse('Use at most 10 labels.'));
    const bad = labels.find((l) => !LABEL.test(l));
    if (bad !== undefined) {
      return Promise.resolve(
        refuse(`"${bad}" is not a valid label. Use letters, digits and - _ . : (1 to 30).`),
      );
    }
    return update({ labels })(text, version);
  };
  const commitAssignee: Commit = (text, version) =>
    commands.run(
      'item.assign',
      (v) => ({
        itemId: item.id,
        expectedVersion: v,
        assigneeId: text === '' ? null : text,
      }),
      version,
    );

  const pointsOptions: SelectOption[] = [
    { value: '', label: 'No points' },
    ...POINTS_SCALE.map((p) => ({ value: String(p), label: String(p) })),
  ];
  const priorityOptions: SelectOption[] = PRIORITIES.map((p) => ({ value: p, label: p }));
  const pointsText = (value: unknown): string => (typeof value === 'number' ? String(value) : '');
  const textOrEmpty = (text: string): { text: string; label: string } => ({
    text,
    label: text === '' ? 'empty' : text,
  });

  return (
    <div className="item-fields">
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="title"
        label="Title"
        server={item.title}
        control="input"
        readOnly={readOnly}
        commit={field('title', (t) => t)}
        theirs={(c) => textOrEmpty(stringOf(c.title))}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="description"
        label="Description"
        hint="Markdown. Use Preview to see it formatted."
        server={item.description}
        control="textarea"
        markdown
        readOnly={readOnly}
        same={(a, b) => a === b}
        commit={field('description', (t) => t)}
        theirs={(c) => textOrEmpty(stringOf(c.description))}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="points"
        label="Story points"
        server={pointsText(item.points)}
        display={item.points === null ? 'No points' : String(item.points)}
        control="select"
        options={pointsOptions}
        readOnly={readOnly}
        commit={field('points', (t) => (t === '' ? null : Number(t)))}
        theirs={(c) => {
          const text = pointsText(c.points);
          return { text, label: text === '' ? 'no points' : text };
        }}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="priority"
        label="Priority"
        server={item.priority}
        control="select"
        options={priorityOptions}
        readOnly={readOnly}
        commit={field('priority', (t) => t)}
        theirs={(c) => textOrEmpty(stringOf(c.priority))}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="assignee"
        label="Assignee"
        server={item.assignee?.id ?? ''}
        display={item.assignee ? item.assignee.displayName : 'Unassigned'}
        control="select"
        options={assignOptions}
        readOnly={readOnly}
        commit={commitAssignee}
        show={(text) => nameOf(text)}
        theirs={(c) => ({
          text: stringOf(c.assigneeId),
          label: nameOf(c.assigneeId),
        })}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="labels"
        label="Labels"
        hint="Separate labels with commas or spaces."
        server={item.labels.join(', ')}
        display={item.labels.length === 0 ? 'None' : item.labels.join(', ')}
        control="input"
        readOnly={readOnly}
        same={sameLabels}
        commit={commitLabels}
        theirs={(c) => {
          const labels = Array.isArray(c.labels) ? c.labels.map(String) : [];
          return { text: labels.join(', '), label: labels.join(', ') || 'none' };
        }}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="parent"
        label="Parent item"
        hint="An item key such as ANS-3. Leave empty for none."
        server={item.parent?.key ?? ''}
        display={item.parent ? `${item.parent.key} ${item.parent.title}` : 'None'}
        control="input"
        readOnly={readOnly}
        same={(a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()}
        commit={commitParent}
        theirs={(c) => {
          const id = stringOf(c.parentId);
          if (id === '') return { text: '', label: 'none' };
          // The item is read again after a conflict, so their parent shows up in `item.parent`.
          if (item.parent?.id === id) {
            return { text: item.parent.key, label: `${item.parent.key} ${item.parent.title}` };
          }
          // Else any list or detail already loaded may know it (the parent changed again).
          const known = cachedItem(queryClient, boardKey, id);
          if (known) {
            return { text: known.key, label: `${known.key} ${known.title}`.trim() };
          }
          if (rereading)
            return { text: '', label: 'another item (loading its key)', pending: true };
          return {
            text: '',
            label: 'another item (could not load its key)',
            pending: true,
            retry: () =>
              void queryClient.invalidateQueries({ queryKey: queryKeys.item(boardKey, item.key) }),
          };
        }}
      />
      <FieldEditor
        track={commands.track}
        markUnsaved={commands.setUnsaved}
        name="blockedReason"
        label="Blocked reason"
        hint="Fill in to mark the item as blocked. Empty clears it."
        server={item.blockedReason ?? ''}
        display={item.blockedReason ?? 'Not blocked'}
        control="input"
        readOnly={readOnly}
        commit={field('blockedReason', (t) => (t.trim() === '' ? null : t))}
        theirs={(c) => textOrEmpty(stringOf(c.blockedReason))}
      />
    </div>
  );
}
