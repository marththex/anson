import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router';
import { ITEM_TYPES, PRIORITIES } from '../../../shared/index.js';
import {
  MAX_QUERY_LENGTH,
  hasBacklogFilters,
  isEpicKey,
  readBacklogFilters,
  withBacklogFilter,
} from './backlogFilters.js';
import type { FilterParam } from './backlogFilters.js';

export const DEFAULT_DEBOUNCE_MS = 300;

export interface FilterOptions {
  /** How long typing waits before it reaches the URL and the lists. */
  debounceMs?: number;
  members: readonly { id: string; name: string }[];
  sprints: readonly { id: string; name: string }[];
}

/** A select whose current value may be a list from a shared URL ("bug,story"): show it too. */
function Choice({
  label,
  value,
  options,
  anyLabel,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly { value: string; text: string }[];
  anyLabel: string;
  onChange: (value: string) => void;
}): ReactNode {
  const known = value === '' || options.some((o) => o.value === value);
  return (
    <label>
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{anyLabel}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.text}
          </option>
        ))}
        {known ? null : <option value={value}>{value}</option>}
      </select>
    </label>
  );
}

/**
 * A text filter that keeps what is typed in the field and writes it to the URL after a pause, so
 * each keystroke does not reload every section. A change of the URL from outside (Clear filters,
 * the back button) replaces the text.
 */
function TextFilter({
  label,
  type,
  value,
  placeholder,
  maxLength,
  debounceMs,
  hint,
  onCommit,
}: {
  label: string;
  type: 'search' | 'text';
  value: string;
  placeholder: string;
  maxLength?: number;
  debounceMs: number;
  hint?: string | undefined;
  onCommit: (value: string) => void;
}): ReactNode {
  const [text, setText] = useState(value);
  const written = useRef(value);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hintId = useId();
  useEffect(() => {
    if (value !== written.current) {
      // The URL changed from outside (back button): a pending keystroke must not undo it.
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
      written.current = value;
      setText(value);
    }
  }, [value]);
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );
  return (
    <div className="filter-field">
      <label>
        {label}
        <input
          type={type}
          value={text}
          placeholder={placeholder}
          {...(maxLength === undefined ? {} : { maxLength })}
          aria-describedby={hint ? hintId : undefined}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            if (timer.current !== undefined) clearTimeout(timer.current);
            timer.current = setTimeout(() => {
              timer.current = undefined;
              written.current = next;
              onCommit(next);
            }, debounceMs);
          }}
        />
      </label>
      {hint ? (
        <span id={hintId} className="filter-hint">
          {hint}
        </span>
      ) : null}
    </div>
  );
}

/** The Backlog filters (REQ-ITM-10). Every change writes the URL query string. */
export function FilterBar({
  members,
  sprints,
  debounceMs = DEFAULT_DEBOUNCE_MS,
}: FilterOptions): ReactNode {
  const [params, setParams] = useSearchParams();
  const filters = readBacklogFilters(params);
  // Bumped by Clear filters: remounts the text fields, dropping any pending debounce.
  const [reset, setReset] = useState(0);
  const form = useRef<HTMLFormElement>(null);
  // Clear filters removes its own button and remounts the fields: focus lands in Search.
  useEffect(() => {
    if (reset > 0) form.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  }, [reset]);
  const set = (name: FilterParam, value: string): void =>
    setParams((current) => withBacklogFilter(current, name, value), { replace: true });
  const plain = (values: readonly string[]): { value: string; text: string }[] =>
    values.map((v) => ({ value: v, text: v }));
  return (
    <form
      ref={form}
      className="board-filters"
      aria-label="Filter items"
      onSubmit={(event) => event.preventDefault()}
    >
      <TextFilter
        key={`q-${reset}`}
        label="Search"
        type="search"
        value={filters.q}
        placeholder="Text or key, e.g. ans-1"
        maxLength={MAX_QUERY_LENGTH}
        debounceMs={debounceMs}
        onCommit={(v) => set('q', v)}
      />
      <Choice
        label="Type"
        value={filters.type}
        anyLabel="Any"
        options={plain(ITEM_TYPES)}
        onChange={(v) => set('type', v)}
      />
      <Choice
        label="Priority"
        value={filters.priority}
        anyLabel="Any"
        options={plain(PRIORITIES)}
        onChange={(v) => set('priority', v)}
      />
      <Choice
        label="Assignee"
        value={filters.assignee}
        anyLabel="Anyone"
        options={[
          { value: 'me', text: 'Me' },
          { value: 'none', text: 'Unassigned' },
          ...members.map((m) => ({ value: m.id, text: m.name })),
        ]}
        onChange={(v) => set('assignee', v)}
      />
      <TextFilter
        key={`label-${reset}`}
        label="Label"
        type="text"
        value={filters.label}
        placeholder="One or more, comma separated"
        debounceMs={debounceMs}
        onCommit={(v) => set('label', v)}
      />
      <Choice
        label="Sprint"
        value={filters.sprint}
        anyLabel="All sections"
        options={[
          { value: 'none', text: 'Backlog' },
          { value: 'active', text: 'Active sprint' },
          ...sprints.map((s) => ({ value: s.id, text: s.name })),
        ]}
        onChange={(v) => set('sprint', v)}
      />
      <TextFilter
        key={`epic-${reset}`}
        label="Epic"
        type="text"
        value={filters.epic}
        placeholder="Epic key, e.g. ANS-3"
        debounceMs={debounceMs}
        hint={
          filters.epic.trim() !== '' && !isEpicKey(filters.epic)
            ? 'Enter a full epic key such as ANS-3.'
            : undefined
        }
        onCommit={(v) => set('epic', v)}
      />
      <label>
        <input
          type="checkbox"
          checked={filters.blocked}
          onChange={(e) => set('blocked', e.target.checked ? 'true' : '')}
        />{' '}
        Blocked only
      </label>
      <label>
        Show archived
        <select value={filters.archived} onChange={(e) => set('archived', e.target.value)}>
          <option value="">No</option>
          <option value="true">Yes, with the others</option>
          <option value="only">Only archived</option>
        </select>
      </label>
      {hasBacklogFilters(filters) ? (
        <button
          type="button"
          onClick={() => {
            setReset((n) => n + 1);
            setParams(new URLSearchParams(), { replace: true });
          }}
        >
          Clear filters
        </button>
      ) : null}
    </form>
  );
}
