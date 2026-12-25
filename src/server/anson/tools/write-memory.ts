/**
 * The memory write tools of Anson (design 7.4, 8.1, REQ-TOOL-09): `remember` and `forget`. Anson's
 * memory is the one thing that persists into every later prompt, so neither tool can apply: the
 * `remember` action type is never `auto` and no quote confirms it, so the pipeline always turns the
 * call into a proposal that a person approves (`memory.remember` and `memory.forget` refuse an
 * Anson call that was not approved, as a second line). Neither tool takes a quote. `forget` names an
 * entry by id; an id of another board is `not_found` (the command reads it on the run's board only).
 */
import type { ToolHandler } from './index.js';
import { BoardLookup, pick, precheck, write } from './write-common.js';

export const remember: ToolHandler<'remember'> = async (args, ctx) => {
  const refused = await precheck(ctx, 'remember', args, new BoardLookup(ctx));
  if (refused !== undefined) return refused;
  return write(ctx, {
    command: 'memory.remember',
    reason: args.reason,
    input: { kind: args.kind, text: args.text },
    describe: (value) => pick(value, ['memoryId', 'version']),
  });
};

export const forget: ToolHandler<'forget'> = async (args, ctx) => {
  const refused = await precheck(ctx, 'forget', args, new BoardLookup(ctx));
  if (refused !== undefined) return refused;
  return write(ctx, {
    command: 'memory.forget',
    reason: args.reason,
    input: { memoryId: args.memoryId },
    describe: (value) => pick(value, ['memoryId', 'version']),
  });
};

/** The handlers of this file, by tool name. */
export const MEMORY_WRITE_HANDLERS = { remember, forget } as const;
