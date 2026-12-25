/**
 * Types of the agent loop (design 7.1, 7.3): the task a run carries out, what the loop is given
 * (`RunDeps`), the three seams the later tasks plug into (the context builder of P3-21, the read
 * tools of P3-22 and the write tools of P3-23), and what it reports. No behaviour lives here.
 */
import type { z } from 'zod';
import type { Clock } from '../../shared/clock.js';
import type { CommandError } from '../../shared/errors.js';
import type { Result } from '../../shared/result.js';
import type { AnsonServices } from '../commands/anson-actor.js';
import type { AnsonTrigger, CommandContext } from '../commands/types.js';
import type { Pool } from '../db/pool.js';
import type { Calibration } from '../providers/estimate.js';
import type { ModelError } from '../providers/errors.js';
import type { ModelClient } from '../providers/model-client.js';
import type { JsonSchema, ModelTier, ToolDefinition } from '../providers/types.js';
import type { RunMessage } from './history.js';
import type { ToolResultLog } from './tool-result-log.js';
import type { RunErrorInfo } from './safe-error.js';
import type { TierResolver, TierSetup } from './tiers.js';

export type RunStatus = 'succeeded' | 'failed' | 'cancelled' | 'budget_exceeded' | 'paused';

/** What a run is asked to do. The starting tier is the task template's (design 7.2). */
export interface TaskSpec {
  /** `anson_runs.task`, 1 to 64 characters: `chat`, `standup`, ... */
  name: string;
  boardKey: string;
  /** The starting tier; a failed structured reply moves the task up from here. */
  tier: ModelTier;
  /**
   * What set the run going. For a `request` the ref is the id of the stored user message
   * (`anson_messages`, role `user`) that the run answers: the only text Anson's writes may be
   * confirmed against (design 7.6). Scheduled and event runs carry their own ref (a job id, an
   * event id).
   */
  trigger: AnsonTrigger;
  /** The thread the run answers in; its messages are stored there. Null for a run with no thread. */
  conversationId?: string | null;
  /** The names of the registry's tools this task may call (design 7.4). None by default. */
  tools?: readonly string[];
  /**
   * Structured output (writer and triage tasks, planner sub-tasks): the reply is validated with
   * this Zod schema, retried once on the same tier and then on the next one (design 7.3). A
   * structured run is not offered tools.
   */
  responseSchema?: { name: string; schema: z.ZodType };
  /**
   * The interview's question cap (design 7.4; `tasks/interview.ts`): `asked` questions were asked in
   * earlier replies of the thread, and the loop holds every reply of this run to `max` in total.
   */
  questionCap?: { max: number; asked: number };
  /** Stream the reply to `deps.emit` as it arrives (chat runs). */
  stream?: boolean;
  /** The task's own text, the first user message of a run that has no thread (a scheduled run). */
  input?: string;
  /**
   * Set for a sub-task of the sub-task tools (P3-25): this run is a child of the run `runId`. It is
   * silent (no notice in the board channel, no event: only the caller decides what the person
   * sees), its budget guard reads the caller's tokens (the caller's per-run budget is the limit,
   * so a child never has a budget of its own), and the tokens of each of its calls are added to the
   * caller's row at once and reported to `charge` (the caller's in-memory totals).
   */
  subtaskOf?: {
    runId: string;
    charge?: (usage: { input: number; output: number; cached: number }) => void;
  };
}

/** Events a chat run sends to its client (design 7.1). `delta` text is provisional. */
export type RunEvent =
  | { type: 'run'; runId: string }
  | { type: 'delta'; text: string }
  | {
      type: 'tool';
      callId: string;
      name: string;
      status: 'started' | 'done' | 'error';
      summary: string;
    }
  | { type: 'proposal'; id: string }
  | { type: 'notice'; text: string }
  | { type: 'message'; id: string }
  | { type: 'done'; status: RunStatus };

/** The part of a pino logger the loop uses. Prompts, model replies and a provider error's
 * `bodyPrefix` are never logged at any level (`bodyPrefix` reaches only `onModelError`). */
export interface RunLogger {
  debug(fields: Record<string, unknown>, message: string): void;
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

// ---------------------------------------------------------------------------------------------
// Seam 1: the context builder (P3-21 replaces the default).
// ---------------------------------------------------------------------------------------------

export interface ContextRequest {
  task: TaskSpec;
  runId: string;
  boardId: string;
  tier: ModelTier;
  setup: TierSetup;
  /** The stored turns of the thread before this run, oldest first (the trigger message is last). */
  history: readonly RunMessage[];
  /** This run's own turns so far (assistant turns, tool results, feedback). */
  transcript: readonly RunMessage[];
  /** The tools this task may call, as the model sees them. Empty for a structured run. */
  tools: readonly ToolDefinition[];
  responseSchema?: { name: string; schema: JsonSchema };
  /** The loop's calibration instance, so the builder and the budget count alike (design 7.5). */
  calibration?: Calibration;
}

export interface BuiltContext {
  /** Never empty (the client refuses an empty system prompt). */
  system: string;
  messages: RunMessage[];
  /**
   * The tool definitions to send, in the canonical form of design 7.5 (sorted by name, keys in a
   * fixed order). When absent the loop sends `ContextRequest.tools` as it got them.
   */
  tools?: ToolDefinition[];
  /**
   * The calibrated estimate of the fixed part of this prompt (blocks 1 to 5 and the tools), which
   * must stay within half of `usable` (`fixedPartFits`). The loop gives it to the tool access
   * (`ToolFit`) so that `request_tools` refuses a group by the same rule (design 7.5).
   */
  fixedTokens?: number;
  cacheKey?: string;
}

/** An expected failure of the builder (nothing fits): the run ends `failed` with this code and
 * the message as its notice. */
export interface ContextFailure {
  code: string;
  message: string;
}

export type ContextBuilder = (
  input: ContextRequest,
) => Result<BuiltContext, ContextFailure> | Promise<Result<BuiltContext, ContextFailure>>;

// ---------------------------------------------------------------------------------------------
// Seam 2: tools (P3-22 reads, P3-23 writes).
// ---------------------------------------------------------------------------------------------

/**
 * What a tool handler returns: either `content` (compact JSON text) or `value` (a JSON-able value,
 * in which text written by people is a `UserText` that `execTool` wraps in `<untrusted>`). Either
 * way `execTool` caps it at 25 rows and 4,000 estimated tokens (design 7.4). Everything but the
 * result is for the loop and the run's client.
 */
export type ToolOutcome = ToolOutcomeBase &
  ({ content: string; value?: never } | { value: unknown; content?: never });

export interface ToolOutcomeBase {
  /** The model gets this as an error (the call did not do what was asked). */
  isError?: boolean;
  /** Board changes this call made (counted in `anson_runs.writes`). */
  wrote?: number;
  /** Set when the call became a proposal; the client is told with a `proposal` event. */
  proposalId?: string;
  /** The write limits refused the call (`rate_limited`). The loop ends a run that is refused 3
   * times with a notice (design 7.6, REQ-TOOL-04#2). */
  rateLimited?: true;
  /** A short line for the run's `tool` event. No free text from users. */
  summary?: string;
}

/** What a handler is given: who runs it and how to write as this run. */
export interface ToolContext {
  runId: string;
  boardId: string;
  boardKey: string;
  /** The task this run carries out (`TaskSpec.name`): the write tools hold each task to its own
   * limits (design 7.4). Set by the loop, never by a tool argument. */
  taskName: string;
  /**
   * The person whose thread this run answers, or null for a run of the board itself (the board
   * channel, a job). The read tools show what this person may read (REQ-TOOL-09#4: a Viewer sees no
   * memory text); null reads as the system does, as `loadThread` does for the prompt. Set by the
   * loop from the stored conversation, never by a tool argument.
   */
  readerId: string | null;
  /** The task's trigger type (`request`, `schedule`, ...): a `request` run must have a reader. */
  triggerType: string;
  pool: Pool;
  clock: Clock;
  /** Aborted when the person cancels the run. */
  signal: AbortSignal;
  /** Adds tokens a sub-task of this run spent to the run's own totals (P3-25, `TaskSpec.subtaskOf`). */
  chargeSubtask?: (usage: { input: number; output: number; cached: number }) => void;
  /** Which tools this run may call now; `request_tools` asks it for more groups. */
  access: ToolAccess;
  /**
   * A command context for one write of this run, with Anson as the actor, this run's id and
   * trigger, and the user's request message when the run answers one (never anything a tool or a
   * comment said). `reason` is the model's own one-line reason; `confirmsUserRequest` its quote.
   */
  commandContext(call?: { reason?: string; confirmsUserRequest?: string }): CommandContext;
}

export interface ToolSpec {
  /** snake_case, as the model sees it. */
  name: string;
  description: string;
  /** The arguments, a strict Zod object. A failed parse is sent back to the model. */
  schema: z.ZodType;
  /** The JSON schema shown to the model; derived from `schema` when omitted. */
  parameters?: JsonSchema;
  handler(args: unknown, ctx: ToolContext): Promise<ToolOutcome>;
}

/** The numbers of the prompt just built that a group request is checked against (design 7.4, 7.5). */
export interface ToolFit {
  /** `usable(effective, maxOutputTokens)` of the tier's window. */
  usable: number;
  /** The calibrated estimate of the fixed part of the prompt just built. */
  fixedTokens: number;
  /** The loop's calibration of this tier: `ceil(raw × ratio)`. */
  calibrate(raw: number): number;
}

export type ToolAdmission =
  { ok: true } | { ok: false; error: 'unknown_tool' | 'tools_unavailable'; message: string };

export interface GroupRequest {
  /** Groups loaded by this request. */
  granted: string[];
  /** Groups refused, each with a plain reason for the model. */
  refused: { group: string; reason: string }[];
  /** Every tool name the run may call now. */
  tools: string[];
  /** The request was refused whole (the cap of 3 requests); `refused` then holds every group. */
  capped: boolean;
}

/**
 * Which tools one run may call (design 7.4). The loop reads `names()` at the start of every step and
 * `admit` for every call to a tool that is not in it, so a group granted in the middle of a run is
 * callable at once and offered from the next step on. A fixed task has a fixed set (`fixedToolAccess`);
 * a chat run grows its set (`createChatToolAccess`).
 */
export interface ToolAccess {
  /** The names the model is offered now. */
  names(): readonly string[];
  /**
   * Called after each build with the sizes of the prompt just built. Applies the pre-grants that
   * fit (once) and returns true when the set changed, so the loop builds the prompt again.
   */
  fit(fit: ToolFit): boolean;
  /** A call to a tool that is not offered: grants its group (auto-grant) or says why not. */
  admit(name: string): ToolAdmission;
  /** The `request_tools` tool: loads groups for the rest of the run. */
  requestGroups(groups: readonly string[]): GroupRequest;
}

export interface ToolRegistry {
  get(name: string): ToolSpec | undefined;
  /** Definitions of the named tools that exist, in the given order. */
  definitions(names: readonly string[]): ToolDefinition[];
}

// ---------------------------------------------------------------------------------------------
// The loop's inputs and outputs.
// ---------------------------------------------------------------------------------------------

export interface RunDeps {
  /** The runtime pool (`anson_app`). */
  pool: Pool;
  client: Pick<ModelClient, 'complete' | 'stream'>;
  /** The only source of time: run times, call times and the day of the daily budget. */
  clock: Clock;
  /** Which provider and model a tier maps to, read at each call. */
  tiers: TierResolver;
  /** Default: no tools. */
  tools?: ToolRegistry;
  /**
   * Makes the tool access of one run (default: the fixed set `task.tools`). `requestText` is the
   * user message the run answers, for the keyword pre-grants of a chat run (design 7.4). A structured
   * run is never offered tools.
   */
  toolAccess?: (input: { task: TaskSpec; runId: string; requestText?: string }) => ToolAccess;
  /** Every tool result of the run is recorded here (design 7.8); default: a log of the run's own. */
  resultLog?: ToolResultLog;
  /** Default: `defaultContextBuilder`. */
  context?: ContextBuilder;
  /** Per-tier token ratios (design 7.5.1); default: one in-memory instance per process. */
  calibration?: Calibration;
  /** Aborted by the person's cancel (the HTTP layer). Checked before every step and every tool. */
  signal?: AbortSignal;
  /** Longest one model call may take in total, heartbeats or not. Default `CALL_WALL_CLOCK_MS`. */
  callTimeoutMs?: number;
  /** Receives the events of a chat run; it must not throw (a throw is ignored). */
  emit?: (event: RunEvent) => void;
  /**
   * Called with the (already redacted) error of each failed model call that is not a cancel, before
   * the run decides what to do with it. The chat service shows its message to Admins only; the
   * `bodyPrefix` is sensitive and is never logged by the loop above `debug`. Must not throw.
   */
  onModelError?: (error: ModelError) => void;
  /** Replaces the write limiter, the proposal store or the approval check of the pipeline (tests). */
  anson?: AnsonServices;
  logger?: RunLogger;
  /**
   * Receives unexpected failures (a bug in the loop or in a tool handler, a run row that could not
   * be closed) as a name, a short code, the run id and the tool, never the exception itself: its
   * message can quote a prompt or a model reply (`safe-error.ts`).
   */
  logError?: (info: RunErrorInfo) => void;
  requestId?: string;
}

export interface RunResult {
  runId: string;
  status: RunStatus;
  /** Why a run did not succeed (`max_steps`, `schema_failed`, `provider_context_overflow`, ...). */
  errorCode: string | null;
  steps: number;
  /** The tier the run ended on (higher than `anson_runs.tier` after a move up). */
  tier: ModelTier;
  tokensIn: number;
  tokensOut: number;
  tokensCached: number;
  /** True when some call's numbers are our estimate because the provider sent no usage. */
  usageEstimated: boolean;
  writes: number;
  /** The final reply text, or null when the run did not finish with one. */
  text: string | null;
  /** The validated value of a structured run. */
  value?: unknown;
  /** The stored final assistant message, when the run has a thread. */
  messageId: string | null;
  /** The notice posted for a run that ended short (`failed`, `budget_exceeded`, `paused`). */
  notice: string | null;
}

export type RunOutcome = Result<RunResult, CommandError>;
