import { z } from 'zod';
import { BoardRole, Id, StatusGroup, Ver, hasAnyKey } from './common.js';

export const BOARD_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,5}$/;
export const SPRINT_LENGTHS = [7, 14, 21, 28] as const;
export const AUTONOMY_MODES = ['autopilot', 'supervised'] as const;

const BoardName = z.string().min(1).max(100);
const BoardKey = z.string().regex(BOARD_KEY_PATTERN);
const ColumnName = z.string().min(1).max(60);
const WipLimit = z.int().min(1).max(999);

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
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
