/**
 * The minimal context builder of the loop (design 7.5 is P3-21's): one fixed system line, the
 * stored thread, then this run's own turns, trimmed from the front to fit the tier's window
 * without ever splitting a tool call from its result. P3-21 replaces it with the block layout,
 * the untrusted-data wrapping and the full window fitting; the loop only sees `ContextBuilder`.
 */
import { err, ok } from '../../shared/result.js';
import { effectiveWindow, usable } from '../providers/estimate.js';
import { estimateRequest } from './budget.js';
import { forTarget, trimToFit } from './history.js';
import type { RunMessage } from './history.js';
import type { ContextBuilder } from './run-types.js';

export const DEFAULT_SYSTEM_PROMPT =
  'You are Anson, the scrum master of this team. Answer the latest user message. ' +
  'Use the tools you are given for facts about the board, and never guess a number.';

export const defaultContextBuilder: ContextBuilder = (input) => {
  const { setup } = input;
  // A request answers the stored user message that ends the thread. Any other run (a schedule or an
  // event) carries its own instruction in `task.input`, which goes after whatever thread it posts to
  // (the board channel already holds earlier posts), so the model always sees it.
  const base: RunMessage[] = [...input.history];
  if (
    input.task.input !== undefined &&
    (input.task.trigger.type !== 'request' || base.length === 0)
  ) {
    base.push({ role: 'user', content: input.task.input });
  }
  const all = [...base, ...input.transcript];
  if (all.length === 0) {
    return err({ code: 'no_input', message: 'There is nothing for Anson to answer.' });
  }
  const origin = { providerId: setup.providerId, model: setup.model };
  const room = usable(
    effectiveWindow(setup.contextWindow, setup.detectedContext),
    setup.maxOutputTokens,
  );
  const tools = input.tools.length > 0 ? [...input.tools] : undefined;
  const fits = (candidate: typeof all): boolean =>
    estimateRequest({
      system: DEFAULT_SYSTEM_PROMPT,
      messages: forTarget(candidate, origin),
      ...(tools === undefined ? {} : { tools }),
      ...(input.responseSchema === undefined ? {} : { responseSchema: input.responseSchema }),
      reasoningEffort: setup.reasoningEffort,
      maxOutputTokens: setup.maxOutputTokens,
    }) <= room;
  return ok({
    system: DEFAULT_SYSTEM_PROMPT,
    messages: trimToFit(all, fits),
    cacheKey: `anson:${input.boardId}:${input.tier}`,
  });
};
