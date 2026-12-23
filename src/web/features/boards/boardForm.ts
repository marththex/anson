import {
  BOARD_KEY_PATTERN,
  DEFAULT_BOARD_COLUMNS,
  DEFAULT_BOARD_SETTINGS,
  DENIED_TIMEZONES,
  SPRINT_LENGTHS,
} from '../../../shared/commands/boards.js';
import type { BoardCreateInput } from '../../../shared/commands/boards.js';
import type { StatusGroupName } from '../../../shared/commands/common.js';
import type { AutonomyMode } from '../../../shared/autonomy.js';
import type { FieldProblem } from '../../components/FormParts.js';

export const MIN_COLUMNS = 2;
export const MAX_COLUMNS = 20;

export const WEEKDAYS = [
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
  { value: 7, label: 'Sunday' },
] as const;

export const STATUS_GROUP_OPTIONS: ReadonlyArray<{ value: StatusGroupName; label: string }> = [
  { value: 'todo', label: 'To Do' },
  { value: 'in_progress', label: 'In Progress' },
  { value: 'review', label: 'Review' },
  { value: 'done', label: 'Done' },
  { value: 'parking_lot', label: 'Parking Lot' },
];

export const SPRINT_LENGTH_LABELS: Record<number, string> = {
  7: '1 week (7 days)',
  14: '2 weeks (14 days)',
  21: '3 weeks (21 days)',
  28: '4 weeks (28 days)',
};

const FALLBACK_ZONES = [
  'UTC',
  'America/Los_Angeles',
  'America/Denver',
  'America/Chicago',
  'America/New_York',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Berlin',
  'Africa/Johannesburg',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
  'Asia/Tokyo',
  'Australia/Sydney',
  'Pacific/Auckland',
];

/** Zone names for the picker: the runtime's list (UTC added) minus the names the server denies. */
export function timeZoneList(): string[] {
  let names: string[] = [];
  try {
    names = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  } catch {
    names = [];
  }
  const all = names.length > 0 ? ['UTC', ...names.filter((n) => n !== 'UTC')] : FALLBACK_ZONES;
  return all.filter((n) => !DENIED_TIMEZONES.has(n));
}

/** The browser's zone when it is in the list, else UTC. */
export function defaultTimeZone(zones: readonly string[]): string {
  try {
    const own = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (own !== undefined && zones.includes(own)) return own;
  } catch {
    // Fall through to UTC.
  }
  return 'UTC';
}

/** A key suggestion from a name: initials of several words, else the first letters. */
export function suggestKey(name: string): string {
  const words = name.toUpperCase().match(/[A-Z0-9]+/g) ?? [];
  if (words.length === 0) return '';
  const raw = words.length === 1 ? (words[0] ?? '') : words.map((w) => w.slice(0, 1)).join('');
  const key = raw.slice(0, words.length === 1 ? 4 : 6);
  return /^[A-Z]/.test(key) ? key : '';
}

export function cleanKey(value: string): string {
  return value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
}

export interface ColumnDraft {
  id: number;
  name: string;
  statusGroup: StatusGroupName;
  wipLimit: string;
}

export interface BoardDraft {
  name: string;
  key: string;
  keyTouched: boolean;
  timezone: string;
  workingDays: number[];
  sprintLengthDays: number;
  sprintStartDow: number;
  columns: ColumnDraft[];
  nextColumnId: number;
  autonomyMode: AutonomyMode;
}

export function initialDraft(timezone: string): BoardDraft {
  const columns = DEFAULT_BOARD_COLUMNS.map((c, index) => ({
    id: index,
    name: c.name,
    statusGroup: c.statusGroup,
    wipLimit: c.wipLimit === undefined ? '' : String(c.wipLimit),
  }));
  return {
    name: '',
    key: '',
    keyTouched: false,
    timezone,
    workingDays: [...DEFAULT_BOARD_SETTINGS.workingDays],
    sprintLengthDays: DEFAULT_BOARD_SETTINGS.sprintLengthDays,
    sprintStartDow: DEFAULT_BOARD_SETTINGS.sprintStartDow,
    columns,
    nextColumnId: columns.length,
    autonomyMode: DEFAULT_BOARD_SETTINGS.autonomyMode,
  };
}

export const fieldNames = {
  name: 'name',
  key: 'key',
  timezone: 'timezone',
  workingDays: 'workingDays',
  sprintLengthDays: 'sprintLengthDays',
  sprintStartDow: 'sprintStartDow',
  columns: 'columns',
  autonomyMode: 'autonomyMode',
  columnName: (index: number) => `column-${index}-name`,
  columnGroup: (index: number) => `column-${index}-group`,
  columnWip: (index: number) => `column-${index}-wip`,
};

export const KEY_MESSAGE = 'Use 2 to 6 capital letters or digits, starting with a letter.';
export const KEY_TAKEN_MESSAGE =
  'That key is already used by another board. Choose a different key.';

/**
 * Checks a draft the way the server will, in field order (so the first problem is the first field
 * on the page). The server stays the authority; this only avoids a round trip.
 */
export function validateDraft(draft: BoardDraft, zones: readonly string[]): FieldProblem[] {
  const problems: FieldProblem[] = [];
  const name = draft.name.trim();
  if (name === '' || [...name].length > 100) {
    problems.push({
      name: fieldNames.name,
      message: 'Enter a board name of up to 100 characters.',
    });
  }
  if (!BOARD_KEY_PATTERN.test(draft.key)) {
    problems.push({ name: fieldNames.key, message: KEY_MESSAGE });
  }
  if (!zones.includes(draft.timezone)) {
    problems.push({ name: fieldNames.timezone, message: 'Choose a time zone from the list.' });
  }
  if (draft.workingDays.length === 0) {
    problems.push({ name: fieldNames.workingDays, message: 'Choose at least one working day.' });
  }
  if (!(SPRINT_LENGTHS as readonly number[]).includes(draft.sprintLengthDays)) {
    problems.push({
      name: fieldNames.sprintLengthDays,
      message: 'Choose a sprint length of 7, 14, 21 or 28 days.',
    });
  }
  draft.columns.forEach((column, index) => {
    const columnName = column.name.trim();
    if (columnName === '' || [...columnName].length > 60) {
      problems.push({
        name: fieldNames.columnName(index),
        message: `Column ${index + 1}: enter a name of up to 60 characters.`,
      });
    }
    const wip = column.wipLimit.trim();
    if (wip !== '' && !(/^\d{1,3}$/.test(wip) && Number(wip) >= 1)) {
      problems.push({
        name: fieldNames.columnWip(index),
        message: `Column ${index + 1}: the WIP limit must be a whole number from 1 to 999, or empty.`,
      });
    }
  });
  const count = draft.columns.length;
  if (count < MIN_COLUMNS || count > MAX_COLUMNS) {
    problems.push({
      name: fieldNames.columns,
      message: `A board needs ${MIN_COLUMNS} to ${MAX_COLUMNS} columns.`,
    });
  } else if (!draft.columns.some((c) => c.statusGroup === 'todo')) {
    problems.push({ name: fieldNames.columns, message: 'Add at least one To Do column.' });
  } else if (!draft.columns.some((c) => c.statusGroup === 'done')) {
    problems.push({ name: fieldNames.columns, message: 'Add at least one Done column.' });
  }
  return problems;
}

/** The `board.create` input for a draft that passed `validateDraft`. */
export function toInput(draft: BoardDraft): BoardCreateInput {
  return {
    name: draft.name.trim(),
    key: draft.key,
    timezone: draft.timezone,
    workingDays: [...draft.workingDays].sort((a, b) => a - b),
    sprintLengthDays: draft.sprintLengthDays as BoardCreateInput['sprintLengthDays'],
    sprintStartDow: draft.sprintStartDow,
    columns: draft.columns.map((c) => {
      const wip = c.wipLimit.trim();
      return {
        name: c.name.trim(),
        statusGroup: c.statusGroup,
        ...(wip === '' ? {} : { wipLimit: Number(wip) }),
      };
    }),
    autonomyMode: draft.autonomyMode,
  };
}

const TOP_LEVEL = new Set([
  'name',
  'key',
  'timezone',
  'workingDays',
  'sprintLengthDays',
  'sprintStartDow',
  'columns',
  'autonomyMode',
]);

const LABELS: Record<string, string> = {
  name: 'Name',
  key: 'Key',
  timezone: 'Time zone',
  workingDays: 'Working days',
  sprintLengthDays: 'Sprint length',
  sprintStartDow: 'Sprint start day',
  columns: 'Columns',
  autonomyMode: 'Autonomy',
};

function sentence(label: string, message: string): string {
  const text = message.trim().replace(/\.$/, '');
  return `${label}: ${text.charAt(0).toLowerCase()}${text.slice(1)}.`;
}

/** Maps the server's `fields` paths (`columns.2.wipLimit`) to form field names. */
export function serverProblems(
  fields: ReadonlyArray<{ path: string; message: string }>,
  columnCount: number,
): FieldProblem[] {
  const out: FieldProblem[] = [];
  for (const item of fields) {
    const [head = '', second, third] = item.path.split('.');
    let name: string | undefined;
    let message = '';
    if (head === 'columns' && second !== undefined && /^\d+$/.test(second)) {
      const index = Number(second);
      if (index < columnCount) {
        const target =
          third === 'wipLimit'
            ? fieldNames.columnWip(index)
            : third === 'statusGroup'
              ? fieldNames.columnGroup(index)
              : fieldNames.columnName(index);
        name = target;
        message = sentence(`Column ${index + 1}`, item.message);
      }
    } else if (TOP_LEVEL.has(head)) {
      name = head;
      message = sentence(LABELS[head] ?? head, item.message);
    }
    if (name !== undefined && !out.some((p) => p.name === name)) out.push({ name, message });
  }
  return out;
}
