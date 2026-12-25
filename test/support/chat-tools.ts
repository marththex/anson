// The 13 tools a chat run starts with (design 7.4: groups `read` and `metrics` plus `request_tools`),
// taken from the real registry of P3-22 (P3-21 wrote them by hand before it existed). A fresh copy
// on every call, in reverse table order, so tests can prove the canonical form (sorted by name) and
// can pad descriptions without touching the registry.
import { TASK_TOOLS } from '../../src/server/anson/tools/groups';
import { toolDefinitions } from '../../src/server/anson/tools/catalog';
import type { ToolDefinition } from '../../src/server/providers/types';

export function chatTools(): ToolDefinition[] {
  return structuredClone(toolDefinitions(TASK_TOOLS.chat)).reverse();
}
