/**
 * Runs one tool call of a model (design 7.3 `execTool`): looks the tool up in the run's tool access
 * (a tool of a group that is not loaded is granted or refused there, design 7.4), validates the
 * arguments the model sent (untrusted: see `sanitizeArguments`) against the tool's strict schema,
 * runs the handler, shapes the result (text of people wrapped in `<untrusted>`, 25 rows, 4,000
 * tokens: `tools/exec.ts`), records it in the run's `ToolResultLog` and returns the text the model is
 * sent back. Calls run one at a time in the order the model gave them.
 *
 * Expected failures (an unknown tool, bad arguments, a handler that reports an error) come back to
 * the model as a JSON result with an `error` field; the model may correct itself. A handler that
 * throws is a bug: the model is told only that the tool failed, and the exception goes to the
 * caller's `logError`, never into the prompt or the log.
 */
import { zodFieldErrors } from '../../shared/commands/common.js';
import type { FieldError } from '../../shared/errors.js';
import type { CanonicalToolCall } from '../providers/types.js';
import { TOOL_RESULT_MAX_TOKENS } from './context-fit.js';
import { sanitizeArguments } from './tool-registry.js';
import type { ToolAccess, ToolContext, ToolOutcome, ToolRegistry } from './run-types.js';
import type { ToolResultLog } from './tool-result-log.js';
import { shapeResult } from './tools/exec.js';

/** Most field errors sent back for one bad call. */
const MAX_FIELD_ERRORS = 20;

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
  /** The write limits refused the call (see `ToolOutcomeBase.rateLimited`). */
  rateLimited?: true;
  /** The result was cut (rows or tokens) before it was returned. */
  truncated: boolean;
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
  /** Which tools the run may call now; a call to another is granted or refused here. */
  access: ToolAccess;
  ctx: ToolContext;
  /** The most estimated tokens the result may take (default 4,000, `TOOL_RESULT_MAX_TOKENS`). */
  capTokens?: number;
  /** Every result is recorded here, the errors too. */
  log?: ToolResultLog;
  logError?: (error: unknown) => void;
}

function reportFailure(input: ToolExecInput, e: unknown): void {
  try {
    input.logError?.(e);
  } catch {
    // A failing logger must not end the run.
  }
}

function errorRun(failed: { content: string; summary: string }, invalidArguments = false): ToolRun {
  return { ...failed, status: 'error', invalidArguments, wrote: 0, truncated: false };
}

/** Runs the call and records its result in the run's `ToolResultLog`, whatever the outcome. */
export async function execTool(input: ToolExecInput): Promise<ToolRun> {
  const run = await runCall(input);
  input.log?.record({
    callId: input.call.id,
    name: input.call.name,
    status: run.status,
    content: run.content,
    truncated: run.truncated,
  });
  return run;
}

async function runCall(input: ToolExecInput): Promise<ToolRun> {
  const { call, registry, access, ctx } = input;
  let tool = access.names().includes(call.name) ? registry.get(call.name) : undefined;
  if (tool === undefined) {
    // Not offered: a tool of a group that is not loaded is granted (or refused) by the access.
    const admission = access.admit(call.name);
    if (!admission.ok) return errorRun(failure(admission.error, admission.message));
    tool = registry.get(call.name);
  }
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
    reportFailure(input, e);
    return errorRun(failure('internal', 'The tool failed. Do not retry it.'));
  }
  const shaped = shapeResult(outcome, input.capTokens ?? TOOL_RESULT_MAX_TOKENS);
  if (!shaped.ok) {
    reportFailure(input, new Error('A tool result could not be serialized.'));
    return errorRun(failure('internal', 'The tool failed. Do not retry it.'));
  }
  const run: ToolRun = {
    content: shaped.content,
    status: outcome.isError === true ? 'error' : 'done',
    summary: outcome.summary ?? (outcome.isError === true ? 'error' : 'ok'),
    invalidArguments: false,
    wrote: Math.max(0, outcome.wrote ?? 0),
    truncated: shaped.truncated,
  };
  if (outcome.proposalId !== undefined) run.proposalId = outcome.proposalId;
  if (outcome.rateLimited === true) run.rateLimited = true;
  return run;
}
