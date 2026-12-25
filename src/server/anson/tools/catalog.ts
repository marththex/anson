/**
 * The fixed tool list of Anson (design 7.4, REQ-TOOL-01): every tool's name, group, `mutates` flag,
 * the commands it calls, its one-sentence description and its strict argument schema. Adding,
 * renaming or removing a tool needs an explicit change here and in the golden list of
 * `tools.test.ts`. Static code: nothing here reads board data (see `schemas.ts`).
 *
 * There is no tool for members, roles, autonomy, budgets, providers, users, columns, schedules, any
 * delete, or another board: tools have no board parameter, the board is fixed by the run.
 */
import type { z } from 'zod';
import type { ToolDefinition } from '../../providers/types.js';
import { parametersOf } from '../tool-registry.js';
import type { ToolGroup } from './groups.js';
import {
  archiveItemArgs,
  assignItemArgs,
  checkStoryStyleArgs,
  commentOnItemArgs,
  completeSprintArgs,
  computeMetricArgs,
  createItemArgs,
  createReportArgs,
  createSprintArgs,
  draftStoryTextArgs,
  extractTasksArgs,
  findSimilarStoriesArgs,
  forgetArgs,
  getItemArgs,
  getItemHistoryArgs,
  getRetroArgs,
  getSprintArgs,
  linkItemsArgs,
  listProposalsArgs,
  listSprintsArgs,
  moveItemArgs,
  NO_ARGS,
  openRetroArgs,
  pinChartArgs,
  proposeStyleGuideArgs,
  rankItemArgs,
  rememberArgs,
  requestToolsArgs,
  searchItemsArgs,
  setItemSprintArgs,
  setRetroSummaryArgs,
  setSprintCapacityArgs,
  startSprintArgs,
  suggestSprintScopeArgs,
  summarizeRetroArgs,
  unlinkItemsArgs,
  updateItemArgs,
  updateSprintArgs,
  writeSummaryArgs,
} from './schemas.js';

/**
 * Freezes a value and everything reachable from it. The lists that decide what a run may call
 * (this catalog, `TASK_TOOLS`, `CHAT_GROUPS`) are frozen at load, so no module can change them for
 * the rest of the process. Not for Zod schemas (they cache inside).
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const item of Object.values(value)) deepFreeze(item);
  }
  return value;
}

export interface ToolEntry<S extends z.ZodType = z.ZodType> {
  group: ToolGroup;
  /**
   * The tool changes board data, and only by calling the commands in `commands` through
   * `executeCommand` (REQ-CMD-01#2). A tool with `mutates: false` writes no board table.
   */
  mutates: boolean;
  /** The commands a mutating tool runs, by their registry names. */
  commands: readonly string[];
  /** Only a job may call it (`style_update`): it runs as the `system` actor, not as Anson. */
  jobOnly?: true;
  /** One sentence. */
  description: string;
  schema: S;
}

function tool<S extends z.ZodType>(
  group: ToolGroup,
  description: string,
  schema: S,
  commands: readonly string[] = [],
  extra: { jobOnly?: true } = {},
): ToolEntry<S> {
  return Object.freeze({
    group,
    mutates: commands.length > 0,
    commands: Object.freeze([...commands]),
    description,
    schema,
    ...extra,
  });
}

const CATALOG = {
  // --- read --------------------------------------------------------------------------------------
  board_overview: tool(
    'read',
    'Sprint status, counts by group, blocked, WIP breaches, unestimated and stale items.',
    NO_ARGS,
  ),
  search_items: tool('read', 'Search items by text and filters; at most 25 rows.', searchItemsArgs),
  get_item: tool(
    'read',
    'Read one item with its criteria, links and latest comments.',
    getItemArgs,
  ),
  get_item_history: tool('read', 'Read the change history of an item.', getItemHistoryArgs),
  list_sprints: tool('read', 'List sprints, newest first.', listSprintsArgs),
  get_sprint: tool(
    'read',
    'Read one sprint (its id, or current) with commitments and capacity.',
    getSprintArgs,
  ),
  list_members: tool('read', 'List the members with their roles and capacity.', NO_ARGS),
  list_proposals: tool('read', 'List proposals so you do not duplicate one.', listProposalsArgs),
  get_style_guide: tool('read', 'Read the active style guide sections.', NO_ARGS),
  find_similar_stories: tool(
    'read',
    'Find up to 5 similar finished stories as examples.',
    findSimilarStoriesArgs,
  ),
  // --- metrics -----------------------------------------------------------------------------------
  compute_metric: tool(
    'metrics',
    'Compute a metric or chart; the numbers come from code, never from you.',
    computeMetricArgs,
  ),
  suggest_sprint_scope: tool(
    'metrics',
    'Suggest which items fit the sprint capacity, computed by code.',
    suggestSprintScopeArgs,
  ),
  // --- items -------------------------------------------------------------------------------------
  create_item: tool('items', 'Create an item.', createItemArgs, ['item.create']),
  update_item: tool('items', 'Change fields of an item.', updateItemArgs, ['item.update']),
  assign_item: tool('items', 'Assign an item to a member, or clear the assignee.', assignItemArgs, [
    'item.assign',
  ]),
  move_item: tool('items', 'Move an item to a column.', moveItemArgs, ['item.move']),
  rank_item: tool('items', 'Change the order of an item in the backlog.', rankItemArgs, [
    'item.rank',
  ]),
  set_item_sprint: tool('items', 'Put an item in a sprint, or take it out.', setItemSprintArgs, [
    'item.setSprint',
  ]),
  archive_item: tool('items', 'Archive an item.', archiveItemArgs, ['item.archive']),
  link_items: tool('items', 'Link two items.', linkItemsArgs, ['item.link']),
  unlink_items: tool('items', 'Remove the link between two items.', unlinkItemsArgs, [
    'item.unlink',
  ]),
  comment_on_item: tool('items', 'Add a comment to an item.', commentOnItemArgs, ['comment.add']),
  draft_story_text: tool(
    'items',
    'Have the writer draft a story (title, description, criteria, points, labels) from a brief.',
    draftStoryTextArgs,
  ),
  extract_tasks: tool('items', 'Extract tasks from pasted text.', extractTasksArgs),
  check_story_style: tool(
    'items',
    'Check up to 10 stories against the style guide.',
    checkStoryStyleArgs,
  ),
  // --- sprints -----------------------------------------------------------------------------------
  create_sprint: tool('sprints', 'Create a sprint.', createSprintArgs, ['sprint.create']),
  update_sprint: tool('sprints', 'Change a sprint.', updateSprintArgs, ['sprint.update']),
  start_sprint: tool('sprints', 'Start a planned sprint.', startSprintArgs, ['sprint.start']),
  complete_sprint: tool('sprints', 'Complete the active sprint.', completeSprintArgs, [
    'sprint.complete',
  ]),
  set_sprint_capacity: tool(
    'sprints',
    'Set days off and focus factor of a member for a sprint.',
    setSprintCapacityArgs,
    ['sprint.setCapacity'],
  ),
  // --- retro -------------------------------------------------------------------------------------
  open_retro: tool('retro', 'Open a retro.', openRetroArgs, ['retro.open']),
  set_retro_summary: tool('retro', 'Store the summary of a retro.', setRetroSummaryArgs, [
    'retro.setSummary',
  ]),
  summarize_retro: tool(
    'retro',
    'Have the server summarize a retro; you get a summary id, never the retro text.',
    summarizeRetroArgs,
  ),
  // --- helpers -----------------------------------------------------------------------------------
  pin_chart: tool('helpers', 'Pin a chart to the board.', pinChartArgs, ['chart.pin']),
  create_report: tool('helpers', 'Create a report and start generating it.', createReportArgs, [
    'report.create',
    'report.generate',
  ]),
  write_summary: tool(
    'helpers',
    'Write a standup, risk, retro or sprint review summary from tool facts.',
    writeSummaryArgs,
  ),
  remember: tool('helpers', 'Propose a team note to remember.', rememberArgs, ['memory.remember']),
  forget: tool('helpers', 'Propose forgetting a team note.', forgetArgs, ['memory.forget']),
  // --- meta and task-only ------------------------------------------------------------------------
  request_tools: tool(
    'meta',
    'Load tool groups (items, sprints, retro, helpers) for the rest of this run.',
    requestToolsArgs,
  ),
  get_retro: tool('task', 'Read the text of a retro (retro summary task only).', getRetroArgs),
  propose_style_guide: tool(
    'task',
    'Propose a new style guide version for a person to review.',
    proposeStyleGuideArgs,
    ['styleGuide.propose'],
    { jobOnly: true },
  ),
} as const satisfies Record<string, ToolEntry>;

/** The catalog, frozen: each entry is too (its Zod schema is not). */
export const TOOL_CATALOG: Readonly<typeof CATALOG> = Object.freeze(CATALOG);

export type ToolName = keyof typeof TOOL_CATALOG;

/** The argument type a handler of tool `N` receives (already validated). */
export type ToolArgs<N extends ToolName> = z.output<(typeof TOOL_CATALOG)[N]['schema']>;

/** The names of the catalog in table order. */
export const TOOL_NAMES: readonly ToolName[] = Object.freeze(
  Object.keys(TOOL_CATALOG) as ToolName[],
);

/** The names of the tools of one group, in table order. */
export function toolsOfGroup(group: ToolGroup): ToolName[] {
  return TOOL_NAMES.filter((name) => TOOL_CATALOG[name].group === group);
}

export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(TOOL_CATALOG, name);
}

const definitionCache = new Map<ToolName, ToolDefinition>();

/**
 * The definition the model sees for a tool: name, description and the JSON Schema of its arguments.
 * Every caller gets the same object, deeply frozen, so one caller cannot change the prompt of every
 * other run (a change throws in strict mode); `structuredClone` it to edit a copy.
 */
export function toolDefinition(name: ToolName): ToolDefinition {
  let def = definitionCache.get(name);
  if (def === undefined) {
    const entry: ToolEntry = TOOL_CATALOG[name];
    def = deepFreeze({
      name,
      description: entry.description,
      parameters: parametersOf(entry.schema),
    });
    definitionCache.set(name, def);
  }
  return def;
}

export function toolDefinitions(names: readonly ToolName[]): ToolDefinition[] {
  return names.map(toolDefinition);
}
