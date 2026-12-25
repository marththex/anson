/**
 * The agent loop (design 7.3): a hand-written `runTask`, no framework. A run is one `anson_runs`
 * row, written first. Each step asks the guard (cancel, pause, token budgets), builds the prompt
 * through the injected context builder, makes one model call (outside any database transaction),
 * records the call and its tokens, stores the assistant turn, and runs the tool calls it holds one
 * after the other through the injected tool registry. Anson's writes go through the command pipeline
 * with this run's id (tools call `ctx.commandContext()`), so everything it changes is in "What
 * Anson did" and can be undone.
 *
 * Failures: a structured reply or tool arguments that do not validate are sent back and retried
 * once on the same tier, then the task moves up one tier (triage to writer to planner); a planner
 * that still fails ends the run `failed`. Provider failures end the run `failed` (a Responses
 * `failed` reply with a transient code is tried once more), a context overflow ends it with
 * guidance, a cancel ends it `cancelled` and is never counted as a provider failure. Whatever
 * ends a run short leaves its committed changes in place and posts a notice saying what was left.
 */
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import {
  requestMessageFromStoredUserMessage,
  type UserRequestMessage,
} from '../commands/request-message.js';
import { poolQueryable } from '../commands/context.js';
import type { Queryable } from '../commands/context.js';
import type { CommandContext } from '../commands/types.js';
import {
  createCalibration,
  detectTruncation,
  effectiveWindow,
  shouldExclude,
  usable,
} from '../providers/estimate.js';
import type { Calibration } from '../providers/estimate.js';
import { failureKind } from '../providers/errors.js';
import type { ModelError } from '../providers/errors.js';
import { toStrictSchema } from '../providers/schema.js';
import type {
  ModelRequest,
  ModelResponse,
  ModelTier,
  ModelUsage,
  JsonSchema,
  ToolDefinition,
} from '../providers/types.js';
import {
  budgetNotice,
  callEstimate,
  chargeUsage,
  estimateOutputTokens,
  estimateRequest,
  sumUsage,
  usageTotal,
} from './budget.js';
import type { ChargedUsage } from './budget.js';
import { defaultContextBuilder } from './context-default.js';
import {
  decideDraftFallback,
  DRAFT_FALLBACK_INSTRUCTION,
  DRAFT_FALLBACK_NOTICE,
} from './draft-fallback.js';
import { cutUnits } from './text-cut.js';
import { guard } from './guard.js';
import type { GuardStop } from './guard.js';
import { assistantParts, forTarget, messagesFromRow, repairToolPairs, textOf } from './history.js';
import type { Origin, RunMessage } from './history.js';
import { CALL_WALL_CLOCK_MS, callModel } from './model-call.js';
import type { Reply } from './model-call.js';
import {
  addRunUsage,
  addRunWrites,
  appendMessage,
  closeRun,
  insertRun,
  loadBoardChannelId,
  loadBoardRunInfo,
  loadConversation,
  loadGuardInputs,
  loadHistoryRows,
  loadTriggerMessage,
  recordModelCalls,
} from './runs-repo.js';
import type { CallRow, StoredConversation } from './runs-repo.js';
import type {
  BuiltContext,
  ContextBuilder,
  RunDeps,
  RunEvent,
  RunLogger,
  RunOutcome,
  RunResult,
  RunStatus,
  TaskSpec,
  ToolAccess,
  ToolContext,
  ToolFit,
} from './run-types.js';
import { describeError } from './safe-error.js';
import { execTool } from './tool-exec.js';
import type { ToolRun } from './tool-exec.js';
import { emptyToolRegistry, fixedToolAccess } from './tool-registry.js';
import { REDACTED_TOOLS, ToolResultLog } from './tool-result-log.js';
import { resultLimits, StepResults } from './tools/exec.js';
import { isTaskName, TASK_TOOLS } from './tools/groups.js';
import {
  countQuestions,
  cutQuestions,
  INTERVIEW_ENOUGH_TEXT,
  INTERVIEW_TASK_NAME,
  overCapInstruction,
  questionNote,
} from './tasks/interview.js';
import type { StepGate } from './tools/exec.js';
import { calibrationKey, maxSteps, nextTier, poolTierResolver } from './tiers.js';
import type { TierSetup } from './tiers.js';

export { CALL_WALL_CLOCK_MS };

/** The newest stored messages of a thread that a run replays. The context builder trims further. */
export const MAX_HISTORY_ROWS = 200;

/** The ratios of this process (design 7.5.1), shared by every run unless a caller passes its own. */
export const sharedCalibration: Calibration = createCalibration();

/** Longest partial answer kept, in UTF-16 units. */
const MAX_PARTIAL_UNITS = 20_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const noopLogger: RunLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** Fixed texts of the notices a run posts. Counts only; never model, user or provider text. */
const NOTICE = {
  overflow:
    "The conversation no longer fits the model's context window, so Anson stopped. Start a new conversation, or raise the context window of this model in Settings if it supports more.",
  provider_auth:
    "The model provider did not accept Anson's credentials, so Anson stopped. An Admin can check the provider in Settings.",
  provider_timeout:
    'The model took too long to answer, so Anson stopped. Try again; an Admin can check the provider in Settings.',
  provider_error:
    'The model provider could not be reached or returned an error, so Anson stopped. Try again in a moment; an Admin can check the provider in Settings.',
  schema_failed:
    'The model kept answering in a format Anson could not use, even on the most capable model, so Anson stopped.',
  rate_limited:
    'Anson reached the limit on how many changes it may make and kept trying, so it stopped.',
  internal: 'Anson hit an unexpected error and stopped.',
  tier_unavailable:
    'Anson needed a more capable model, but none is connected for it. An Admin can connect one in Settings.',
} as const;

/** A run whose writes are refused by the limits this many times stops (design 7.6). */
const MAX_RATE_LIMITED = 3;

const changes = (writes: number): string =>
  writes === 0
    ? 'Nothing was changed on the board.'
    : `${writes} change${writes === 1 ? '' : 's'} already made stay${writes === 1 ? 's' : ''}.`;

interface Counters {
  steps: number;
  usage: ChargedUsage;
  writes: number;
}

export async function runTask(task: TaskSpec, deps: RunDeps): Promise<RunOutcome> {
  const db = poolQueryable(deps.pool);
  const board = await loadBoardRunInfo(db, task.boardKey);
  if (board === undefined) return err(commandError('not_found', 'Board not found.'));
  if (board.archived) return err(commandError('invalid_state', 'This board is archived.'));
  const setup = await deps.tiers(task.tier);
  if (setup === undefined) {
    return err(commandError('provider_error', `No model is connected for the ${task.tier} tier.`));
  }
  let conversation: StoredConversation | undefined;
  if (task.conversationId !== undefined && task.conversationId !== null) {
    conversation = await loadConversation(db, board.id, task.conversationId);
    if (conversation === undefined)
      return err(commandError('not_found', 'Conversation not found.'));
    if (conversation.archived) {
      return err(commandError('invalid_state', 'This conversation is archived.'));
    }
    // A request answers one person in their own thread. The board channel is read by every member:
    // a run must not store its tool results and replies there, and it has no request message.
    if (
      task.trigger.type === 'request' &&
      (conversation.kind === 'board' || conversation.userId === null)
    ) {
      return err(
        commandError(
          'invalid_state',
          'A request run needs a personal conversation, not the board channel.',
        ),
      );
    }
  }
  // A response schema that cannot be written in strict mode is a bug of the task template. It is
  // found before the run row exists, so a bad template never leaves a run `running`.
  let strictSchema: { name: string; schema: JsonSchema } | undefined;
  if (task.responseSchema !== undefined) {
    try {
      strictSchema = {
        name: task.responseSchema.name,
        schema: toStrictSchema(task.responseSchema.schema),
      };
    } catch (e) {
      deps.logger?.error({ name: describeError(e, '').name }, 'a task response schema is unusable');
      return err(commandError('internal', 'The response schema of this task cannot be used.'));
    }
  }
  // The run row first: from here on the run id is real (events, proposals and messages point at it),
  // and an Anson write whose run has no row on this board fails closed.
  const started = await insertRun(deps.pool, {
    boardId: board.id,
    conversationId: conversation?.id ?? null,
    triggerType: task.trigger.type,
    triggerRef: task.trigger.ref,
    task: task.name,
    tier: task.tier,
    startedAt: deps.clock.now(),
  });
  if (!started.ok) return started;
  const runId = started.value;
  const driver = new RunDriver(task, deps, board.id, runId, conversation, setup, strictSchema);
  return ok(await driver.drive());
}

/** The state of one run, and the loop that spends it. */
class RunDriver {
  private readonly log: RunLogger;
  private readonly db: Queryable;
  private readonly counters: Counters = {
    steps: 0,
    usage: { input: 0, output: 0, cached: 0, estimated: false },
    writes: 0,
  };
  private tier: ModelTier;
  private tierSetup: TierSetup;
  private stepsOnTier = 0;
  private formatFailures = 0;
  /** Calls the write limits refused in this run (design 7.6: the run stops at the third). */
  private rateLimited = 0;
  private transientRetried = false;
  /** The names of the tools this run has called (the draft fallback reads them). */
  private readonly calledTools = new Set<string>();
  /** The draft fallback has decided to act once (re-prompt, or notice when `create_item` is not offered): it never acts twice (design 7.4 rule 3). */
  private draftFallbackFired = false;
  /** The interview's questions so far (`TaskSpec.questionCap`): those of the thread and this run's. */
  private questionsAsked = 0;
  /** A reply over the question cap was sent back once; the second one is cut. */
  private questionReprompted = false;
  private history: RunMessage[] = [];
  private readonly transcript: RunMessage[] = [];
  private requestMessage: UserRequestMessage | undefined;
  private lastMessageId: string | null = null;
  /** Text streamed since the last reply that was stored: the part of an answer a stop would lose. */
  private partial = '';
  private finished: RunResult | undefined;
  private readonly strictSchema: { name: string; schema: JsonSchema } | undefined;
  /** Which tools the run may call; set when the loop starts (a chat's grows by group). */
  private access: ToolAccess = fixedToolAccess([]);
  private readonly resultLog: ToolResultLog;

  constructor(
    private readonly task: TaskSpec,
    private readonly deps: RunDeps,
    private readonly boardId: string,
    private readonly runId: string,
    private readonly conversation: StoredConversation | undefined,
    setup: TierSetup,
    strictSchema: { name: string; schema: JsonSchema } | undefined,
  ) {
    this.db = poolQueryable(deps.pool);
    this.log = safeLogger(deps.logger ?? noopLogger);
    this.tier = task.tier;
    this.tierSetup = setup;
    this.strictSchema = strictSchema;
    this.resultLog = deps.resultLog ?? new ToolResultLog();
  }

  /** Runs to the end and closes the run row, whatever happens. */
  async drive(): Promise<RunResult> {
    this.emit({ type: 'run', runId: this.runId });
    try {
      return await this.loop();
    } catch (e) {
      // A bug or an unrecoverable state (the database is gone): close the run so it does not stay
      // `running` for ever, and tell the caller's logger. The model is told nothing.
      this.reportError(e);
      this.log.error({ runId: this.runId }, 'run failed with an unexpected error');
      if (this.finished !== undefined) return this.finished;
      try {
        return await this.end('failed', 'internal', this.internalNotice());
      } catch {
        return this.result('failed', 'internal', null);
      }
    }
  }

  /** Tells the caller's `logError` what failed, as a name and ids only (never the exception). */
  private reportError(e: unknown, tool?: string): void {
    try {
      this.deps.logError?.(describeError(e, this.runId, tool));
    } catch {
      // A failing logger must not hide the failure.
    }
  }

  /** Read each time: the person can cancel at any moment (a property read once would be narrowed). */
  private isCancelled(): boolean {
    return this.deps.signal?.aborted === true;
  }

  private async isPaused(): Promise<boolean> {
    const inputs = await loadGuardInputs(this.db, this.boardId, this.runId, this.deps.clock.now());
    return inputs?.paused === true;
  }

  private internalNotice(): string {
    return `${NOTICE.internal} ${changes(this.counters.writes)}`;
  }

  // -------------------------------------------------------------------------------------------
  // The loop.
  // -------------------------------------------------------------------------------------------

  private async loop(): Promise<RunResult> {
    const { task, deps } = this;
    this.requestMessage = await this.loadRequestMessage();
    if (this.conversation !== undefined) {
      const rows = await loadHistoryRows(
        this.db,
        this.boardId,
        this.conversation.id,
        MAX_HISTORY_ROWS,
      );
      this.history = rows.flatMap(messagesFromRow);
    }
    const cap = task.questionCap;
    if (cap !== undefined) {
      this.questionsAsked = cap.asked;
      this.transcript.push({
        role: 'user',
        content: questionNote(Math.max(0, cap.max - cap.asked), cap.max),
      });
    }
    const registry = deps.tools ?? emptyToolRegistry;
    const access = this.makeAccess();
    this.access = access;
    const build = deps.context ?? defaultContextBuilder;
    const calibration = deps.calibration ?? sharedCalibration;

    for (;;) {
      // A cancel or a pause that came in while the last step's tools ran ends the run as that, not
      // as max_steps or a missing tier (a cancel is never counted as a failure).
      if (this.isCancelled()) return this.stopped({ kind: 'cancelled' });
      if (await this.isPaused()) return this.stopped({ kind: 'paused' });
      if (this.stepsOnTier >= maxSteps(this.tier)) {
        return this.end(
          'failed',
          'max_steps',
          `Anson stopped after ${this.counters.steps} steps without finishing. ${changes(this.counters.writes)} Try asking for something smaller.`,
        );
      }
      // The tier is read again at every step: an Admin can map it to another provider or model
      // between two steps, and the calls, the stored reasoning and the replay follow the mapping.
      const current = await deps.tiers(this.tier);
      if (current === undefined) {
        return this.end('failed', 'tier_unavailable', NOTICE.tier_unavailable);
      }
      this.tierSetup = current;
      const setup = current;
      const origin: Origin = { providerId: setup.providerId, model: setup.model };
      // A sub-task is held to its caller's per-run budget: it reads the caller's tokens, which
      // already hold what this child has spent (`persistRows`).
      const inputs = await loadGuardInputs(
        this.db,
        this.boardId,
        task.subtaskOf?.runId ?? this.runId,
        deps.clock.now(),
      );
      if (inputs === undefined) return this.end('failed', 'internal', this.internalNotice());
      const key = calibrationKey(setup);
      const room = usable(
        effectiveWindow(setup.contextWindow, setup.detectedContext),
        setup.maxOutputTokens,
      );
      const buildNow = async (): Promise<{
        built: Awaited<ReturnType<ContextBuilder>>;
        offered: ToolDefinition[];
      }> => {
        // The access is read at every build, so a group granted in the last step is offered now.
        const names = [...access.names()];
        const offered = registry.definitions(names);
        const built = await build({
          task,
          runId: this.runId,
          boardId: this.boardId,
          tier: this.tier,
          setup,
          history: this.history,
          transcript: this.transcript,
          tools: offered,
          calibration,
          ...(this.strictSchema === undefined ? {} : { responseSchema: this.strictSchema }),
        });
        return { built, offered };
      };
      let step = await buildNow();
      if (!step.built.ok)
        return this.end('failed', step.built.error.code, step.built.error.message);
      // The pre-grants of a chat (keywords in the user message) are decided once the size of the
      // first prompt is known; when they add tools the prompt is built again with them.
      if (access.fit(this.toolFit(step.built.value, step.offered, setup, calibration, room))) {
        step = await buildNow();
        if (!step.built.ok) {
          return this.end('failed', step.built.error.code, step.built.error.message);
        }
        access.fit(this.toolFit(step.built.value, step.offered, setup, calibration, room));
      }
      const built = step.built;
      const offered = step.offered;
      const results = new StepResults(resultLimits(room));
      // The builder may send the definitions in the canonical order of design 7.5 (P3-21).
      const tools = built.value.tools ?? offered;
      const request: Omit<ModelRequest, 'signal' | 'responseSchema'> = {
        system: built.value.system,
        messages: repairToolPairs(forTarget(built.value.messages, origin)),
        reasoningEffort: setup.reasoningEffort,
        maxOutputTokens: setup.maxOutputTokens,
        ...(built.value.cacheKey === undefined ? {} : { cacheKey: built.value.cacheKey }),
      };
      if (tools.length > 0) request.tools = [...tools];
      // The estimate counts the schema the structured call will carry, and the calibrated ratio.
      const raw = estimateRequest(
        this.strictSchema === undefined
          ? request
          : { ...request, responseSchema: this.strictSchema },
      );
      const calibrated = calibration.calibrate(key, raw);
      const stop = guard({
        cancelled: this.isCancelled(),
        paused: inputs.paused,
        used: { run: inputs.runUsed, day: inputs.dayUsed },
        limits: inputs.limits,
        estimate: callEstimate(calibrated, setup.maxOutputTokens),
      });
      if (stop !== null) return this.stopped(stop);

      // A new attempt (a step, a retry, a tier-up) starts with no text of an earlier one.
      this.partial = '';
      const outcome = await callModel({
        client: deps.client,
        config: setup.config,
        request,
        ...(task.responseSchema === undefined ? {} : { structured: task.responseSchema }),
        ...(task.stream === true && task.responseSchema === undefined
          ? {
              onText: (delta: string) => {
                this.partial += delta;
                this.emit({ type: 'delta', text: delta });
              },
            }
          : {}),
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        timeoutMs: deps.callTimeoutMs ?? CALL_WALL_CLOCK_MS,
      });

      if (!outcome.result.ok) {
        const next = await this.onCallError(outcome.result.error, outcome.latencyMs, {
          calibrated,
          maxOutputTokens: setup.maxOutputTokens,
        });
        if (next !== 'again') return next;
        continue;
      }
      const reply = outcome.result.value;
      const response = reply.response;
      // The reply holds its whole text now and `onReply` stores it: nothing is partial any more.
      this.partial = '';
      // Silent truncation (design 9.5): a provider that cut the prompt without saying so answered a
      // different question. The reply is not used; the call is paid for and kept out of calibration.
      const truncated = detectTruncation({
        usageInput: response.usage.input,
        calibratedEstimate: calibrated,
        effectiveWindow: effectiveWindow(setup.contextWindow, setup.detectedContext),
        cachedTokens: response.usage.cached,
      });
      const overflow = !response.usage.estimated && truncated !== null;
      await this.recordReply(response, outcome.latencyMs, {
        calibrated,
        maxOutputTokens: setup.maxOutputTokens,
        errorCode: overflow ? 'provider_context_overflow' : null,
      });
      if (!response.usage.estimated) {
        calibration.observe(key, {
          rawEstimate: raw,
          usageInput: response.usage.input,
          excluded: shouldExclude(truncated),
        });
      }
      if (overflow) {
        this.log.warn(
          { runId: this.runId, tier: this.tier, rule: truncated },
          'the provider cut the prompt silently',
        );
        return this.end('failed', 'provider_context_overflow', NOTICE.overflow);
      }
      this.transientRetried = false;
      const verdict = await this.onReply(reply, origin, registry, access, results);
      if (verdict !== 'again') return verdict;
    }
  }

  /**
   * The interview's question cap (`TaskSpec.questionCap`, design 7.4): a reply holds at most the
   * questions that are left. A final reply over it is sent back once (`reprompt`); any other one
   * over it is cut after the last question that fits. Other tasks pass through.
   */
  private gateQuestions(
    text: string,
    final: boolean,
  ): { kind: 'ok'; text: string } | { kind: 'reprompt'; left: number } {
    const cap = this.task.questionCap;
    if (cap === undefined) return { kind: 'ok', text };
    const left = Math.max(0, cap.max - this.questionsAsked);
    const count = countQuestions(text);
    if (count <= left) {
      this.questionsAsked += count;
      return { kind: 'ok', text };
    }
    if (final && !this.questionReprompted) {
      this.questionReprompted = true;
      return { kind: 'reprompt', left };
    }
    let cut = cutQuestions(text, left);
    this.questionsAsked += countQuestions(cut);
    if (final && cut.trim() === '') cut = INTERVIEW_ENOUGH_TEXT;
    return { kind: 'ok', text: cut };
  }

  /** What to do after a reply: finish, run its tools and go on, or retry/move up for a bad one. */
  private async onReply(
    reply: Reply,
    origin: Origin,
    registry: NonNullable<RunDeps['tools']>,
    access: ToolAccess,
    results: StepResults,
  ): Promise<RunResult | 'again'> {
    const { response } = reply;
    const structured = this.task.responseSchema !== undefined;
    if (!structured && response.text.trim() === '' && response.toolCalls.length === 0) {
      return this.onFormatFailure('The reply was empty.');
    }
    const gated = this.gateQuestions(response.text, response.toolCalls.length === 0);
    if (gated.kind === 'reprompt') {
      // Not stored: the person never sees a reply that broke the cap. The model sees it and the rule.
      this.transcript.push({ role: 'assistant', text: response.text, origin });
      this.transcript.push({ role: 'user', content: overCapInstruction(gated.left) });
      return 'again';
    }
    const assistant: RunMessage = {
      role: 'assistant',
      text: gated.text,
      origin,
      ...(response.toolCalls.length > 0 ? { toolCalls: response.toolCalls } : {}),
      ...(response.reasoning.length > 0 ? { reasoning: response.reasoning } : {}),
    };
    this.transcript.push(assistant);
    const stored = await this.store('assistant', assistantParts(assistant, origin));
    if (response.toolCalls.length === 0) {
      const fallback = this.draftFallback(response.text, access);
      if (fallback?.kind === 'reprompt') return 'again';
      this.lastMessageId = stored;
      this.formatFailures = 0;
      return this.end(
        'succeeded',
        null,
        fallback?.kind === 'notice' ? fallback.notice : undefined,
        gated.text === response.text ? response : { ...response, text: gated.text },
        reply.value,
      );
    }
    let invalid = false;
    let cancelled = false;
    for (const call of response.toolCalls) {
      this.calledTools.add(call.name);
      if (cancelled || this.isCancelled()) {
        // The turn above names this call, so it still gets a result; the run ends at once after.
        cancelled = true;
        await this.pushToolResult(
          call.id,
          call.name,
          this.refused(call, { error: 'cancelled', message: 'The run was cancelled.' }),
        );
        continue;
      }
      this.emit({
        type: 'tool',
        callId: call.id,
        name: call.name,
        status: 'started',
        summary: '',
      });
      // The parallel calls of one step share a budget (REQ-TOOL-02): a call it refuses is not run.
      const gate: StepGate = results.next();
      const run = gate.ok
        ? await execTool({
            call,
            registry,
            access,
            ctx: this.toolContext(),
            capTokens: gate.capTokens,
            log: this.resultLog,
            logError: (e) => this.reportError(e, call.name),
          })
        : this.refused(call, gate);
      results.spend(run.content);
      invalid ||= run.invalidArguments;
      if (run.rateLimited === true) this.rateLimited += 1;
      await this.pushToolResult(call.id, call.name, run);
      if (run.wrote > 0) {
        this.counters.writes += run.wrote;
        await addRunWrites(this.deps.pool, this.boardId, this.runId, run.wrote);
      }
      if (run.proposalId !== undefined) this.emit({ type: 'proposal', id: run.proposalId });
      this.emit({
        type: 'tool',
        callId: call.id,
        name: call.name,
        status: run.status,
        summary: run.summary,
      });
    }
    if (cancelled) return this.end('cancelled', null);
    if (this.rateLimited >= MAX_RATE_LIMITED) {
      return this.end(
        'failed',
        'rate_limited',
        `${NOTICE.rate_limited} ${changes(this.counters.writes)}`,
      );
    }
    if (invalid) return this.onFormatFailure('The tool arguments were not valid.', true);
    this.formatFailures = 0;
    return 'again';
  }

  /**
   * The draft fallback (design 7.4 rule 3): a final reply that is a story as plain text, to a request
   * to create or draft an item, with no `create_item` or `draft_story_text` call, is sent back once
   * with `items` loaded. The re-prompt is an ordinary step: it counts toward the step limit
   * and the budgets and its call is recorded like any other. Returns `reprompt` to run that step, a
   * `notice` to end with when the one re-prompt did not help, or undefined to leave the reply alone.
   */
  private draftFallback(
    text: string,
    access: ToolAccess,
  ): { kind: 'reprompt' } | { kind: 'notice'; notice: string } | undefined {
    const request = this.requestMessage?.text;
    if (request === undefined || (this.task.name !== 'chat' && this.task.name !== 'draft')) {
      return undefined;
    }
    const decision = decideDraftFallback({
      request,
      reply: text,
      toolsCalled: this.calledTools,
      fired: this.draftFallbackFired,
    });
    if (decision === 'notice') return { kind: 'notice', notice: DRAFT_FALLBACK_NOTICE };
    if (decision === 'none') return undefined;
    this.draftFallbackFired = true;
    // Every word that triggers the fallback also pre-grants `items` (design 7.4 rule 2), so the group is
    // loaded already; when the size rule kept it out, the model has no tool to create with, so a
    // re-prompt would only waste a call: end with the notice.
    if (!access.names().includes('create_item')) {
      return { kind: 'notice', notice: DRAFT_FALLBACK_NOTICE };
    }
    this.transcript.push({ role: 'user', content: DRAFT_FALLBACK_INSTRUCTION });
    return { kind: 'reprompt' };
  }

  /** A result the loop makes itself (a cancel, a call over the step's budget), recorded like any other. */
  private refused(
    call: { id: string; name: string },
    why: { error: string; message: string },
  ): ToolRun {
    const content = JSON.stringify({ error: why.error, message: why.message });
    this.resultLog.record({
      callId: call.id,
      name: call.name,
      status: 'error',
      content,
      truncated: false,
    });
    return {
      content,
      status: 'error',
      summary: why.error,
      invalidArguments: false,
      wrote: 0,
      truncated: false,
    };
  }

  /** The tool access of this run: the caller's (a chat grows by group) or the task's fixed list. */
  private makeAccess(): ToolAccess {
    const { task, deps } = this;
    // A structured run is never offered tools (design 7.3).
    if (task.responseSchema !== undefined) return fixedToolAccess([]);
    if (deps.toolAccess === undefined) {
      // No access was passed: the task's own list, but never beyond its row of the table (design
      // 7.4). A caller cannot give a task more tools than `TASK_TOOLS` has, and a task the table
      // does not know gets none.
      const row: readonly string[] = isTaskName(task.name) ? TASK_TOOLS[task.name] : [];
      return fixedToolAccess((task.tools ?? []).filter((name) => row.includes(name)));
    }
    return deps.toolAccess({
      task,
      runId: this.runId,
      ...(this.requestMessage === undefined ? {} : { requestText: this.requestMessage.text }),
    });
  }

  /** The sizes of the prompt just built, for `request_tools` and the pre-grants (design 7.4). */
  private toolFit(
    built: BuiltContext,
    offered: readonly ToolDefinition[],
    setup: TierSetup,
    calibration: Calibration,
    room: number,
  ): ToolFit {
    const key = calibrationKey(setup);
    const tools = built.tools ?? offered;
    const fixedTokens =
      built.fixedTokens ??
      calibration.calibrate(
        key,
        estimateRequest({
          system: built.system,
          messages: [],
          reasoningEffort: setup.reasoningEffort,
          maxOutputTokens: setup.maxOutputTokens,
          ...(tools.length > 0 ? { tools: [...tools] } : {}),
        }),
      );
    return { usable: room, fixedTokens, calibrate: (raw) => calibration.calibrate(key, raw) };
  }

  private async pushToolResult(
    callId: string,
    name: string,
    run: { content: string; status: 'done' | 'error' },
  ): Promise<void> {
    // The model reads the real result in this run; what is stored (and so rebuilt into later
    // prompts) is the placeholder of a tool whose text must not outlive its own tables (`get_retro`).
    this.transcript.push({ role: 'tool', callId, content: run.content });
    await this.store('tool', [
      {
        type: 'tool_result',
        callId,
        name,
        content: storedToolContent(name, run.content),
        status: run.status,
      },
    ]);
  }

  /**
   * A reply that could not be used (a structured reply that does not validate, an empty one, tool
   * arguments that do not validate). The first time the model is told and tries again on the same
   * tier; the second time in a row the task moves up one tier and is tried there; the planner has
   * nowhere to go and the run fails. `toolsAnswered`: the tool results already carry the message.
   */
  private async onFormatFailure(
    reason: string,
    toolsAnswered = false,
  ): Promise<RunResult | 'again'> {
    this.formatFailures += 1;
    if (this.formatFailures === 1) {
      if (!toolsAnswered) {
        this.transcript.push({
          role: 'user',
          content: `Your last reply could not be used: ${reason} Reply again and follow the required format exactly.`,
        });
      }
      return 'again';
    }
    const up = nextTier(this.tier);
    if (up === null) {
      this.log.warn({ runId: this.runId, tier: this.tier }, 'the planner kept failing validation');
      return this.end('failed', 'schema_failed', NOTICE.schema_failed);
    }
    const setup = await this.deps.tiers(up);
    if (setup === undefined) return this.end('failed', 'tier_unavailable', NOTICE.tier_unavailable);
    this.log.info({ runId: this.runId, from: this.tier, to: up }, 'moving the task up a tier');
    this.tier = up;
    this.tierSetup = setup;
    this.stepsOnTier = 0;
    this.formatFailures = 0;
    return 'again';
  }

  /** A provider failure, a bad structured reply, a timeout or a cancel. */
  private async onCallError(
    error: ModelError,
    latencyMs: number,
    est: { calibrated: number; maxOutputTokens: number },
  ): Promise<RunResult | 'again'> {
    const kind = failureKind(error);
    const consumed = kind === 'provider_bad_output' && error.discardedUsage !== undefined;
    await this.recordFailure(error, kind, latencyMs, consumed, est);
    // A cancel is checked before the code (design 9.2): never a provider failure, never logged as one.
    if (kind === 'cancelled') {
      return this.end('cancelled', this.isCancelled() ? null : 'shutdown');
    }
    try {
      this.deps.onModelError?.(error);
    } catch {
      // The caller's hook must not change what the run does.
    }
    // Message and code are redacted and safe; the body prefix can echo the prompt, so it is never logged (only `onModelError` sees it).
    this.log.warn(
      {
        runId: this.runId,
        tier: this.tier,
        code: kind,
        status: error.status,
        attempts: error.attempts,
      },
      'model call failed',
    );
    this.log.debug({ runId: this.runId, message: error.message }, 'model call failure detail');
    if (error.transient === true && !this.transientRetried) {
      this.transientRetried = true;
      return 'again';
    }
    if (kind === 'provider_context_overflow') {
      return this.end('failed', 'provider_context_overflow', NOTICE.overflow);
    }
    if (kind === 'provider_bad_output') {
      if (consumed) {
        this.stepsOnTier += 1;
        this.counters.steps += 1;
      }
      return this.onFormatFailure(
        this.task.responseSchema === undefined ? 'The reply was not usable.' : `${error.message}`,
      );
    }
    return this.end('failed', kind, providerNotice(kind));
  }

  // -------------------------------------------------------------------------------------------
  // Recording: model_calls rows and the run's token totals, after every call.
  // -------------------------------------------------------------------------------------------

  /** The usage of replies thrown away (length retries, failed parses) is charged and has its own row. */
  private discardedRows(
    discarded: readonly ModelUsage[] | undefined,
    code: string,
    est: { calibrated: number; maxOutputTokens: number },
    status: 'error' | 'cancelled' = 'error',
  ): CallRow[] {
    return (discarded ?? []).map((usage) =>
      this.row(
        chargeUsage(usage, { input: est.calibrated, output: est.maxOutputTokens }),
        0,
        status,
        status === 'error' ? code : null,
      ),
    );
  }

  private row(
    usage: ChargedUsage,
    latencyMs: number,
    status: 'ok' | 'error' | 'cancelled',
    errorCode: string | null,
  ): CallRow {
    return {
      tier: this.tier,
      providerId: this.tierSetup.providerId,
      model: this.tierSetup.model,
      usage,
      latencyMs,
      status,
      errorCode,
    };
  }

  private async recordReply(
    response: ModelResponse,
    latencyMs: number,
    est: { calibrated: number; maxOutputTokens: number; errorCode: string | null },
  ): Promise<void> {
    const usage = chargeUsage(response.usage, {
      input: est.calibrated,
      output: estimateOutputTokens(response.text, response.toolCalls),
    });
    const rows = [
      ...this.discardedRows(response.discardedUsage, 'discarded', est),
      this.row(usage, latencyMs, est.errorCode === null ? 'ok' : 'error', est.errorCode),
    ];
    this.stepsOnTier += 1;
    this.counters.steps += 1;
    await this.persistRows(rows);
  }

  private async recordFailure(
    error: ModelError,
    kind: string,
    latencyMs: number,
    consumed: boolean,
    est: { calibrated: number; maxOutputTokens: number },
  ): Promise<void> {
    // A cancel by the person is not a failure: its rows say `cancelled`, with no error code, so
    // nothing that counts failed calls can count it (design 7.3).
    const cancelled = kind === 'cancelled';
    const status = cancelled ? 'cancelled' : 'error';
    const discarded = this.discardedRows(error.discardedUsage, kind, est, status);
    const rows =
      discarded.length > 0
        ? discarded
        : [this.row(zeroUsage(), latencyMs, status, cancelled ? null : kind)];
    await this.persistRows(rows, consumed ? this.counters.steps + 1 : this.counters.steps);
  }

  private async persistRows(rows: CallRow[], step = this.counters.steps): Promise<void> {
    const saved = await recordModelCalls(this.deps.pool, {
      boardId: this.boardId,
      runId: this.runId,
      rows,
      step,
      now: this.deps.clock.now(),
    });
    if (!saved.ok) throw new Error(`The model calls were not recorded (${saved.error.code}).`);
    const total = sumUsage([this.counters.usage, ...rows.map((r) => r.usage)]);
    this.counters.usage = total;
    const parent = this.task.subtaskOf;
    if (parent !== undefined) {
      const spent = sumUsage(rows.map((r) => r.usage));
      await addRunUsage(this.deps.pool, this.boardId, parent.runId, spent);
      try {
        parent.charge?.(spent);
      } catch {
        // The caller's counter must not stop the sub-task from closing.
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Ending.
  // -------------------------------------------------------------------------------------------

  private stopped(stop: GuardStop): Promise<RunResult> {
    if (stop.kind === 'cancelled') return this.end('cancelled', null);
    if (stop.kind === 'paused') {
      return this.end(
        'paused',
        null,
        `Anson is paused on this board, so the run stopped before its next step. ${changes(this.counters.writes)}`,
      );
    }
    return this.end(
      'budget_exceeded',
      null,
      budgetNotice(stop.stop, { steps: this.counters.steps, writes: this.counters.writes }),
    );
  }

  private result(
    status: RunStatus,
    errorCode: string | null,
    notice: string | null,
    response?: ModelResponse,
    value?: unknown,
  ): RunResult {
    const result: RunResult = {
      runId: this.runId,
      status,
      errorCode,
      steps: this.counters.steps,
      tier: this.tier,
      tokensIn: this.counters.usage.input,
      tokensOut: this.counters.usage.output,
      tokensCached: this.counters.usage.cached,
      usageEstimated: this.counters.usage.estimated,
      writes: this.counters.writes,
      text: response === undefined ? null : response.text,
      messageId: status === 'succeeded' ? this.lastMessageId : null,
      notice,
    };
    if (value !== undefined) result.value = value;
    return result;
  }

  /** Posts the notice, closes the run row, tells the client, and returns what the run came to. */
  private async end(
    status: RunStatus,
    errorCode: string | null,
    notice?: string,
    response?: ModelResponse,
    value?: unknown,
  ): Promise<RunResult> {
    // A run that stops in the middle of a streamed answer keeps what was already written, ahead of
    // the notice that says why it stopped (design 7.9: the full thread stays visible).
    if (status !== 'succeeded') await this.keepPartial();
    // A sub-task is silent: its caller decides what the person is told.
    if (notice !== undefined && this.task.subtaskOf === undefined) {
      await this.postNotice(notice);
      this.emit({ type: 'notice', text: notice });
    }
    await this.close(
      status,
      errorCode === null || ERROR_CODE.test(errorCode) ? errorCode : 'internal',
    );
    if (this.lastMessageId !== null && status === 'succeeded') {
      this.emit({ type: 'message', id: this.lastMessageId });
    }
    this.finished = this.result(status, errorCode, notice ?? null, response, value);
    this.emit({ type: 'done', status });
    this.log.info(
      {
        runId: this.runId,
        status,
        errorCode,
        steps: this.counters.steps,
        tokens: usageTotal(this.counters.usage),
      },
      'run ended',
    );
    return this.finished;
  }

  /** Stores the text streamed since the last stored reply as an assistant message flagged `partial`. */
  private async keepPartial(): Promise<void> {
    const text = cutUnits(this.partial, MAX_PARTIAL_UNITS);
    this.partial = '';
    if (text.trim() === '' || this.task.subtaskOf !== undefined) return;
    try {
      await this.store('assistant', [{ type: 'text', text, partial: true }]);
    } catch (e) {
      // Keeping the text is a courtesy: a failure must not stop the run from closing.
      this.reportError(e);
    }
  }

  /**
   * Closes the run row. A failed transaction leaves the row `running` (its id would keep passing the
   * pipeline's run check), so it is tried once more and, if that fails too, reported to `logError`.
   */
  private async close(status: RunStatus, errorCode: string | null): Promise<void> {
    for (let attempt = 1; attempt <= 2; attempt++) {
      const closed = await closeRun(this.deps.pool, {
        boardId: this.boardId,
        runId: this.runId,
        status,
        errorCode,
        now: this.deps.clock.now(),
      });
      if (closed !== 'error') return;
    }
    this.reportError(new Error('The run row was not closed.'));
    this.log.error({ runId: this.runId, status }, 'the run row could not be closed');
  }

  // -------------------------------------------------------------------------------------------
  // Storage and events.
  // -------------------------------------------------------------------------------------------

  /** Stores a turn of this run in its thread; a run with no thread keeps its turns in memory only. */
  private async store(
    role: 'assistant' | 'tool',
    content: Parameters<typeof appendMessage>[1]['content'],
  ): Promise<string | null> {
    if (this.conversation === undefined) return null;
    const saved = await appendMessage(this.deps.pool, {
      boardId: this.boardId,
      conversationId: this.conversation.id,
      role,
      source: role === 'assistant' ? 'text' : 'system',
      content,
      runId: this.runId,
      now: this.deps.clock.now(),
    });
    if (!saved.ok) throw new Error(`A message was not stored (${saved.error.code}).`);
    return saved.value.id;
  }

  /** The notice goes to the run's thread, or to the board channel for a run with none. */
  private async postNotice(text: string): Promise<void> {
    const own = this.conversation?.id;
    let saved: Awaited<ReturnType<typeof appendMessage>>;
    try {
      const target = own ?? (await loadBoardChannelId(this.db, this.boardId));
      if (target === null) return;
      saved = await appendMessage(this.deps.pool, {
        boardId: this.boardId,
        conversationId: target,
        role: 'notice',
        source: 'system',
        content: [{ type: 'text', text }],
        runId: own === undefined ? null : this.runId,
        now: this.deps.clock.now(),
      });
    } catch (e) {
      // The notice is a courtesy: a failure to store it must not stop the run from closing.
      this.reportError(e);
      return;
    }
    if (!saved.ok) {
      this.log.warn({ runId: this.runId, code: saved.error.code }, 'the notice was not stored');
    }
  }

  private emit(event: RunEvent): void {
    try {
      this.deps.emit?.(event);
    } catch {
      // A client that cannot take an event does not stop the run.
    }
  }

  /**
   * The message this run answers, as the approval rule may quote it (design 7.6): only the stored
   * user message whose id is the trigger's ref, in this run's own thread, through
   * `requestMessageFromStoredUserMessage`. Never a tool result, a comment or model text.
   */
  private async loadRequestMessage(): Promise<UserRequestMessage | undefined> {
    const { trigger } = this.task;
    if (trigger.type !== 'request' || this.conversation === undefined) return undefined;
    if (!UUID.test(trigger.ref)) return undefined;
    const row = await loadTriggerMessage(this.db, this.boardId, this.conversation.id, trigger.ref);
    if (row === undefined) return undefined;
    return (
      requestMessageFromStoredUserMessage({
        id: row.id,
        role: row.role,
        userId: row.userId,
        text: textOf(row.content),
      }) ?? undefined
    );
  }

  private toolContext(): ToolContext {
    const { deps, task } = this;
    const runId = this.runId;
    const requestMessage = this.requestMessage;
    return {
      runId,
      boardId: this.boardId,
      boardKey: task.boardKey,
      taskName: task.name,
      triggerType: task.trigger.type,
      readerId: this.conversation?.kind === 'board' ? null : (this.conversation?.userId ?? null),
      pool: deps.pool,
      clock: deps.clock,
      signal: deps.signal ?? new AbortController().signal,
      chargeSubtask: (spent) => {
        this.counters.usage = sumUsage([this.counters.usage, { ...spent, estimated: false }]);
      },
      access: this.access,
      commandContext: (call): CommandContext => ({
        actor: {
          type: 'anson',
          runId,
          trigger: { ...task.trigger },
          ...(call?.reason === undefined ? {} : { reason: call.reason }),
          ...(requestMessage === undefined ? {} : { requestMessage }),
          // Set from the task alone (never from a call): the interview only proposes (design 8.2).
          ...(task.name === INTERVIEW_TASK_NAME ? { forceProposal: true as const } : {}),
          ...(call?.confirmsUserRequest === undefined
            ? {}
            : { confirmsUserRequest: call.confirmsUserRequest }),
        },
        boardKey: task.boardKey,
        clock: deps.clock,
        requestId: deps.requestId ?? runId,
        pool: deps.pool,
        logError: (e) => this.reportError(e),
        ...(deps.anson === undefined ? {} : { anson: deps.anson }),
      }),
    };
  }
}

/** What is stored of a tool result: the text, or the placeholder of a redacted tool (`get_retro`). */
function storedToolContent(name: string, content: string): string {
  const placeholder = Object.hasOwn(REDACTED_TOOLS, name) ? REDACTED_TOOLS[name] : undefined;
  return placeholder ?? content;
}

/** The notice of a provider failure that is none of the cases handled before it. */
function providerNotice(kind: string): string {
  if (kind === 'provider_auth') return NOTICE.provider_auth;
  if (kind === 'provider_timeout') return NOTICE.provider_timeout;
  return NOTICE.provider_error;
}

/** A logger that never throws: nothing a logger does can change what a run came to. */
function safeLogger(logger: RunLogger): RunLogger {
  const guarded =
    (level: keyof RunLogger) =>
    (fields: Record<string, unknown>, message: string): void => {
      try {
        logger[level](fields, message);
      } catch {
        // A failing logger must not change the outcome of the run.
      }
    };
  return {
    debug: guarded('debug'),
    info: guarded('info'),
    warn: guarded('warn'),
    error: guarded('error'),
  };
}

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

function zeroUsage(): ChargedUsage {
  return { input: 0, output: 0, cached: 0, estimated: false };
}

/** Builds `RunDeps.tiers` from the database: the tier tables are read through the pool at every call. */
export { poolTierResolver };
