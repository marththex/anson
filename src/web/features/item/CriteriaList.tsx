import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { errorText } from './itemApi.js';
import type { ItemCommands, ItemDetail } from './itemApi.js';

type Criterion = ItemDetail['criteria']['items'][number];

export interface CriteriaListProps {
  item: ItemDetail;
  commands: ItemCommands;
  readOnly: boolean;
}

const MAX_CRITERIA = 30;

/**
 * The acceptance criteria (REQ-ITM-03): native checkboxes ticked with `item.toggleCriterion`;
 * add, edit, reorder and remove send the whole list through `item.update` (an entry with its id
 * keeps it and keeps its tick). Reorder uses Move up and Move down buttons, so the keyboard
 * reaches everything.
 */
export function CriteriaList({ item, commands, readOnly }: CriteriaListProps): ReactNode {
  const items = item.criteria.items;
  const headingId = useId();
  const [error, setError] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState<string | undefined>(undefined);
  const [editText, setEditText] = useState('');
  const [newText, setNewText] = useState('');
  const focusAfter = useRef<string | undefined>(undefined);
  const root = useRef<HTMLDivElement>(null);
  const addInput = useRef<HTMLInputElement>(null);
  const editInput = useRef<HTMLInputElement>(null);
  // Focus the edit field once, when edit mode starts.
  useEffect(() => {
    if (editing !== undefined) editInput.current?.focus();
  }, [editing]);

  // After a reorder the moved node may have lost focus: put it back on the same button.
  useEffect(() => {
    const wanted = focusAfter.current;
    if (wanted === undefined || commands.busy) return;
    const other = wanted.replace(/:(up|down)$/, (m) => (m === ':up' ? ':down' : ':up'));
    const target =
      root.current?.querySelector<HTMLElement>(`[data-focus="${wanted}"]:not(:disabled)`) ??
      root.current?.querySelector<HTMLElement>(`[data-focus="${other}"]:not(:disabled)`);
    if (target) target.focus();
    focusAfter.current = undefined;
  }, [commands.busy, items]);

  const send = async (
    list: { id?: string; text: string }[],
    after?: () => void,
  ): Promise<boolean> => {
    setError(undefined);
    const result = await commands.run('item.update', (v) => ({
      itemId: item.id,
      expectedVersion: v,
      changes: { criteria: list },
    }));
    if (!result.ok) {
      setError(
        result.error.code === 'version_conflict'
          ? 'The criteria were changed by someone else. The latest list is shown; try again.'
          : errorText(result.error),
      );
      return false;
    }
    after?.();
    return true;
  };
  const asList = (list: readonly Criterion[]): { id: string; text: string }[] =>
    list.map((c) => ({ id: c.id, text: c.text }));

  const toggle = async (c: Criterion): Promise<void> => {
    if (commands.busy) return;
    setError(undefined);
    const result = await commands.run('item.toggleCriterion', (v) => ({
      itemId: item.id,
      expectedVersion: v,
      criterionId: c.id,
      done: !c.done,
    }));
    if (!result.ok) {
      setError(
        result.error.code === 'version_conflict'
          ? 'The item was changed by someone else. The latest list is shown; try again.'
          : errorText(result.error),
      );
    }
  };

  const move = (index: number, by: -1 | 1): void => {
    if (commands.busy) return;
    const list = asList(items);
    const [moved] = list.splice(index, 1);
    if (!moved) return;
    list.splice(index + by, 0, moved);
    const id = items[index]?.id ?? '';
    void send(list, () => (focusAfter.current = `${id}:${by === -1 ? 'up' : 'down'}`));
  };

  const remove = (index: number): void => {
    if (commands.busy) return;
    const list = asList(items).filter((_, i) => i !== index);
    void send(list, () => addInput.current?.focus());
  };

  const saveEdit = (c: Criterion): void => {
    if (commands.busy) return;
    const text = editText.trim();
    if (text === c.text) {
      setEditing(undefined);
      return;
    }
    if (text === '') {
      setError('A criterion cannot be empty.');
      return;
    }
    const list = asList(items).map((x) => (x.id === c.id ? { id: x.id, text } : x));
    void send(list, () => setEditing(undefined));
  };

  const add = (): void => {
    if (commands.busy) return;
    const text = newText.trim();
    if (text === '') {
      setError('Write the criterion first.');
      return;
    }
    if (items.length >= MAX_CRITERIA) {
      setError(`An item has at most ${MAX_CRITERIA} criteria.`);
      return;
    }
    void send([...asList(items), { text }], () => setNewText(''));
  };

  return (
    <section aria-labelledby={headingId} className="item-section" ref={root}>
      <h3 id={headingId}>
        Acceptance criteria{' '}
        <span className="item-count">
          ({item.criteria.done} of {item.criteria.total} done)
        </span>
      </h3>
      {error ? (
        <p className="form-error" role="alert">
          {error}
        </p>
      ) : null}
      {items.length === 0 ? <p>No criteria yet.</p> : null}
      <ul className="criteria-list" aria-busy={commands.busy}>
        {items.map((c, index) => (
          <li key={c.id}>
            {editing === c.id && !readOnly ? (
              <>
                <input
                  type="text"
                  aria-label={`Edit criterion: ${c.text}`}
                  value={editText}
                  ref={editInput}
                  onChange={(e) => setEditText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      saveEdit(c);
                    } else if (e.key === 'Escape') {
                      e.stopPropagation();
                      e.preventDefault();
                      setEditing(undefined);
                    }
                  }}
                />
                <button type="button" onClick={() => saveEdit(c)}>
                  Save
                </button>
                <button type="button" onClick={() => setEditing(undefined)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <label>
                  <input
                    type="checkbox"
                    checked={c.done}
                    disabled={readOnly}
                    onChange={() => void toggle(c)}
                  />{' '}
                  {c.text}
                </label>
                {readOnly ? null : (
                  <span className="criteria-actions">
                    <button
                      type="button"
                      aria-label={`Edit ${c.text}`}
                      onClick={() => {
                        setEditing(c.id);
                        setEditText(c.text);
                      }}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      aria-label={`Move up ${c.text}`}
                      data-focus={`${c.id}:up`}
                      disabled={index === 0}
                      onClick={() => move(index, -1)}
                    >
                      Up
                    </button>
                    <button
                      type="button"
                      aria-label={`Move down ${c.text}`}
                      data-focus={`${c.id}:down`}
                      disabled={index === items.length - 1}
                      onClick={() => move(index, 1)}
                    >
                      Down
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${c.text}`}
                      onClick={() => remove(index)}
                    >
                      Remove
                    </button>
                  </span>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {readOnly ? null : (
        <div className="criteria-add">
          <label htmlFor={`${headingId}-new`}>New criterion</label>
          <input
            id={`${headingId}-new`}
            ref={addInput}
            type="text"
            value={newText}
            onChange={(e) => setNewText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                add();
              }
            }}
          />
          <button type="button" onClick={add}>
            Add criterion
          </button>
        </div>
      )}
    </section>
  );
}
