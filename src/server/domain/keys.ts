/** Item keys (REQ-ITM-01): the board key, a dash and the item number. Pure, no I/O. */

const ITEM_KEY = /^([A-Z][A-Z0-9]{1,5})-([1-9][0-9]*)$/;

/** `ANS` and 12 give `ANS-12`. The number comes from `board_state.next_item_number`. */
export function itemKey(boardKey: string, number: number): string {
  if (!Number.isInteger(number) || number < 1) throw new Error(`Invalid item number: ${number}`);
  return `${boardKey}-${number}`;
}

export interface ParsedItemKey {
  boardKey: string;
  number: number;
}

/** Splits a key, or returns null when it does not look like one. Case-sensitive: callers
 * upper-case user input first. */
export function parseItemKey(key: string): ParsedItemKey | null {
  const m = ITEM_KEY.exec(key);
  if (m === null) return null;
  return { boardKey: m[1] as string, number: Number(m[2]) };
}
