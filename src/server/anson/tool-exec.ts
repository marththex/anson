/**
 * Runs one tool call of a model (design 7.3 `execTool`): looks the tool up in the task's allowed
 * subset, validates the arguments the model sent (untrusted: see `sanitizeArguments`), runs the
 * handler and turns whatever happens into the text the model is sent back. Calls run one at a time
 * in the order the model gave them.
 *
 * Expected failures (an unknown tool, bad arguments, a handler that reports an error) come back to
 * the model as a JSON result with an `error` field; the model may correct itself. A handler that
 * throws is a bug: the model is told only that the tool failed, and the exception goes to the
 * caller's `logError`, never into the prompt or the log.
 */
import { zodFieldErrors } from '../../shared/commands/common.js';
import type { FieldError } from '../../shared/errors.js';
import type { CanonicalToolCall } from '../providers/types.js';
import { sanitizeArguments } from './tool-registry.js';
import type { ToolContext, ToolOutcome, ToolRegistry } from './run-types.js';

/** Most field errors sent back for one bad call. */
const MAX_FIELD_ERRORS = 20;

/** A result longer than this is replaced by an error: the tool should have capped it (design 7.4). */
export const MAX_TOOL_RESULT_CHARS = 64_000;

export interface ToolRun {
  /** The text sent back to the model as the result of the call. */
  content: string;
  status: 'done' | 'error';
  /** For the run's `tool` event. */
  summary: string;
  /** The call's arguments did not pass validation (the model gets the fields back). */
  invalidArguments: boolean;
  wrote: number;
  proposalId?: string;
}

function failure(
  error: string,
  message: string,
  extra: { fields?: FieldError[] } = {},
): { content: string; summary: string } {
  return { content: JSON.stringify({ error, message, ...extra }), summary: error };
}

export interface ToolExecInput {
  call: CanonicalToolCall;
  registry: ToolRegistry;
  /** The names the task may call. */
  allowed: ReadonlySet<string>;
  ctx: ToolContext;
  logError?: (error: unknown) => void;
}

function errorRun(failed: { content: string; summary: string }, invalidArguments = false): ToolRun {
  return { ...failed, status: 'error', invalidArguments, wrote: 0 };
}

export async function execTool(input: ToolExecInput): Promise<ToolRun> {
  const { call, registry, allowed, ctx } = input;
  const tool = allowed.has(call.name) ? registry.get(call.name) : undefined;
  if (tool === undefined) {
    return errorRun(
      failure('unknown_tool', 'No tool with that name is available. Use one of the tools listed.'),
    );
  }
  if (typeof call.arguments === 'string') {
    return errorRun(
      failure('validation_failed', 'The arguments were not a valid JSON object.'),
      true,
    );
  }
  const args = sanitizeArguments(call.arguments);
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return errorRun(
      failure(
        'validation_failed',
        'The arguments must be a JSON object, nested no deeper than 64 levels.',
      ),
      true,
    );
  }
  const parsed = tool.schema.safeParse(args);
  if (!parsed.success) {
    return errorRun(
      failure('validation_failed', 'The arguments do not match the tool.', {
        fields: zodFieldErrors(parsed.error).slice(0, MAX_FIELD_ERRORS),
      }),
      true,
    );
  }
  let outcome: ToolOutcome;
  try {
    outcome = await tool.handler(parsed.data, ctx);
  } catch (e) {
    try {
      input.logError?.(e);
    } catch {
      // A failing logger must not end the run.
    }
    return errorRun(failure('internal', 'The tool failed. Do not retry it.'));
  }
  if (outcome.content.length > MAX_TOOL_RESULT_CHARS) {
    return errorRun(
      failure('result_too_large', 'The result was too large to return. Ask for less.'),
    );
  }
  const run: ToolRun = {
    content: outcome.content,
    status: outcome.isError === true ? 'error' : 'done',
    summary: outcome.summary ?? (outcome.isError === true ? 'error' : 'ok'),
    invalidArguments: false,
    wrote: Math.max(0, outcome.wrote ?? 0),
  };
  if (outcome.proposalId !== undefined) run.proposalId = outcome.proposalId;
  return run;
}
