import { z } from 'zod';
import { commandError, type FieldError } from '../errors.js';
import { err, ok, type Result } from '../result.js';

export const Id = z.uuid();
export const Ver = z.int().min(1);

/** Any control character (C0, DEL, C1): never allowed in a single-line name or title. */
const CONTROL = /\p{Cc}/u;
/** Control characters that stay out of multi-line text: all but tab, line feed and carriage return. */
const CONTROL_EXCEPT_WHITESPACE = /(?![\t\n\r])\p{Cc}/u;
/** A lone surrogate (not half of a pair): invalid text that PostgreSQL would refuse. `isWellFormed` is
 * ES2024 and the build targets ES2023, so the regex does the same job. */
const LONE_SURROGATE = /\p{Cs}/u;
const WELL_FORMED = { message: 'must be valid text' };
/** A visible character: not a space, control or format character (zero-width space, joiner, BOM). */
const VISIBLE = /[^\p{Z}\p{Cc}\p{Cf}\s]/u;

/** A name or title: trimmed, then 1 to `max` characters with at least one visible character and no
 * control characters (NUL would otherwise reach PostgreSQL and answer `internal`). A blank,
 * whitespace-only or zero-width-only value is rejected and the stored value never has stray edge
 * whitespace. */
export const trimmedText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !CONTROL.test(v), { message: 'must not contain control characters' })
    .refine((v) => !LONE_SURROGATE.test(v), WELL_FORMED)
    .refine((v) => VISIBLE.test(v), { message: 'must not be blank' });

/** Free multi-line text kept as written (descriptions, sprint goals and notes): up to `max`
 * characters, may be empty, tab, line feed and carriage return allowed, every other control
 * character (NUL included) refused with `validation_failed` instead of reaching PostgreSQL. */
export const multilineText = (max: number) =>
  z
    .string()
    .max(max)
    .refine((v) => !CONTROL_EXCEPT_WHITESPACE.test(v), {
      message: 'must not contain control characters',
    })
    .refine((v) => !LONE_SURROGATE.test(v), WELL_FORMED);

/** A body of text kept as written (comments: indentation can matter, tabs and line breaks are
 * fine) but never blank, with no other control characters. */
export const nonBlankText = (max: number) =>
  multilineText(max).refine((v) => VISIBLE.test(v), {
    message: 'must not be blank',
  });

/** Multi-line text that is trimmed and may not be blank (`blockedReason`): after trimming 1 to
 * `max` characters with at least one visible character, so the stored value has no edge
 * whitespace and a whitespace-only value is refused, never silently turned into "not blocked". */
export const trimmedMultilineText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((v) => !CONTROL_EXCEPT_WHITESPACE.test(v), {
      message: 'must not contain control characters',
    })
    .refine((v) => !LONE_SURROGATE.test(v), WELL_FORMED)
    .refine((v) => VISIBLE.test(v), { message: 'must not be blank' });

export const POINTS_SCALE = [0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40] as const;
export const Points = z
  .union([
    z.literal(0),
    z.literal(0.5),
    z.literal(1),
    z.literal(2),
    z.literal(3),
    z.literal(5),
    z.literal(8),
    z.literal(13),
    z.literal(21),
    z.literal(40),
  ])
  .nullable();

export const Criterion = z.strictObject({
  id: Id.optional(),
  text: trimmedText(300),
  /** Omitted: a criterion that already exists keeps its state (item.update), a new one is not done. */
  done: z.boolean().optional(),
});

export const Label = z.string().regex(/^[A-Za-z0-9_.:-]{1,30}$/);
export const Labels = z.array(Label).max(10);
export const Criteria = z.array(Criterion).max(30);

export const ITEM_TYPES = ['epic', 'story', 'bug', 'spike', 'task'] as const;
export const ItemType = z.enum(ITEM_TYPES);
export type ItemTypeName = z.infer<typeof ItemType>;

export const PRIORITIES = ['lowest', 'low', 'medium', 'high', 'highest'] as const;
export const Priority = z.enum(PRIORITIES);

export const ItemRef = z.strictObject({ itemId: Id, expectedVersion: Ver });

export const STATUS_GROUPS = ['todo', 'in_progress', 'review', 'done', 'parking_lot'] as const;
export const StatusGroup = z.enum(STATUS_GROUPS);
export type StatusGroupName = z.infer<typeof StatusGroup>;

export const BOARD_ROLES = ['owner', 'member', 'viewer'] as const;
export const BoardRole = z.enum(BOARD_ROLES);

export const LINK_TYPES = ['blocks', 'relates', 'duplicates'] as const;
export const LinkType = z.enum(LINK_TYPES);
export type LinkTypeName = z.infer<typeof LinkType>;

/** Where to place an item: after or before another item, exactly one of the two (`{}` and both
 * are refused). To put an item first or last, name the current first item in `beforeItemId` or the
 * current last item in `afterItemId`. */
export const Position = z
  .strictObject({ afterItemId: Id.optional(), beforeItemId: Id.optional() })
  .refine((p) => (p.afterItemId === undefined) !== (p.beforeItemId === undefined), {
    message: 'give exactly one of afterItemId or beforeItemId',
  });

/** A calendar date `YYYY-MM-DD` that exists. */
export const DateOnly = z.string().refine(isRealDate, { message: 'must be a date (YYYY-MM-DD)' });

export function isRealDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Turns a Zod error into field errors. An unknown key is reported at its own path. */
export function zodFieldErrors(error: z.ZodError): FieldError[] {
  const out: FieldError[] = [];
  for (const issue of error.issues) {
    const base = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        out.push({ path: [...base, key].join('.'), message: `unknown key "${key}"` });
      }
    } else {
      out.push({ path: base.join('.'), message: issue.message });
    }
  }
  return out;
}

/** Validates command input. Failure is `validation_failed` with `fields[]`. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): Result<z.output<S>> {
  const parsed = schema.safeParse(input);
  if (parsed.success) return ok(parsed.data);
  return err(
    commandError('validation_failed', 'Invalid input.', { fields: zodFieldErrors(parsed.error) }),
  );
}

/** True when at least one key of the object is present (value may be null). */
export function hasAnyKey(o: object): boolean {
  return Object.values(o).some((v) => v !== undefined);
}
