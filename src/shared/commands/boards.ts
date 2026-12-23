import { z } from 'zod';
import { AUTONOMY_MODES } from '../autonomy.js';
import { BoardRole, Id, StatusGroup, Ver, hasAnyKey, trimmedText } from './common.js';

export const BOARD_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,5}$/;
export const SPRINT_LENGTHS = [7, 14, 21, 28] as const;

const BoardName = trimmedText(100);
const BoardKey = z.string().regex(BOARD_KEY_PATTERN);
const ColumnName = trimmedText(60);
const WipLimit = z.int().min(1).max(999);

/** The canonical zone names of this runtime, plus UTC (which `supportedValuesOf` leaves out). */
const CANONICAL_ZONES: ReadonlySet<string> = new Set([
  'UTC',
  ...(typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : []),
]);
const CANONICAL_ZONES_LOWER: ReadonlySet<string> = new Set(
  [...CANONICAL_ZONES].map((z) => z.toLowerCase()),
);

/**
 * Names `Intl` accepts but that are wrong for a board's time zone, kept here so the form fails
 * fast. The database decides in the end (`board.create`, `board.update` check
 * `pg_timezone_names`): `CET`, `EET`, `MET` and `WET` are also PostgreSQL abbreviations, which
 * `AT TIME ZONE` reads as a fixed offset with no daylight saving, one hour off from `Intl` in
 * summer; `EST`, `MST` and `HST` are abbreviations too; `US/Pacific-New` was dropped from the
 * tz database in 2020 and PostgreSQL does not know it (P2-06 review B-M1).
 */
export const DENIED_TIMEZONES: ReadonlySet<string> = new Set([
  'CET',
  'EET',
  'MET',
  'WET',
  'EST',
  'MST',
  'HST',
  'US/Pacific-New',
]);

/**
 * True for an IANA zone name written the IANA way (`Europe/London`, `America/New_York`, `UTC`, link
 * names such as `US/Eastern`). Rejected on purpose: UTC offsets (`+01:00`, `-0530`), which
 * `Intl` reads as east of Greenwich but PostgreSQL's `AT TIME ZONE` reads as POSIX, west of it;
 * names in the wrong case (`europe/berlin`), which are not canonical; and `DENIED_TIMEZONES`.
 * The `Etc/GMT+5` family is real IANA and kept: its sign is inverted by design (it means UTC-5)
 * in both `Intl` and PostgreSQL, so the two agree (P2-06 review A-L2, B-L2).
 */
export function isValidTimezone(tz: string): boolean {
  if (DENIED_TIMEZONES.has(tz)) return false;
  // Letters first: no offsets, no spaces, no empty segments.
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return false;
  }
  if (CANONICAL_ZONES.has(tz)) return true;
  // A case variant of a canonical name is not written the IANA way.
  if (CANONICAL_ZONES_LOWER.has(tz.toLowerCase())) return false;
  // A link name (`US/Eastern`, `Etc/UTC`, `EST5EDT`): every segment starts upper case, and a name
  // with a slash is not all capitals.
  const segments = tz.split('/');
  return (
    segments.every((s) => /^[A-Z]/.test(s)) && (segments.length === 1 || tz !== tz.toUpperCase())
  );
}
const Timezone = z.string().min(1).max(64).refine(isValidTimezone, {
  message: 'must be a valid IANA time zone',
});

/** ISO weekdays, 1 (Monday) to 7 (Sunday), unique, at least one. */
const WorkingDays = z
  .array(z.int().min(1).max(7))
  .min(1)
  .max(7)
  .refine((d) => new Set(d).size === d.length, { message: 'days must be unique' });
const SprintLength = z.literal([...SPRINT_LENGTHS]);
const StartDow = z.int().min(1).max(7);

export const boardColumnInput = z.strictObject({
  name: ColumnName,
  statusGroup: StatusGroup,
  wipLimit: WipLimit.optional(),
});
export type BoardColumnInput = z.infer<typeof boardColumnInput>;

export const boardCreateInput = z.strictObject({
  name: BoardName,
  key: BoardKey,
  timezone: Timezone,
  workingDays: WorkingDays,
  sprintLengthDays: SprintLength,
  sprintStartDow: StartDow,
  columns: z
    .array(boardColumnInput)
    .min(2)
    .max(20)
    .refine((cols) => cols.some((c) => c.statusGroup === 'todo'), {
      message: 'needs at least one To Do column',
    })
    .refine((cols) => cols.some((c) => c.statusGroup === 'done'), {
      message: 'needs at least one Done column',
    }),
  autonomyMode: z.enum(AUTONOMY_MODES),
});
export type BoardCreateInput = z.infer<typeof boardCreateInput>;

/** The columns a new board starts with (REQ-BRD-01#3): To Do, In Progress (WIP 5), Review (WIP 3),
 * Done. `board.create` takes the columns from its input; the setup wizard and the API fill in
 * these. */
export const DEFAULT_BOARD_COLUMNS: readonly BoardColumnInput[] = [
  { name: 'To Do', statusGroup: 'todo' },
  { name: 'In Progress', statusGroup: 'in_progress', wipLimit: 5 },
  { name: 'Review', statusGroup: 'review', wipLimit: 3 },
  { name: 'Done', statusGroup: 'done' },
];

/** The other `board.create` defaults (REQ-BRD-01#3): Monday to Friday, 14-day sprints starting on
 * Monday, Autopilot. Name, key and time zone have no default. */
export const DEFAULT_BOARD_SETTINGS: Pick<
  BoardCreateInput,
  'workingDays' | 'sprintLengthDays' | 'sprintStartDow' | 'autonomyMode'
> = {
  workingDays: [1, 2, 3, 4, 5],
  sprintLengthDays: 14,
  sprintStartDow: 1,
  autonomyMode: 'autopilot',
};

export const boardUpdateInput = z
  .strictObject({
    expectedVersion: Ver,
    name: BoardName.optional(),
    timezone: Timezone.optional(),
    workingDays: WorkingDays.optional(),
    sprintLengthDays: SprintLength.optional(),
    sprintStartDow: StartDow.optional(),
    staleDays: z.int().min(1).max(365).optional(),
  })
  .refine(
    (v) =>
      hasAnyKey({
        name: v.name,
        timezone: v.timezone,
        workingDays: v.workingDays,
        sprintLengthDays: v.sprintLengthDays,
        sprintStartDow: v.sprintStartDow,
        staleDays: v.staleDays,
      }),
    { message: 'at least one change is required' },
  );
export type BoardUpdateInput = z.infer<typeof boardUpdateInput>;

export const boardArchiveInput = z.strictObject({ expectedVersion: Ver });
export type BoardArchiveInput = z.infer<typeof boardArchiveInput>;
export const boardRestoreInput = boardArchiveInput;
export type BoardRestoreInput = BoardArchiveInput;

export const columnCreateInput = z.strictObject({
  name: ColumnName,
  statusGroup: StatusGroup,
  wipLimit: WipLimit.optional(),
  position: z.int().min(0).max(1000),
});
export type ColumnCreateInput = z.infer<typeof columnCreateInput>;

export const columnUpdateInput = z
  .strictObject({
    columnId: Id,
    expectedVersion: Ver,
    name: ColumnName.optional(),
    wipLimit: WipLimit.nullable().optional(),
  })
  .refine((v) => hasAnyKey({ name: v.name, wipLimit: v.wipLimit }), {
    message: 'at least one change is required',
  });
export type ColumnUpdateInput = z.infer<typeof columnUpdateInput>;

export const columnReorderInput = z.strictObject({
  columnId: Id,
  expectedVersion: Ver,
  position: z.int().min(0).max(1000),
});
export type ColumnReorderInput = z.infer<typeof columnReorderInput>;

export const columnArchiveInput = z.strictObject({
  columnId: Id,
  expectedVersion: Ver,
  moveItemsTo: Id.optional(),
});
export type ColumnArchiveInput = z.infer<typeof columnArchiveInput>;

export const memberAddInput = z.strictObject({ userId: Id, role: BoardRole });
export type MemberAddInput = z.infer<typeof memberAddInput>;
export const memberSetRoleInput = memberAddInput;
export type MemberSetRoleInput = MemberAddInput;
export const memberRemoveInput = z.strictObject({ userId: Id });
export type MemberRemoveInput = z.infer<typeof memberRemoveInput>;
