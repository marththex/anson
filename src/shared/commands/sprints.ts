import { z } from 'zod';
import { DateOnly, Id, Ver, hasAnyKey, multilineText, trimmedText } from './common.js';

/** A sprint date stays in this range of years, so date maths never leaves four-digit years. */
export const SPRINT_MIN_YEAR = 2000;
export const SPRINT_MAX_YEAR = 2999;
/** The longest explicit sprint, counting the first and the last day. Board sprint lengths are 7 to
 * 28 days; 90 leaves room for a long one-off sprint and keeps working-day counts small. */
export const MAX_SPRINT_SPAN_DAYS = 90;

/** A real calendar date in 2000 to 2999. */
export const SprintDate = DateOnly.refine(
  (v) => Number(v.slice(0, 4)) >= SPRINT_MIN_YEAR && Number(v.slice(0, 4)) <= SPRINT_MAX_YEAR,
  { message: `year must be ${SPRINT_MIN_YEAR} to ${SPRINT_MAX_YEAR}` },
);

const SprintName = trimmedText(100);
const Goal = multilineText(300);
const Notes = multilineText(20000);

/** `name` defaults to "Sprint N" and `endDate` to the start plus the board's sprint length, ending
 * on a working day (REQ-SPR-01#1); both are filled by `sprint.create`, which reads the board. */
export const sprintCreateInput = z.strictObject({
  name: SprintName.optional(),
  goal: Goal.optional(),
  startDate: SprintDate,
  endDate: SprintDate.optional(),
});
export type SprintCreateInput = z.infer<typeof sprintCreateInput>;

export const sprintUpdateInput = z
  .strictObject({
    sprintId: Id,
    expectedVersion: Ver,
    name: SprintName.optional(),
    goal: Goal.optional(),
    startDate: SprintDate.optional(),
    endDate: SprintDate.optional(),
    notes: Notes.optional(),
  })
  .refine(
    (v) =>
      hasAnyKey({
        name: v.name,
        goal: v.goal,
        startDate: v.startDate,
        endDate: v.endDate,
        notes: v.notes,
      }),
    { message: 'at least one change is required' },
  );
export type SprintUpdateInput = z.infer<typeof sprintUpdateInput>;

export const sprintStartInput = z.strictObject({
  sprintId: Id,
  expectedVersion: Ver,
  allowEmpty: z.boolean().optional(),
});
export type SprintStartInput = z.infer<typeof sprintStartInput>;

export const CarryOverTarget = z.union([z.enum(['next_sprint', 'backlog']), Id]);
export const DefaultCarryOver = z.enum(['next_sprint', 'backlog']);

export const sprintCompleteInput = z.strictObject({
  sprintId: Id,
  expectedVersion: Ver,
  carryOver: z.array(z.strictObject({ itemId: Id, to: CarryOverTarget })).optional(),
  defaultCarryOver: DefaultCarryOver.optional(),
});
export type SprintCompleteInput = z.infer<typeof sprintCompleteInput>;

export const FOCUS_FACTOR_MIN = 0.1;
export const FOCUS_FACTOR_MAX = 1;
export const DEFAULT_FOCUS_FACTOR = 0.8;

export const sprintSetCapacityInput = z.strictObject({
  sprintId: Id,
  userId: Id,
  daysOff: z
    .number()
    .min(0)
    .max(31)
    .refine((n) => Number.isInteger(n * 2), { message: 'must be a multiple of 0.5' }),
  focusFactor: z
    .number()
    .min(FOCUS_FACTOR_MIN)
    .max(FOCUS_FACTOR_MAX)
    .refine((n) => Number.isInteger(Math.round(n * 1000) / 10), {
      message: 'at most two decimals',
    }),
});
export type SprintSetCapacityInput = z.infer<typeof sprintSetCapacityInput>;
