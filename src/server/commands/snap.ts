import type { StatusGroupName } from '../../shared/commands/common.js';
import type { EventPayload } from './types.js';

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

/**
 * The `done_at` assignment of every command that changes an item's column (`item.move`,
 * `column.archive`), as one SQL expression: `change` is the result of `doneAtChange(from, to)`
 * (`'set'`, `'clear'` or `'keep'`, bound as text) and `now` the command time, both given as
 * parameter placeholders such as `$4`. Done time is set on entering a Done-group column, cleared on
 * leaving it, and untouched otherwise.
 */
export const doneAtSql = (now: string, change: string): string =>
  `CASE ${change}::text WHEN 'set' THEN ${now}::timestamptz WHEN 'clear' THEN NULL ELSE done_at END`;

/** A place in the board's order by neighbour, the shape of `Position`: the item sits right after
 * `afterItemId`, or (when it is first) right before `beforeItemId`. Ids only. */
export type RankAnchor = { afterItemId: string } | { beforeItemId: string };

export interface MovedPayloadSource {
  fromColumnId: string;
  to: { columnId: string; group: StatusGroupName };
  item: { points: string | number | null; sprintId: string | null; archived: boolean };
  /** Only when the move also changed the rank (`item.move` with a position). The anchors name
   * the place before and after by neighbour, so an undo can restore the position after a rebalance
   * renumbered the keys. */
  rank?: { before: string; after: string; beforeAnchor: RankAnchor; afterAnchor: RankAnchor };
  extra?: Record<string, unknown>;
}

/**
 * The payload of an `item.moved` event, one shape for `item.move` and `column.archive`: `before`
 * and `after` hold the column (plus the rank when the move changed it, which undo restores), and
 * `snap` is the item's state in the target column (design 4.4).
 */
export function itemMovedPayload(s: MovedPayloadSource): EventPayload {
  return {
    before: {
      columnId: s.fromColumnId,
      ...(s.rank === undefined ? {} : { rank: s.rank.before, ...s.rank.beforeAnchor }),
    },
    after: {
      columnId: s.to.columnId,
      ...(s.rank === undefined ? {} : { rank: s.rank.after, ...s.rank.afterAnchor }),
    },
    snap: itemSnap({
      group: s.to.group,
      points: s.item.points,
      sprintId: s.item.sprintId,
      archived: s.item.archived,
      columnId: s.to.columnId,
    }),
    ...(s.extra === undefined ? {} : { extra: s.extra }),
  };
}
