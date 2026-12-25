/**
 * The arguments of every tool of Anson (design 7.4), as strict Zod objects. This file is static code
 * (P3-09 carry-over, REQ-TOOL-05): no enum, constant or description is ever built from board data,
 * user text or an environment value, because a tool definition is copied into every prompt and, in
 * prompt-only mode, into the system prompt. `tools.test.ts` walks the converted schemas and scans
 * this file's source to prove it.
 *
 * Items are named by `key` (never an id) and sprints, members and columns by name; the write tools
 * of P3-23 resolve them and call the commands. Parameter descriptions are left out when the name is
 * clear, to keep the definitions under the size budget.
 */
import { z } from 'zod';
import {
  ITEM_TYPES,
  LINK_TYPES,
  PRIORITIES,
  STATUS_GROUPS,
  multilineText,
  nonBlankText,
  trimmedText,
} from '../../../shared/commands/common.js';

/** The design's item key, `[A-Z][A-Z0-9]+-\d+`. Anchored, so matching is linear. */
const ITEM_KEY = /^[A-Z][A-Z0-9]+-\d+$/;

/** An item key such as ANS-12. The pattern is checked here and not shown in the schema, to save tokens. */
export const ItemKey = z
  .string()
  .max(40)
  .refine((v) => ITEM_KEY.test(v), { message: 'must be an item key such as ANS-12' });

/** A UUID as text; the format check stays out of the schema (its pattern is long). */
const Uuid = z
  .string()
  .max(40)
  .refine((v) => z.uuid().safeParse(v).success, { message: 'must be an id' });
const Version = z.int().min(1);
/** A name the tool looks up on the board: no control character (NUL would reach PostgreSQL as a parameter and answer `internal`), no lone surrogate, not blank. */
const Name = trimmedText(100);
const Limit = (max: number) => z.int().min(1).max(max).optional();
/** The pipeline takes a reason of 1 to 200 characters (`ansonActorSchema`), so the schema says so. */
const Reason = trimmedText(200);
/** The model's quote for the approval check of design 7.6; the command layer checks it. */
const Quote = z.string().max(300).optional();

/** The shared point scale as one `enum` (ten `const`s would cost three times the tokens). */
const POINT_VALUES = [0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40] as const;
const PointsValue = z.literal(POINT_VALUES);
const ItemType = z.enum(ITEM_TYPES);
const Priority = z.enum(PRIORITIES);
const Labels = z.array(z.string().max(30)).max(10);
const Criteria = z.array(trimmedText(300)).max(30);
/** Exactly one of `after` and `before` places an item. */
const exactlyOnePlace = (v: { after?: string | undefined; before?: string | undefined }): boolean =>
  (v.after === undefined) !== (v.before === undefined);
const PLACE_MESSAGE = { message: 'give exactly one of after or before' };

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------

export const NO_ARGS = z.strictObject({});

export const searchItemsArgs = z.strictObject({
  query: z.string().max(200).optional(),
  type: ItemType.optional(),
  group: z.enum(STATUS_GROUPS).optional(),
  assignee: Name.optional(),
  sprint: Name.optional(),
  label: z.string().max(30).optional(),
  epic: ItemKey.optional(),
  limit: Limit(25),
});
export const getItemArgs = z.strictObject({ key: ItemKey });
export const getItemHistoryArgs = z.strictObject({ key: ItemKey, limit: Limit(30) });
export const listSprintsArgs = z.strictObject({
  state: z.enum(['planned', 'active', 'completed']).optional(),
  limit: Limit(25),
});
/** A sprint id, or `current` for the active sprint (design 7.4: `{id|'current'}`). */
export const getSprintArgs = z.strictObject({ id: z.union([z.literal('current'), Uuid]) });
export const listProposalsArgs = z.strictObject({
  status: z.enum(['pending', 'accepted', 'rejected', 'superseded', 'expired']).optional(),
});
export const findSimilarStoriesArgs = z.strictObject({
  text: z.string().trim().min(1).max(1000),
  limit: Limit(5),
});
export const getRetroArgs = z.strictObject({ retroId: Uuid });

// ---------------------------------------------------------------------------------------------
// Metrics (design 10): one strict parameter object per metric, picked by `metric`
// ---------------------------------------------------------------------------------------------

export const METRICS = [
  'burndown',
  'burnup',
  'velocity',
  'cycle_time',
  'throughput',
  'cfd',
  'capacity_vs_commitment',
  'forecast',
] as const;

const UnitItemsPoints = z.enum(['items', 'points']);
const Sprints = z.int().min(1).max(12);

/** The parameters each metric accepts (design 10.2 to 10.10). */
export const METRIC_PARAMS = {
  burndown: z.strictObject({ sprintId: Name.optional(), unit: UnitItemsPoints.optional() }),
  burnup: z.strictObject({ sprintId: Name.optional(), unit: UnitItemsPoints.optional() }),
  velocity: z.strictObject({ sprints: Sprints.optional(), unit: UnitItemsPoints.optional() }),
  cycle_time: z.strictObject({
    windowDays: z.int().min(1).max(365).optional(),
    types: z.array(ItemType).max(5).optional(),
    unit: z.enum(['calendar', 'working']).optional(),
  }),
  throughput: z.strictObject({
    windowWeeks: z.int().min(1).max(52).optional(),
    bucket: z.enum(['week', 'sprint', 'day']).optional(),
    unit: UnitItemsPoints.optional(),
  }),
  cfd: z.strictObject({
    from: z.string().max(10).optional(),
    to: z.string().max(10).optional(),
    sprintId: Name.optional(),
    unit: UnitItemsPoints.optional(),
  }),
  capacity_vs_commitment: z.strictObject({ sprints: Sprints.optional() }),
  forecast: z.strictObject({
    target: z.union([
      z.enum(['sprint', 'backlog']),
      z.strictObject({ epic: ItemKey }),
      z.strictObject({ items: z.int().min(1).max(1000) }),
    ]),
    unit: UnitItemsPoints.optional(),
    windowDays: z.int().min(1).max(365).optional(),
    trials: z.int().min(100).max(10000).optional(),
    seed: z.int().min(0).max(4294967295).optional(),
    deadline: z.string().max(10).optional(),
  }),
} as const;

/** Every key any metric takes, in one object: what the model sees (smaller than a union of eight). */
const MetricParamsShape = z.strictObject({
  sprintId: Name.optional(),
  sprints: Sprints.optional(),
  unit: z.enum(['items', 'points', 'calendar', 'working']).optional(),
  windowDays: z.int().min(1).max(365).optional(),
  windowWeeks: z.int().min(1).max(52).optional(),
  types: z.array(ItemType).max(5).optional(),
  bucket: z.enum(['week', 'sprint', 'day']).optional(),
  from: z.string().max(10).optional(),
  to: z.string().max(10).optional(),
  target: METRIC_PARAMS.forecast.shape.target.optional(),
  trials: z.int().min(100).max(10000).optional(),
  seed: z.int().min(0).max(4294967295).optional(),
  deadline: z.string().max(10).optional(),
});

export const computeMetricArgs = z
  .strictObject({ metric: z.enum(METRICS), params: MetricParamsShape.optional() })
  .superRefine((value, ctx) => {
    const parsed = METRIC_PARAMS[value.metric].safeParse(value.params ?? {});
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
      const keys = issue.code === 'unrecognized_keys' ? issue.keys : [undefined];
      for (const key of keys) {
        ctx.addIssue({
          code: 'custom',
          path: ['params', ...issue.path, ...(key === undefined ? [] : [key])],
          message:
            issue.code === 'unrecognized_keys'
              ? value.metric + ' does not take "' + String(key).slice(0, 40) + '"'
              : issue.message,
        });
      }
    }
  });

export const suggestSprintScopeArgs = z.strictObject({
  sprintId: Name.optional(),
  targetPoints: z.number().min(0).max(1000).optional(),
});

// ---------------------------------------------------------------------------------------------
// Sub-tasks
// ---------------------------------------------------------------------------------------------

export const draftStoryTextArgs = z.strictObject({
  brief: z.string().trim().min(1).max(2000),
  parentKey: ItemKey.optional(),
  examples: z.boolean().optional(),
});
export const extractTasksArgs = z.strictObject({ text: z.string().trim().min(1).max(20000) });
export const checkStoryStyleArgs = z.strictObject({ keys: z.array(ItemKey).min(1).max(10) });

/** The facts of a summary are tool results the model passes on; they stay small. */
const MAX_FACTS_CHARS = 16_000;
export const writeSummaryArgs = z.strictObject({
  kind: z.enum(['standup', 'risk', 'retro', 'sprint_review']),
  facts: z
    .record(z.string().max(64), z.unknown())
    .refine((v) => JSON.stringify(v).length <= MAX_FACTS_CHARS, {
      message: 'facts must be at most 16000 characters',
    }),
});

// ---------------------------------------------------------------------------------------------
// Writes (each is a command, applied or proposed; `reason` is required, design 7.4)
// ---------------------------------------------------------------------------------------------

export const createItemArgs = z.strictObject({
  type: ItemType,
  title: trimmedText(200),
  description: multilineText(20000).optional(),
  parentKey: ItemKey.optional(),
  points: PointsValue.nullable().optional(),
  priority: Priority.optional(),
  assignee: Name.optional(),
  labels: Labels.optional(),
  criteria: Criteria.optional(),
  sprint: Name.optional(),
  reason: Reason,
});

export const updateItemArgs = z
  .strictObject({
    key: ItemKey,
    expectedVersion: Version,
    title: trimmedText(200).optional(),
    description: multilineText(20000).optional(),
    criteria: Criteria.optional(),
    points: PointsValue.nullable().optional(),
    priority: Priority.optional(),
    labels: Labels.optional(),
    parentKey: ItemKey.nullable().optional(),
    blockedReason: trimmedText(500).nullable().optional(),
    reason: Reason,
    confirmsUserRequest: Quote,
  })
  .refine(
    (v) =>
      [
        v.title,
        v.description,
        v.criteria,
        v.points,
        v.priority,
        v.labels,
        v.parentKey,
        v.blockedReason,
      ].some((x) => x !== undefined),
    { message: 'at least one change is required' },
  );

export const assignItemArgs = z.strictObject({
  key: ItemKey,
  expectedVersion: Version,
  assignee: Name.nullable(),
  reason: Reason,
  confirmsUserRequest: Quote,
});

export const moveItemArgs = z
  .strictObject({
    key: ItemKey,
    expectedVersion: Version,
    column: Name,
    after: ItemKey.optional(),
    before: ItemKey.optional(),
    reason: Reason,
    confirmsUserRequest: Quote,
  })
  .refine(
    (v) => (v.after === undefined && v.before === undefined) || exactlyOnePlace(v),
    PLACE_MESSAGE,
  );

export const rankItemArgs = z
  .strictObject({
    key: ItemKey,
    expectedVersion: Version,
    after: ItemKey.optional(),
    before: ItemKey.optional(),
    reason: Reason,
  })
  .refine(exactlyOnePlace, PLACE_MESSAGE);

export const setItemSprintArgs = z.strictObject({
  key: ItemKey,
  expectedVersion: Version,
  sprint: Name.nullable(),
  reason: Reason,
});

export const archiveItemArgs = z.strictObject({
  key: ItemKey,
  expectedVersion: Version,
  archiveChildren: z.boolean().optional(),
  reason: Reason,
  confirmsUserRequest: Quote,
});

export const linkItemsArgs = z.strictObject({
  from: ItemKey,
  to: ItemKey,
  type: z.enum(LINK_TYPES),
  reason: Reason,
});
export const unlinkItemsArgs = z.strictObject({
  from: ItemKey,
  to: ItemKey,
  type: z.enum(LINK_TYPES).optional(),
  reason: Reason,
});
export const commentOnItemArgs = z.strictObject({
  key: ItemKey,
  body: nonBlankText(5000),
  reason: Reason,
});

const SprintDate = z.string().max(10);
export const createSprintArgs = z.strictObject({
  name: Name.optional(),
  goal: multilineText(300).optional(),
  startDate: SprintDate,
  endDate: SprintDate.optional(),
  reason: Reason,
});
export const updateSprintArgs = z
  .strictObject({
    sprint: Name,
    expectedVersion: Version,
    name: Name.optional(),
    goal: multilineText(300).optional(),
    startDate: SprintDate.optional(),
    endDate: SprintDate.optional(),
    notes: multilineText(20000).optional(),
    reason: Reason,
  })
  .refine((v) => [v.name, v.goal, v.startDate, v.endDate, v.notes].some((x) => x !== undefined), {
    message: 'at least one change is required',
  });
export const startSprintArgs = z.strictObject({
  sprint: Name,
  expectedVersion: Version,
  allowEmpty: z.boolean().optional(),
  reason: Reason,
  confirmsUserRequest: Quote,
});
export const completeSprintArgs = z.strictObject({
  sprint: Name,
  expectedVersion: Version,
  carryOver: z
    .array(z.strictObject({ key: ItemKey, to: Name }))
    .max(200)
    .optional(),
  defaultCarryOver: z.enum(['next_sprint', 'backlog']).optional(),
  reason: Reason,
  confirmsUserRequest: Quote,
});
export const setSprintCapacityArgs = z.strictObject({
  sprint: Name,
  member: Name,
  daysOff: z.number().min(0).max(31),
  focusFactor: z.number().min(0.1).max(1),
  reason: Reason,
});

export const openRetroArgs = z.strictObject({
  sprint: Name.optional(),
  name: Name.optional(),
  reason: Reason,
});
export const setRetroSummaryArgs = z.strictObject({
  retroId: Uuid,
  summaryMd: nonBlankText(20000),
  reason: Reason,
});
export const summarizeRetroArgs = z.strictObject({ retroId: Uuid });

export const pinChartArgs = z.strictObject({
  title: trimmedText(100),
  metric: z.enum(METRICS),
  params: MetricParamsShape.optional(),
  reason: Reason,
});
export const createReportArgs = z.strictObject({
  kind: z.enum(['sprint_review', 'sprint_progress', 'custom']),
  title: trimmedText(100).optional(),
  sprint: Name.optional(),
  reason: Reason,
});
const MEMORY_KINDS_LIST = ['fact', 'preference', 'working_agreement'] as const;
export const rememberArgs = z.strictObject({
  kind: z.enum(MEMORY_KINDS_LIST),
  text: trimmedText(500),
  reason: Reason,
});
export const forgetArgs = z.strictObject({ memoryId: Uuid, reason: Reason });

export const proposeStyleGuideArgs = z.strictObject({
  content: nonBlankText(20000),
  changeNote: trimmedText(300),
  supportingFeedbackIds: z.array(Uuid).max(50),
});

// ---------------------------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------------------------

/** The groups a chat may name. `read` and `metrics` are loaded already; naming them changes nothing. */
export const REQUESTABLE_GROUPS = [
  'read',
  'metrics',
  'items',
  'sprints',
  'retro',
  'helpers',
] as const;
export const requestToolsArgs = z.strictObject({
  groups: z.array(z.enum(REQUESTABLE_GROUPS)).min(1).max(6),
});
