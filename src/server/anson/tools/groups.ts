/**
 * Tool groups, the per-task tool table and the tool access of a chat run (design 7.4, REQ-TOOL-03,
 * REQ-TOOL-08).
 *
 * A chat run starts with the groups `read` and `metrics` plus `request_tools` (13 tools) and grows
 * by group, in three ways: the model calls `request_tools`, the model calls a tool of a group that
 * is not loaded (auto-grant), or the user's message holds a keyword (`pregrant.ts`). The first two
 * count toward the cap of 3 requests; pre-grants do not. Every grant obeys the size rule: the tool
 * definitions of a chat are at most 4,000 estimated tokens (6,000 once every group is loaded), and
 * the fixed part of the prompt must stay within half of `usable`, by `fixedPartFits`, the one
 * function the context builder uses. A group that does not fit is refused with a plain message,
 * so a chat can never grow into `context_too_small`.
 */
import { fixedPartFits, toolsTokens } from '../context-fit.js';
import { pregrantGroups } from '../pregrant.js';
import type { GroupRequest, ToolAccess, ToolAdmission, ToolFit } from '../run-types.js';
import { fixedToolAccess } from '../tool-registry.js';
import { deepFreeze, isToolName, TOOL_CATALOG, toolDefinitions, toolsOfGroup } from './catalog.js';
import type { ToolName } from './catalog.js';

/** The groups a chat may hold, in the order the system block lists them. */
export const CHAT_GROUPS = Object.freeze([
  'read',
  'metrics',
  'items',
  'sprints',
  'retro',
  'helpers',
] as const);
export type ChatGroup = (typeof CHAT_GROUPS)[number];

/** `meta` is `request_tools`; `task` holds the tools only one task may call (`get_retro`, `propose_style_guide`). */
export type ToolGroup = ChatGroup | 'meta' | 'task';

/** What a chat run starts with. */
export const CHAT_START_GROUPS: readonly ChatGroup[] = ['read', 'metrics'];

/** At most this many group requests (`request_tools` calls and auto-grants) per run (REQ-TOOL-08#1). */
export const MAX_GROUP_REQUESTS = 3;

/** The serialized tool definitions of any task, and of a chat that has not loaded every group. */
export const TOOLS_MAX_TOKENS = 4_000;
/** A chat that has loaded every group. */
export const ALL_GROUPS_MAX_TOKENS = 6_000;

export function isChatGroup(value: string): value is ChatGroup {
  return (CHAT_GROUPS as readonly string[]).includes(value);
}

/** The tools a chat holds with these groups loaded: their tools and `request_tools`, in table order. */
export function chatToolNames(groups: ReadonlySet<ChatGroup>): ToolName[] {
  return CHAT_GROUPS.filter((g) => groups.has(g))
    .flatMap((g) => toolsOfGroup(g))
    .concat(toolsOfGroup('meta'));
}

/** The estimated size of the definitions of a chat that holds these groups, and the limit it must meet. */
export function chatToolBudget(groups: ReadonlySet<ChatGroup>): {
  tokens: number;
  limit: number;
  ok: boolean;
} {
  const tokens = toolsTokens(toolDefinitions(chatToolNames(groups)));
  const limit = CHAT_GROUPS.every((g) => groups.has(g)) ? ALL_GROUPS_MAX_TOKENS : TOOLS_MAX_TOKENS;
  return { tokens, limit, ok: tokens <= limit };
}

// ---------------------------------------------------------------------------------------------
// Tools per task (design 7.4: the source of truth)
// ---------------------------------------------------------------------------------------------

const READS = toolsOfGroup('read');

/** The tools each task may call. A task not listed here has none. */
const TASKS = {
  chat: chatToolNames(new Set(CHAT_START_GROUPS)),
  standup: [
    'board_overview',
    'search_items',
    'get_item',
    'compute_metric',
    'write_summary',
    'comment_on_item',
    'create_item',
    'list_proposals',
  ],
  risk_check: [
    ...READS,
    'compute_metric',
    'write_summary',
    'update_item',
    'comment_on_item',
    'set_item_sprint',
  ],
  sprint_end: [
    'get_sprint',
    'compute_metric',
    'complete_sprint',
    'create_sprint',
    'open_retro',
    'create_report',
    'suggest_sprint_scope',
    'set_item_sprint',
    'write_summary',
  ],
  grooming: [
    ...READS,
    'check_story_style',
    'update_item',
    'link_items',
    'comment_on_item',
    'archive_item',
    'rank_item',
  ],
  retro_summary: ['get_retro', 'write_summary'],
  draft: [...READS, 'draft_story_text', 'create_item'],
  triage_text: [],
  triage_event: [],
  style_update: ['get_style_guide', 'propose_style_guide'],
  report: ['compute_metric', 'write_summary', 'create_report'],
  interview: ['create_item', 'remember'],
} as const satisfies Record<string, readonly ToolName[]>;

/** The row of each task, frozen with its arrays: no module can add a tool to a task at run time. */
export const TASK_TOOLS: Readonly<typeof TASKS> = deepFreeze(TASKS);

export type TaskName = keyof typeof TASK_TOOLS;

export const TASK_NAMES = Object.keys(TASK_TOOLS) as TaskName[];

export function isTaskName(name: string): name is TaskName {
  return Object.hasOwn(TASK_TOOLS, name);
}

// ---------------------------------------------------------------------------------------------
// The access of a chat run
// ---------------------------------------------------------------------------------------------

const CAP_REASON = `No more tool groups can be loaded in this run (${MAX_GROUP_REQUESTS} requests used). Work with the tools you have, or tell the user what you could not do.`;

const groupSizes = new Map<ChatGroup, number>();

/** The estimated size of the definitions of one group (memoized: the catalog is fixed). */
function groupTokens(group: ChatGroup): number {
  let size = groupSizes.get(group);
  if (size === undefined) {
    size = toolsTokens(toolDefinitions(toolsOfGroup(group)));
    groupSizes.set(group, size);
  }
  return size;
}

/**
 * The order in which groups are tried one by one when they do not fit together: the smallest first
 * (more tools for the room), ties in table order. It depends on the groups only, never on the order
 * of the words of the message or of the request, so the outcome is the same for the same set.
 */
function smallestFirst(groups: readonly ChatGroup[]): ChatGroup[] {
  return [...groups].sort(
    (a, b) => groupTokens(a) - groupTokens(b) || CHAT_GROUPS.indexOf(a) - CHAT_GROUPS.indexOf(b),
  );
}

/** The 50% rule refused: the model's context window has no room for more definitions. */
function refusal(group: string): string {
  return `The ${group} group does not fit this model's context window. Work with the tools you have, or tell the user what you could not do.`;
}

/** The 4,000-token rule refused: the set of tools would be too large, but all groups together may pass. */
function tooLarge(group: string): string {
  return `The ${group} group cannot be added: the tool set would be too large (over ${TOOLS_MAX_TOKENS} estimated tokens of definitions). Loading every group together is allowed, so ask for all the groups you still need in one request_tools call, or work with the tools you have.`;
}

export interface ChatAccessOptions {
  /** The user message the run answers: its keywords pre-grant groups before the first call. */
  requestText?: string;
}

/** The tool access of a chat run (design 7.4). */
export function createChatToolAccess(options: ChatAccessOptions = {}): ToolAccess {
  const loaded = new Set<ChatGroup>(CHAT_START_GROUPS);
  let requests = 0;
  /** Requests refused only because the set would be too large, which cost no request (at most 3). */
  let advised = 0;
  let pending: ChatGroup[] | undefined =
    options.requestText === undefined ? [] : pregrantGroups(options.requestText);
  /** The sizes of the last prompt built and the groups it held, for the 50% rule. */
  let measured: { fit: ToolFit; groups: ChatGroup[] } | undefined;

  const names = (): ToolName[] => chatToolNames(loaded);

  /**
   * Would the prompt still fit if these groups were loaded too? `budget`: the definitions would be
   * over the limit of 4,000 (6,000 with every group); `window`: the fixed part would pass half of
   * the usable window (the rule of the context builder).
   */
  const verdict = (more: readonly ChatGroup[]): 'ok' | 'budget' | 'window' => {
    const next = new Set<ChatGroup>([...loaded, ...more]);
    if (!chatToolBudget(next).ok) return 'budget';
    if (measured === undefined) return 'ok';
    const before = toolsTokens(toolDefinitions(chatToolNames(new Set(measured.groups))));
    const after = toolsTokens(toolDefinitions(chatToolNames(next)));
    const fixed = measured.fit.fixedTokens + measured.fit.calibrate(Math.max(0, after - before));
    return fixedPartFits(fixed, measured.fit.usable) ? 'ok' : 'window';
  };
  const fits = (more: readonly ChatGroup[]): boolean => verdict(more) === 'ok';

  /** Loads the groups that fit, one at a time in table order. `counted`: it is a request (cap of 3). */
  const load = (wanted: readonly ChatGroup[], counted: boolean): GroupRequest => {
    const fresh = CHAT_GROUPS.filter((g) => wanted.includes(g) && !loaded.has(g));
    const granted: string[] = [];
    const refused: { group: string; reason: string }[] = [];
    let capped = false;
    if (fresh.length > 0) {
      if (counted && requests >= MAX_GROUP_REQUESTS) {
        capped = true;
        for (const group of fresh) refused.push({ group, reason: CAP_REASON });
      } else {
        if (counted) requests++;
        // Everything asked for at once first (a chat that loads every group may be larger than one
        // that loads most of them), else the groups one by one, the smallest first (`smallestFirst`: never
        // the order of the words of the message, so the outcome does not depend on it).
        let together = fits(fresh);
        let take: readonly ChatGroup[] = together ? fresh : smallestFirst(fresh);
        if (!together && !counted && verdict(fresh) === 'budget') {
          // A pre-grant over the 4,000 limit (items, sprints and helpers for "a sprint report"):
          // every group together is allowed up to 6,000, so load them all when that fits, instead
          // of dropping the group that holds the tool the message needs.
          const rest = CHAT_GROUPS.filter((g) => !loaded.has(g));
          if (fits(rest)) {
            together = true;
            take = rest;
          }
        }
        let onlyAdvice = true;
        for (const group of take) {
          const check = together ? 'ok' : verdict([group]);
          if (check === 'ok') {
            loaded.add(group);
            granted.push(group);
          } else {
            // "Ask for all the groups together" is only advice when that would fit the window too.
            const advice = check === 'budget' && fits(CHAT_GROUPS.filter((g) => !loaded.has(g)));
            refused.push({ group, reason: advice ? tooLarge(group) : refusal(group) });
            if (!advice) onlyAdvice = false;
          }
        }
        // A request refused only for the size of the set (nothing granted) gets advice the model can
        // follow ("ask for all the groups together"), so it does not use up one of the 3 requests;
        // only 3 of these are free, which bounds a model that keeps asking.
        if (counted && granted.length === 0 && onlyAdvice && advised < MAX_GROUP_REQUESTS) {
          advised++;
          requests--;
        }
      }
    }
    return { granted, refused, tools: names(), capped };
  };

  return {
    names,
    fit(fit) {
      measured = { fit, groups: [...loaded] };
      if (pending === undefined || pending.length === 0) return false;
      const wanted = pending;
      pending = undefined;
      // Pre-grants are not requests: they do not count toward the cap, but obey the size rule.
      const result = load(wanted, false);
      if (result.granted.length === 0) return false;
      return true;
    },
    admit(name): ToolAdmission {
      if (!isToolName(name)) {
        return {
          ok: false,
          error: 'unknown_tool',
          message: 'No tool with that name is available. Use one of the tools listed.',
        };
      }
      const group = TOOL_CATALOG[name].group;
      // Tools of `meta` and `task` are never granted: `request_tools` is always there, the others
      // belong to one task (`get_retro` is never a chat tool).
      if (!isChatGroup(group)) {
        return {
          ok: false,
          error: 'unknown_tool',
          message: 'No tool with that name is available. Use one of the tools listed.',
        };
      }
      if (loaded.has(group)) return { ok: true };
      const result = load([group], true);
      if (result.granted.length > 0) return { ok: true };
      return {
        ok: false,
        error: 'tools_unavailable',
        message: result.refused[0]?.reason ?? refusal(group),
      };
    },
    requestGroups(groups) {
      const wanted = groups.filter(isChatGroup);
      return load(wanted, true);
    },
  };
}

/**
 * The access of one run by task name (design 7.4): a chat grows by group; every other task gets
 * exactly its row of `TASK_TOOLS` (an unknown task name gets no tool at all).
 */
export function createAnsonToolAccess(input: { task: string; requestText?: string }): ToolAccess {
  if (input.task === 'chat') {
    return createChatToolAccess(
      input.requestText === undefined ? {} : { requestText: input.requestText },
    );
  }
  return fixedToolAccess(isTaskName(input.task) ? TASK_TOOLS[input.task] : []);
}
