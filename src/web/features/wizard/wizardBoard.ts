const STORED = 'anson.wizardBoard';

interface Stored {
  userId: string;
  key: string;
}

/** The board made in step 3, kept for this tab so step 4 invites to it after a reload. */
export function readWizardBoard(userId: string | undefined): string | undefined {
  try {
    const raw = window.sessionStorage.getItem(STORED);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as Partial<Stored> | null;
    return typeof value?.userId === 'string' &&
      value.userId === userId &&
      typeof value.key === 'string'
      ? value.key
      : undefined;
  } catch {
    return undefined;
  }
}

export function writeWizardBoard(userId: string, key: string): void {
  try {
    window.sessionStorage.setItem(STORED, JSON.stringify({ userId, key }));
  } catch {
    // Storage can be blocked; resume then falls back to the only or first board.
  }
}

/** Forgets the remembered board: the wizard has finished, or the person signed out. */
export function clearWizardBoard(): void {
  try {
    window.sessionStorage.removeItem(STORED);
  } catch {
    // Storage can be blocked; nothing was stored then.
  }
}

/** The board to invite to: the one made in step 3 if it is still listed, else the only board, else the first. */
export function pickWizardBoard(
  boards: ReadonlyArray<{ key: string; archived: boolean }>,
  saved: string | undefined,
): string | undefined {
  const open = boards.filter((b) => !b.archived);
  return open.find((b) => b.key === saved)?.key ?? open[0]?.key;
}
