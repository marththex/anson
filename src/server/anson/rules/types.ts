import type { IncomingBlocker } from '../../domain/rules.js';
import type { ItemTypeName, StatusGroupName } from '../../../shared/index.js';

/** What the rules know of a board: its calendar and the stale threshold. */
export interface RuleBoard {
  /** IANA zone. Weekdays, "today" and the stale cutoff are read in this zone. */
  timeZone: string;
  /** ISO weekdays (1 Monday to 7 Sunday). */
  workingDays: readonly number[];
  staleDays: number;
}

/** A column by id. Names are never read by a rule: a rename changes no finding. */
export interface RuleColumn {
  id: string;
  statusGroup: StatusGroupName;
  wipLimit: number | null;
  archived: boolean;
}

export interface RuleItem {
  id: string;
  type: ItemTypeName;
  /** The column the item is in now. Status is the column's group, looked up by id. */
  columnId: string;
  points: number | null;
  blockedReason: string | null;
  /** Open incoming `blocks` links, as `isBlocked` takes them. */
  blockers: readonly IncomingBlocker[];
  sprintId: string | null;
  archived: boolean;
  createdAt: Date;
}

/** One event on an item (any type: a move, an edit, a comment). Only the time counts. */
export interface RuleEvent {
  itemId: string;
  at: Date;
}

export interface RuleSprint {
  id: string;
  state: 'planned' | 'active' | 'completed';
  /** `YYYY-MM-DD`, plain dates in the board's zone. */
  startDate: string;
  endDate: string;
}

export interface RuleState {
  board: RuleBoard;
  columns: readonly RuleColumn[];
  items: readonly RuleItem[];
  events: readonly RuleEvent[];
  sprints: readonly RuleSprint[];
}

export type FindingKind = 'stale_item' | 'wip_breach' | 'missing_estimate' | 'blocked_item';

/** Ids, enums, counts and flags only: no title, name or free text ever enters a finding. */
export type FindingDetail = string | number | boolean | null;

export interface Finding {
  kind: FindingKind;
  /** Item ids the finding is about (a WIP breach lists the items in the column). */
  itemIds: string[];
  /** Same situation, same fingerprint, on every run: notices dedupe on it. */
  fingerprint: string;
  details: Record<string, FindingDetail>;
}
