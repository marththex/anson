/**
 * The context builder of the agent loop (design 7.5, REQ-TOOL-05, REQ-TOOL-08, REQ-TOOL-09,
 * REQ-PROV-12#4): the prompt of one model call, as ordered blocks that fit the tier's window.
 *
 *   1. static block        (prompts/system.ts + the task's instructions)         }  `system`,
 *   2. tool definitions    (sorted by name, canonical key order)                 }  `tools`,
 *   3. board block         (settings of the board)                               }  stable
 *   4. team-notes block    (memory as quoted data, a `user` message)
 *   5. volatile block      (time, sprint, pending proposals, rejections; `user`)
 *   6. conversation        (oldest first, trimmed)
 *   7. the user message    (the last turn of the conversation)
 *
 * Blocks 1 to 3 hold no date, id, count or text a person wrote that changes between calls (names
 * go through `untrusted`), so a provider can cache them. For Responses, blocks 4 and 5 are two `user`
 * input items; for Chat Completions they are one `user` message, merged with the first user turn of
 * the conversation (`CONVERSATION_MARK` between them) so that no two `user` messages follow each
 * other. Blocks 1 to 3 are the same bytes in both formats.
 *
 * Fitting: `usable = effective - max_output - 10%`; the fixed part (blocks 1 to 5 and the tools)
 * must be at most half of it, else the style-guide sections shrink to 600 characters, then the team
 * notes to 10, then to 0, then the builder fails with `context_too_small`. The conversation is
 * trimmed to the rest: old tool results are elided, then the oldest turns dropped (never a call from
 * its result, `repairToolPairs`), then the notes go down to 20, 10 and 0. Prompt sizes that could
 * trip the half-window or power-of-two truncation rules of 9.5 by chance are avoided
 * (`truncationBands`). Nothing is logged here: prompts never reach a log at default levels.
 */
import type { Clock } from '../../shared/clock.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Pool } from '../db/pool.js';
import { effectiveWindow, usable } from '../providers/estimate.js';
import type { Calibration } from '../providers/estimate.js';
import type { ModelRequest } from '../providers/types.js';
import { estimateRequest } from './budget.js';
import { boardBlock, STYLE_SECTION_SHRUNK_CHARS, volatileBlock } from './context-blocks.js';
import { loadContextData } from './context-data.js';
import type { ContextData, StyleGuideLoader } from './context-data.js';
import {
  canonicalTools,
  capToolResults,
  elide,
  fixedPartFits,
  inTruncationBand,
  oldToolResultIndexes,
  toolResultCapTokens,
  truncationBands,
} from './context-fit.js';
import { forTarget, repairToolPairs, validStart } from './history.js';
import type { RunMessage } from './history.js';
import { staticBlock, TASK_INSTRUCTIONS } from './prompts/system.js';
import type { BuiltContext, ContextBuilder, ContextFailure, ContextRequest } from './run-types.js';
import { calibrationKey } from './tiers.js';
import { teamNotesBlock } from './team-notes.js';
import { untrusted } from './untrusted.js';

/** The team-notes caps tried, in order, when the conversation does not fit (design 7.5). */
const NOTES_CAPS_ON_PRESSURE = [20, 10, 0] as const;

/** The smallest cap (tokens) the latest tool results are cut to before the run gives up. */
const MIN_RESULT_CAP_TOKENS = 25;

/** `TASK_INSTRUCTIONS` of a task name; a name such as `constructor` is not one (own keys only). */
function taskInstructionsOf(name: string): string | undefined {
  return Object.hasOwn(TASK_INSTRUCTIONS, name)
    ? (TASK_INSTRUCTIONS as Readonly<Record<string, string | undefined>>)[name]
    : undefined;
}

/** Where untrusted chat text of other people (a board channel) comes from. */
export const CHANNEL_SOURCE = 'chat:board_channel';

export interface ContextEnv {
  /** The time the volatile block shows. */
  now: Date;
  /** The same instance the loop calibrates with, so fitting and the budget count alike. */
  calibration: Calibration;
  /** The task's own instructions, added to the static block (default: `TASK_INSTRUCTIONS` of its name). */
  instructions?: string;
}

interface FixedState {
  /** Cut each style-guide section to this many characters; undefined keeps them whole. */
  styleLimit: number | undefined;
  notesCap: number;
}

const tooSmall = (message: string): Result<never, ContextFailure> =>
  err({ code: 'context_too_small', message });

function tooSmallFixed(input: ContextRequest, effective: number): Result<never, ContextFailure> {
  return tooSmall(
    `The context window of the ${input.tier} tier (${effective} tokens) is too small for Anson's instructions and tools. Raise "context window" for that tier in Settings, or choose a model with a larger window.`,
  );
}

/** The thread and the run's own turns as the model sees them (design 7.5 blocks 6 and 7). */
function conversationOf(
  input: ContextRequest,
  channel: boolean,
): { messages: RunMessage[]; requestAt: number } {
  const { task } = input;
  // Stored user turns are the asker's own words only in a request run on a personal thread. In any
  // other run, on the board channel, or in a thread that could not be found, they are what other
  // people posted: data, not instructions.
  const history: RunMessage[] =
    task.trigger.type === 'request' && !channel
      ? [...input.history]
      : input.history.map((m) =>
          m.role === 'user' ? { role: 'user', content: untrusted(CHANNEL_SOURCE, m.content) } : m,
        );
  // A request answers the stored user message that ends the thread. Any other run carries its own
  // instruction in `task.input`, which goes after whatever thread it posts to.
  if (task.input !== undefined && (task.trigger.type !== 'request' || history.length === 0)) {
    history.push({ role: 'user', content: task.input });
  }
  // The request is the newest user turn of the thread (or the task's own input), not a feedback
  // turn of this run's transcript: that one is protected from dropping, the feedback is not.
  return { messages: [...history, ...input.transcript], requestAt: lastUserIndex(history) };
}

/** Between the data blocks and the first turn of a Chat Completions conversation. */
export const CONVERSATION_MARK = '\n\n--- CONVERSATION ---\n';

/**
 * Chat Completions only: no two `user` messages in a row (some servers' chat templates refuse
 * them). The data message of blocks 4 and 5 and the user turns that follow it become one message,
 * joined by `CONVERSATION_MARK`; other neighbours are joined by a blank line.
 */
function mergeUserTurns(messages: readonly RunMessage[]): RunMessage[] {
  const out: RunMessage[] = [];
  for (const [i, m] of messages.entries()) {
    const prev = out.at(-1);
    if (prev !== undefined && prev.role === 'user' && m.role === 'user') {
      out[out.length - 1] = {
        role: 'user',
        content: `${prev.content}${i === 1 ? CONVERSATION_MARK : '\n\n'}${m.content}`,
      };
    } else {
      out.push(m);
    }
  }
  return out;
}

function lastUserIndex(messages: readonly RunMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if ((messages[i] as RunMessage).role === 'user') return i;
  }
  return 0;
}

/**
 * Builds the prompt of one call from the loaded data. Pure: the same input and data give the same
 * output, and the clock is `env.now`.
 */
export function assembleContext(
  input: ContextRequest,
  data: ContextData,
  env: ContextEnv,
): Result<BuiltContext, ContextFailure> {
  const { setup } = input;
  const { messages: conversation, requestAt } = conversationOf(input, data.channel);
  if (conversation.length === 0) {
    return err({ code: 'no_input', message: 'There is nothing for Anson to answer.' });
  }
  const effective = effectiveWindow(setup.contextWindow, setup.detectedContext);
  const room = usable(effective, setup.maxOutputTokens);
  if (room <= 0) return tooSmallFixed(input, effective);

  const origin = { providerId: setup.providerId, model: setup.model };
  const key = calibrationKey(setup);
  const tools = canonicalTools(input.tools);
  const staticText = staticBlock(env.instructions ?? taskInstructionsOf(input.task.name));
  const responses = setup.config.provider.apiFormat === 'responses';

  const blocks = (state: FixedState): { system: string; lead: RunMessage[] } => {
    const system = `${staticText}\n\n${boardBlock(data.board, data.style, state.styleLimit)}`;
    const notes = data.memoryAllowed ? teamNotesBlock(data.memory, state.notesCap) : null;
    const status = volatileBlock(data, env.now);
    const lead: RunMessage[] = responses
      ? [
          ...(notes === null ? [] : [{ role: 'user' as const, content: notes }]),
          { role: 'user', content: status },
        ]
      : [{ role: 'user', content: notes === null ? status : `${notes}\n\n${status}` }];
    return { system, lead };
  };

  const calibrated = (system: string, messages: readonly RunMessage[]): number => {
    const request: ModelRequest = {
      system,
      messages: repairToolPairs(forTarget(messages, origin)),
      reasoningEffort: setup.reasoningEffort,
      maxOutputTokens: setup.maxOutputTokens,
    };
    if (tools.length > 0) request.tools = tools;
    if (input.responseSchema !== undefined) request.responseSchema = input.responseSchema;
    return env.calibration.calibrate(key, estimateRequest(request));
  };

  // --- The fixed part: at most half of `usable`, shrinking in the documented order. ---------------
  const hasStyle = data.style.length > 0;
  const allNotes = Math.min(data.memory.length, 50);
  const states: FixedState[] = [{ styleLimit: undefined, notesCap: allNotes }];
  if (hasStyle) states.push({ styleLimit: STYLE_SECTION_SHRUNK_CHARS, notesCap: allNotes });
  const styleLimit = hasStyle ? STYLE_SECTION_SHRUNK_CHARS : undefined;
  if (allNotes > 10) states.push({ styleLimit, notesCap: 10 });
  if (allNotes > 0) states.push({ styleLimit, notesCap: 0 });
  const state = states.find((s) => {
    const b = blocks(s);
    return fixedPartFits(calibrated(b.system, b.lead), room);
  });
  if (state === undefined) return tooSmallFixed(input, effective);

  // --- The conversation: elide old tool results, drop the oldest turns, then fewer notes. ----------
  const bands = truncationBands(effective);
  const resultCap = toolResultCapTokens(room);
  const capped = capToolResults(conversation, resultCap);
  const old = oldToolResultIndexes(capped);
  const elided = elide(capped, old);
  const most = requestAt;
  const caps = [state.notesCap, ...NOTES_CAPS_ON_PRESSURE.filter((c) => c < state.notesCap)];

  const held: { fallback?: BuiltContext } = {};
  for (const notesCap of caps) {
    const b = blocks({ ...state, notesCap });
    const fixedTokens = calibrated(b.system, b.lead);
    const attempt = (history: RunMessage[]): BuiltContext | 'in_band' | undefined => {
      const joined = [...b.lead, ...history];
      const messages = responses ? joined : mergeUserTurns(joined);
      const estimate = calibrated(b.system, messages);
      if (estimate > room) return undefined;
      const built: BuiltContext = {
        system: b.system,
        messages,
        fixedTokens,
        cacheKey: `anson:${input.boardId}:${input.tier}`,
        ...(tools.length > 0 ? { tools } : {}),
      };
      if (!inTruncationBand(estimate, bands)) return built;
      held.fallback ??= built;
      return 'in_band';
    };
    const candidates = function* (): Generator<RunMessage[]> {
      for (let n = 0; n <= old.length; n++) {
        yield validStart(repairToolPairs(elide(capped, old.slice(0, n))));
      }
      for (let drop = 1; drop <= most; drop++) {
        yield validStart(repairToolPairs(elided.slice(drop)));
      }
      // The request and this step's own turns still do not fit: cut the latest results further.
      for (
        let cap = Math.floor(resultCap / 2);
        cap >= MIN_RESULT_CAP_TOKENS;
        cap = Math.floor(cap / 2)
      ) {
        yield validStart(repairToolPairs(capToolResults(elided.slice(most), cap)));
      }
    };
    for (const candidate of candidates()) {
      const result = attempt(candidate);
      if (result !== undefined && result !== 'in_band') return ok(result);
    }
    // Something fit but only inside a truncation band: use it rather than shrink the notes further.
    if (held.fallback !== undefined) return ok(held.fallback);
  }
  if (input.transcript.some((m) => m.role === 'tool')) {
    return tooSmall(
      `The tool results of this step are too large for the context window of the ${input.tier} tier (${effective} tokens), even cut down. Ask about a smaller part of the board, or raise "context window" for that tier in Settings if the model supports more.`,
    );
  }
  return tooSmall(
    `The conversation no longer fits the context window of the ${input.tier} tier (${effective} tokens). Start a new conversation, or raise "context window" for that tier in Settings if the model supports more.`,
  );
}

export interface ContextDeps {
  /** The runtime pool: the builder only reads. */
  pool: Pool;
  clock: Clock;
  /** The fallback when a request carries none; the loop passes its own (`ContextRequest.calibration`). */
  calibration: Calibration;
  /** Active style-guide sections; none until the style guide exists. */
  styleGuide?: StyleGuideLoader;
  /** Instructions added to the static block per task name; they replace `TASK_INSTRUCTIONS` for that name. */
  taskInstructions?: Readonly<Record<string, string>>;
}

/** The real context builder: plugs into `RunDeps.context`. */
export function createContextBuilder(deps: ContextDeps): ContextBuilder {
  return async (input) => {
    const data = await loadContextData(deps.pool, {
      boardId: input.boardId,
      conversationId: input.task.conversationId ?? null,
      ...(deps.styleGuide === undefined ? {} : { styleGuide: deps.styleGuide }),
    });
    const extra =
      deps.taskInstructions !== undefined && Object.hasOwn(deps.taskInstructions, input.task.name)
        ? deps.taskInstructions[input.task.name]
        : undefined;
    return assembleContext(input, data, {
      now: deps.clock.now(),
      // The loop's own instance when it passes one (`ContextRequest.calibration`).
      calibration: input.calibration ?? deps.calibration,
      ...(extra === undefined ? {} : { instructions: extra }),
    });
  };
}
