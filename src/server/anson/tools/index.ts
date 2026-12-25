/**
 * The tool registry of Anson (design 7.4, REQ-TOOL-01): the fixed list of `catalog.ts`, each tool
 * with its strict Zod arguments converted to JSON Schema, plus the handlers plugged in by the tasks
 * that own them (the read tools of P3-24, the write tools of P3-23). A tool with no handler yet
 * answers `not_available`; `request_tools` is built in here because it only talks to the run's
 * tool access. `groups.ts` holds the groups, the per-task table and the chat access; `exec.ts` what
 * happens to a result; `pregrant.ts` the keyword rules.
 */
import { createToolRegistry } from '../tool-registry.js';
import type { ToolContext, ToolOutcome, ToolRegistry, ToolSpec } from '../run-types.js';
import { TOOL_CATALOG, TOOL_NAMES, toolDefinition } from './catalog.js';
import type { ToolArgs, ToolName } from './catalog.js';
import { systemText } from './exec.js';

export {
  isToolName,
  TOOL_CATALOG,
  TOOL_NAMES,
  toolDefinition,
  toolDefinitions,
  toolsOfGroup,
} from './catalog.js';
export type { ToolArgs, ToolEntry, ToolName } from './catalog.js';
export {
  ALL_GROUPS_MAX_TOKENS,
  CHAT_GROUPS,
  CHAT_START_GROUPS,
  chatToolBudget,
  chatToolNames,
  createAnsonToolAccess,
  createChatToolAccess,
  isTaskName,
  MAX_GROUP_REQUESTS,
  TASK_NAMES,
  TASK_TOOLS,
  TOOLS_MAX_TOKENS,
} from './groups.js';
export type { ChatGroup, TaskName, ToolGroup } from './groups.js';
export { userText, UserText, systemText, SystemText, wrapText } from './exec.js';

/** A tool's handler: the arguments are already validated and typed. */
export type ToolHandler<N extends ToolName> = (
  args: ToolArgs<N>,
  ctx: ToolContext,
) => Promise<ToolOutcome>;

/** The handlers plugged into the registry; a tool without one answers `not_available`. */
export type ToolHandlers = { [N in ToolName]?: ToolHandler<N> };

const NOT_AVAILABLE: ToolOutcome = {
  value: {
    error: 'not_available',
    message: systemText('This tool is not available yet. Tell the user you cannot do this now.'),
  },
  isError: true,
  summary: 'not_available',
};

/** `request_tools`: loads groups for the rest of the run, or says why it cannot (design 7.4). */
const requestTools: ToolHandler<'request_tools'> = (args, ctx) => {
  const result = ctx.access.requestGroups(args.groups);
  const failed = result.granted.length === 0 && result.refused.length > 0;
  if (failed) {
    const first = result.refused[0];
    return Promise.resolve({
      value: {
        error: 'tools_unavailable',
        message: systemText(first?.reason ?? 'These tool groups cannot be loaded.'),
        refused: result.refused.map((r) => r.group),
        tools: result.tools,
      },
      isError: true,
      summary: result.capped ? 'request_limit' : 'tools_unavailable',
    });
  }
  return Promise.resolve({
    value: {
      loaded: result.granted,
      ...(result.refused.length > 0
        ? {
            refused: result.refused.map((r) => ({
              group: r.group,
              reason: systemText(r.reason),
            })),
          }
        : {}),
      tools: result.tools,
    },
    summary: result.granted.length > 0 ? 'granted' : 'loaded',
  });
};

/**
 * The registry of every tool. `handlers` are the real implementations (P3-23, P3-24); the loop sees
 * only `get` and `definitions`. Which tools a run may call is the task's access, not the registry.
 */
export function createAnsonToolRegistry(handlers: ToolHandlers = {}): ToolRegistry {
  const specs: ToolSpec[] = TOOL_NAMES.map((name) => {
    const entry = TOOL_CATALOG[name];
    const given =
      name === 'request_tools' ? (requestTools as ToolHandler<ToolName>) : handlers[name];
    const handler = given as
      ((args: unknown, ctx: ToolContext) => Promise<ToolOutcome>) | undefined;
    return {
      name,
      description: entry.description,
      schema: entry.schema,
      parameters: toolDefinition(name).parameters,
      handler: handler ?? (() => Promise.resolve(NOT_AVAILABLE)),
    };
  });
  return createToolRegistry(specs);
}
