/**
 * The compact rows and cut text of the read tools (design 7.4, 7.8, REQ-TOOL-02, REQ-TOOL-05).
 *
 * - **Rows.** An item is `{key,title,type,group,points,assignee,sprint,version}`: the fields the
 *   model needs to pick the next call, precomputed by code (the group is the column's status group,
 *   the sprint is its number), nothing it has to work out.
 * - **Text.** Everything a person wrote (a title, a name, a description, a comment, a goal, a
 *   reason) leaves here as `UserText` with its source, so serializing the result wraps it in
 *   `<untrusted>`; this module never returns such a text as a plain string. Every text is cut
 *   here, by `cutUnits` (never inside a surrogate pair), so a result's size does not depend on
 *   what people wrote and `shapeResult` rarely has to cut it again.
 */
import type { ItemSummary } from '../../domain/queries.js';
import { cutUnits } from '../text-cut.js';
import { userText } from './exec.js';
import type { UserText } from './exec.js';

/** The longest text of each kind that a result carries (UTF-16 units). */
export const CUT = {
  title: 160,
  name: 60,
  goal: 200,
  description: 1_200,
  criterion: 120,
  comment: 300,
  reason: 200,
  notes: 300,
  value: 160,
} as const;

/** A text of a person with its source, cut to `max`. */
export function text(source: string, value: string, max: number): UserText {
  return userText(source, cutUnits(value, max));
}

/** Like `text`, and null for a missing value. */
export function textOrNull(source: string, value: string | null, max: number): UserText | null {
  return value === null ? null : text(source, value, max);
}

/** True when `text` is longer than `max`, so a result can say that it was cut. */
export const isCut = (value: string, max: number): boolean => value.length > max;

/**
 * A value of a history entry (before or after of a field): a string is wrapped and cut, a number,
 * boolean or null stays, anything else (a list of labels or criteria, an object) is its JSON text,
 * wrapped and cut.
 */
export function compactValue(source: string, value: unknown): UserText | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return Number.isFinite(value) || typeof value === 'boolean' ? value : null;
  }
  if (typeof value === 'string') return text(source, value, CUT.value);
  let json: string;
  try {
    json = JSON.stringify(value) ?? '';
  } catch {
    json = '';
  }
  return text(source, json, CUT.value);
}

export interface CompactItemRow {
  key: string;
  title: UserText;
  type: string;
  group: string;
  points: number | null;
  assignee: UserText | null;
  /** The sprint's number, null for the backlog. */
  sprint: number | null;
  version: number;
}

/** One item as a compact row; `sprints` maps a sprint id to its number. */
export function compactRow(
  item: ItemSummary,
  sprints: ReadonlyMap<string, number>,
): CompactItemRow {
  return {
    key: item.key,
    title: text(`item:${item.key}:title`, item.title, CUT.title),
    type: item.type,
    group: item.statusGroup,
    points: item.points,
    assignee:
      item.assignee === null
        ? null
        : text(`item:${item.key}:assignee`, item.assignee.displayName, CUT.name),
    sprint: item.sprintId === null ? null : (sprints.get(item.sprintId) ?? null),
    version: item.version,
  };
}
