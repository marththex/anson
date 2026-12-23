import { useState } from 'react';

export interface ServerDraft {
  value: string;
  setValue: (next: string) => void;
  /** The person's text differs from the server's value (by the comparator). */
  dirty: boolean;
  /** The server's value moved while the person's text was kept: show the latest next to it. */
  stale: boolean;
  server: string;
}

interface State {
  value: string;
  /** The server value the draft started from. */
  base: string;
}

/** Equal after trimming edge whitespace. */
export function sameText(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** Equal when both parse to the same finite number (`1.0` and `1`). */
export function sameNumber(a: string, b: string): boolean {
  const x = Number(a);
  const y = Number(b);
  return a.trim() !== '' && b.trim() !== '' && Number.isFinite(x) && Number.isFinite(y) && x === y;
}

/**
 * A field draft over a server value. When the server value changes and the person has not changed
 * the field (or typed what the server now holds, as after their own save), the draft follows it.
 * If the person has typed something else, their text is kept and `stale` is true, so the latest
 * value can be shown beside it. Fields are independent: one field's change never touches another.
 */
export function useServerDraft(
  server: string,
  same: (a: string, b: string) => boolean = sameText,
): ServerDraft {
  const [state, setState] = useState<State>({ value: server, base: server });
  if (state.base !== server && (same(state.value, state.base) || same(state.value, server))) {
    setState({ value: server, base: server });
  }
  const dirty = !same(state.value, server);
  return {
    value: state.value,
    setValue: (next) => setState((current) => ({ ...current, value: next })),
    dirty,
    stale: state.base !== server && dirty,
    server,
  };
}
