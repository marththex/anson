/**
 * The write tools a task may call, and what each may do with them (design 7.4: "a step gets only
 * its subset; `commands` subsets are further limited to the action types the task needs"; P3-22
 * review B L6). The tool access already hands a task only its row of `TASK_TOOLS`; this table is
 * the second line, checked in every write handler with the task name the loop put on the context
 * (`ToolContext.taskName`, never a tool argument): a standup may create tasks and nothing else, a
 * draft run creates the one item it drafts, a risk check changes flags and not the text of a story.
 * Static code, frozen at load.
 *
 * `chat` has no limit here: it acts on what the user asked, and the autonomy matrix, the write
 * limits and the approval quote decide what applies. A task that is not in `TASK_TOOLS` may call no
 * write tool.
 */
import type { ToolName } from './catalog.js';
import { deepFreeze } from './catalog.js';
import { isTaskName, TASK_TOOLS } from './groups.js';
import type { TaskName } from './groups.js';

/** The seventeen write tools of P3-23: items, sprints and memory. */
export const WRITE_TOOL_NAMES = [
  'create_item',
  'update_item',
  'assign_item',
  'move_item',
  'rank_item',
  'set_item_sprint',
  'archive_item',
  'link_items',
  'unlink_items',
  'comment_on_item',
  'create_sprint',
  'update_sprint',
  'start_sprint',
  'complete_sprint',
  'set_sprint_capacity',
  'remember',
  'forget',
] as const satisfies readonly ToolName[];

export type WriteToolName = (typeof WRITE_TOOL_NAMES)[number];

export function isWriteToolName(name: string): name is WriteToolName {
  return (WRITE_TOOL_NAMES as readonly string[]).includes(name);
}

/** What one task may do with one write tool. */
export interface ToolLimit {
  /** `create_item`: the only item types the task may create. */
  itemTypes?: readonly string[];
  /** Arguments the task may not set at all. */
  forbid?: readonly string[];
  /** The only arguments (besides the key, version, reason and quote) the task may set. */
  only?: readonly string[];
  /** `create_item`: at most this many items (created or proposed) per run. */
  maxCreates?: number;
}

type TaskLimits = Partial<Record<WriteToolName, ToolLimit>>;

const LIMITS = {
  // Action items from a standup are tasks (`create_task`), never stories (`draft_story`).
  standup: { create_item: { itemTypes: ['task'] }, comment_on_item: {} },
  // A risk check raises flags and says so; it does not rewrite a story.
  risk_check: {
    update_item: { only: ['blockedReason', 'labels', 'priority'] },
    comment_on_item: {},
    set_item_sprint: {},
  },
  sprint_end: { complete_sprint: {}, create_sprint: {}, set_item_sprint: {} },
  // Grooming refines one item at a time: its text and fields, not whether it is blocked, and an
  // archive never takes the children with it (`archiveChildren: true`; false is the default).
  grooming: {
    update_item: {
      only: ['title', 'description', 'criteria', 'points', 'priority', 'labels', 'parentKey'],
    },
    link_items: {},
    comment_on_item: {},
    archive_item: { forbid: ['archiveChildren'] },
    rank_item: {},
  },
  // A draft run creates the one item it drafts, in the backlog and unassigned.
  draft: { create_item: { maxCreates: 1, forbid: ['sprint', 'assignee'] } },
  // The interview proposes backlog items and notes; people plan the sprint, assign and parent (an epic
  // it proposes has no key yet).
  interview: { create_item: { forbid: ['sprint', 'assignee', 'parentKey'] }, remember: {} },
} as const satisfies Partial<Record<TaskName, TaskLimits>>;

const TASK_LIMITS: Readonly<Partial<Record<TaskName, TaskLimits>>> = deepFreeze(LIMITS);

/** Arguments every write tool takes that no limit restricts. */
const BASE_ARGS: ReadonlySet<string> = new Set([
  'key',
  'expectedVersion',
  'reason',
  'confirmsUserRequest',
]);

/**
 * May this task call this write tool at all? A chat may (its groups decide, in the access), a task
 * only when the tool is in its row of the table, and a task the table does not know never.
 */
export function taskMayCall(task: string, tool: string): boolean {
  if (task === 'chat') return true;
  if (!isTaskName(task)) return false;
  return (TASK_TOOLS[task] as readonly string[]).includes(tool);
}

/** The limit of a task for a tool, or undefined when it has none. */
export function limitOf(task: string, tool: WriteToolName): ToolLimit | undefined {
  if (!isTaskName(task)) return undefined;
  const limits: TaskLimits | undefined = TASK_LIMITS[task];
  return limits?.[tool];
}

/**
 * The refusal of a call, or null when the task may make it. Pure: `maxCreates` is counted by the
 * handler (it needs the run's rows). The sentences are fixed text and name only argument names and
 * enum values, never anything the model wrote.
 */
export function refusalOf(
  limit: ToolLimit | undefined,
  args: Readonly<Record<string, unknown>>,
): string | null {
  if (limit === undefined) return null;
  const present = Object.keys(args).filter((k) => args[k] !== undefined);
  if (limit.itemTypes !== undefined) {
    const type = args.type;
    if (typeof type !== 'string' || !limit.itemTypes.includes(type)) {
      return `This task may only create items of type ${limit.itemTypes.join(' or ')}.`;
    }
  }
  // A flag that is switched off (`archiveChildren: false`) sets nothing: it is the command's own
  // default, so only a value that turns the thing on, or names it, is refused.
  const forbidden = present.find((k) => limit.forbid?.includes(k) === true && args[k] !== false);
  if (forbidden !== undefined) return `This task may not set ${forbidden}.`;
  if (limit.only !== undefined) {
    const extra = present.find((k) => !BASE_ARGS.has(k) && !limit.only?.includes(k));
    if (extra !== undefined) {
      return `This task may only change ${limit.only.join(', ')}; it may not change ${extra}.`;
    }
  }
  return null;
}
