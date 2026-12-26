/** Query keys. Everything for a board starts with `['board', key]`, so one prefix reaches it all. */
export const queryKeys = {
  /** The board list is scoped by user, so another user never reads it from the cache. */
  boardsAll: ['boards'] as const,
  boards: (userId: string, all: boolean) => ['boards', userId, all ? 'all' : 'mine'] as const,
  boardAll: (key: string) => ['board', key] as const,
  view: (key: string) => ['board', key, 'view'] as const,
  members: (key: string) => ['board', key, 'members'] as const,
  items: (key: string) => ['board', key, 'items'] as const,
  /** Per-column card counts for WIP limits. Outside `items`: only column-changing frames refresh it. */
  wip: (key: string) => ['board', key, 'wip'] as const,
  item: (key: string, itemKey: string) => ['board', key, 'item', itemKey] as const,
  itemDetails: (key: string) => ['board', key, 'item'] as const,
  history: (key: string) => ['board', key, 'history'] as const,
  sprints: (key: string) => ['board', key, 'sprints'] as const,
  events: (key: string) => ['board', key, 'events'] as const,
  /** Anson's reads (prompts, status, threads): refreshed by pause, mode and budget changes. */
  anson: (key: string) => ['board', key, 'anson'] as const,
  /** The right panel (Needs you, What Anson did, suggestions): refreshed by most board events. */
  panel: (key: string) => ['board', key, 'panel'] as const,
  retro: (key: string) => ['board', key, 'retro'] as const,
};
