import { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ITEM_TYPES } from '../../../shared/index.js';

export interface AddItemFormProps {
  /** Names the form: the section it adds to ("Sprint 5", "Backlog"). */
  sectionName: string;
  /** Resolves to the failure text, or undefined when the item was added. */
  onAdd: (type: string, title: string) => Promise<string | undefined>;
}

/** The "Add item" form at the end of a section. It keeps focus in the title for the next item. */
export function AddItemForm({ sectionName, onAdd }: AddItemFormProps): ReactNode {
  const [type, setType] = useState('story');
  const [title, setTitle] = useState('');
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  return (
    <form
      className="add-item"
      aria-label={`Add item to ${sectionName}`}
      onSubmit={(event) => {
        event.preventDefault();
        const text = title.trim();
        if (text === '') {
          setProblem('Enter a title for the item.');
          input.current?.focus();
          return;
        }
        setProblem(undefined);
        setAdding(true);
        void onAdd(type, text).then((failure) => {
          setAdding(false);
          if (failure === undefined) setTitle('');
          else setProblem(failure);
          input.current?.focus();
        });
      }}
    >
      <label>
        Type
        <select value={type} onChange={(e) => setType(e.target.value)}>
          {ITEM_TYPES.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </label>
      <label>
        Title
        <input
          ref={input}
          type="text"
          value={title}
          maxLength={200}
          aria-invalid={problem !== undefined}
          aria-describedby={problem ? `${id}-problem` : undefined}
          onChange={(e) => setTitle(e.target.value)}
        />
      </label>
      <button type="submit" disabled={adding} aria-label={`Add item to ${sectionName}`}>
        Add item
      </button>
      {problem ? (
        <p id={`${id}-problem`} role="alert" className="notice-error">
          {problem}
        </p>
      ) : null}
    </form>
  );
}
