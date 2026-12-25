/**
 * The tool registry seam (design 7.4): name to Zod schema and handler. P3-22 and P3-23 register
 * their tools here; the loop only asks `get` and `definitions`. Also the one place that reads the
 * arguments a model sent, which are untrusted (REQ-TOOL-06).
 */
import { z } from 'zod';
import type { JsonSchema, ToolDefinition } from '../providers/types.js';
import type { ToolAccess, ToolRegistry, ToolSpec } from './run-types.js';

const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** `z.toJSONSchema` of a tool's arguments without the `$schema` key (providers refuse it). */
export function parametersOf(schema: z.ZodType): JsonSchema {
  const json = z.toJSONSchema(schema, { io: 'input' }) as JsonSchema;
  delete json.$schema;
  return json;
}

/** True for a strict Zod object: unknown keys fail instead of being stripped (REQ-TOOL-06). */
function isStrictObject(schema: z.ZodType): boolean {
  return schema instanceof z.ZodObject && schema._zod.def.catchall instanceof z.ZodNever;
}

/**
 * Builds a registry. A duplicate or badly named tool, or arguments that are not a strict object
 * (a made-up argument would be dropped without the model hearing of it), is a bug of the
 * registering code and throws.
 */
export function createToolRegistry(tools: readonly ToolSpec[]): ToolRegistry {
  const byName = new Map<string, ToolSpec>();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`Invalid tool name: ${tool.name}`);
    if (byName.has(tool.name)) throw new Error(`Duplicate tool: ${tool.name}`);
    if (!isStrictObject(tool.schema)) {
      throw new Error(`The arguments of tool ${tool.name} must be a strict Zod object`);
    }
    byName.set(tool.name, tool);
  }
  return {
    get: (name) => byName.get(name),
    definitions: (names) =>
      names.flatMap((name): ToolDefinition[] => {
        const tool = byName.get(name);
        if (tool === undefined) return [];
        return [
          {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters ?? parametersOf(tool.schema),
          },
        ];
      }),
  };
}

export const emptyToolRegistry: ToolRegistry = createToolRegistry([]);

/** Keys that must never be read from model output: they address the prototype chain. */
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** Deepest nesting `sanitizeArguments` walks (the provider layer already cuts at 64). */
const MAX_DEPTH = 64;

/**
 * A copy of parsed tool arguments without any own `__proto__`, `constructor` or `prototype` key at
 * any depth, so that a hostile `{"__proto__": {...}}` is ignored before the Zod check and can
 * never reach a handler (JSON.parse makes `__proto__` an own property, which a later merge or
 * assignment would turn into a prototype write). Arrays and plain objects are copied; anything
 * deeper than 64 levels returns `undefined`.
 */
export function sanitizeArguments(value: unknown, depth = 0): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    for (const item of value as unknown[]) {
      const clean = sanitizeArguments(item, depth + 1);
      if (clean === undefined && typeof item === 'object' && item !== null) return undefined;
      copy.push(clean);
    }
    return copy;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    const item = (value as Record<string, unknown>)[key];
    const clean = sanitizeArguments(item, depth + 1);
    if (clean === undefined && typeof item === 'object' && item !== null) return undefined;
    copy[key] = clean;
  }
  return copy;
}

const NO_SUCH_TOOL = 'No tool with that name is available. Use one of the tools listed.';

/**
 * The access of a task with a fixed tool set: the names it was given, never more. A call to any
 * other name is `unknown_tool`, and `request_tools` loads nothing. The loop's default, and what
 * every task but `chat` uses (design 7.4).
 */
export function fixedToolAccess(names: readonly string[]): ToolAccess {
  const list = [...new Set(names)];
  return {
    names: () => list,
    fit: () => false,
    admit: () => ({ ok: false, error: 'unknown_tool', message: NO_SUCH_TOOL }),
    requestGroups: (groups) => ({
      granted: [],
      refused: groups.map((group) => ({
        group,
        reason: 'This task cannot load more tools.',
      })),
      tools: list,
      capped: false,
    }),
  };
}
