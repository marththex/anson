import type { StatusGroupName } from '../../shared/commands/common.js';

/** The metric-relevant state of an item after a change (design 4.4): every item event carries it
 * as `payload.snap`, so metrics never replay patches. */
export interface ItemSnap {
  group: StatusGroupName | null;
  points: number | null;
  sprintId: string | null;
  archived: boolean;
  columnId: string | null;
  [key: string]: unknown;
}

export interface SnapSource {
  /** Status group of the item's column. */
  group: StatusGroupName | null;
  /** `numeric` as text from `points::text`, a number, or null. */
  points: string | number | null;
  sprintId: string | null;
  archived: boolean;
  columnId: string | null;
}

/** Builds `payload.snap` from the item's state after the change. */
export function itemSnap(s: SnapSource): ItemSnap {
  return {
    group: s.group,
    points: s.points === null ? null : Number(s.points),
    sprintId: s.sprintId,
    archived: s.archived,
    columnId: s.columnId,
  };
}
