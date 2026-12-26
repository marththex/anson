/** Opens the ⌘K palette. The top bar box dispatches it on `window`; the palette listens. */
export const OPEN_PALETTE_EVENT = 'anson:open-palette';

/** What "Ask Anson" leaves in the location state for Home, which sends it as a chat message. */
export interface AskAnsonState {
  askAnson: { text: string; id: number };
}

export function readAskAnson(state: unknown): AskAnsonState['askAnson'] | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const v = (state as { askAnson?: unknown }).askAnson;
  if (typeof v !== 'object' || v === null) return undefined;
  const { text, id } = v as { text?: unknown; id?: unknown };
  return typeof text === 'string' && typeof id === 'number' ? { text, id } : undefined;
}
