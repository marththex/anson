/**
 * Token budgets of a run (design 7.7, REQ-AUTO-12): the estimate of the next call, the check against
 * the per-run and per-day budgets, and the usage a call is charged. All pure; the loop reads the
 * numbers from the database and writes them back (`runs-repo.ts`).
 *
 * The estimate is `calibrated(estimateTokens(prompt)) + maxOutputTokens`, with `estimateTokens`
 * JSON-aware (design 7.5.1: tool results and tool-call arguments count as JSON, tool definitions
 * and schemas at chars/4). A call is charged the provider's `usage` (input plus output; cached
 * tokens are already inside input, D4-L1), else our estimate with the `usage_estimated` flag.
 */
import { estimateTokens } from '../providers/estimate.js';
import type { Segment } from '../providers/estimate.js';
import type { ModelRequest, ModelUsage } from '../providers/types.js';

/** What the Owner set on the board (`boards.budget_run_tokens`, `budget_day_tokens`). */
export interface BudgetLimits {
  runTokens: number;
  dayTokens: number;
}

/** What is already spent: this run's committed tokens, and the board's calls of today. */
export interface BudgetUsed {
  run: number;
  day: number;
}

export interface BudgetStop {
  scope: 'run' | 'day';
  limit: number;
  used: number;
  /** What the call that would have crossed the line was estimated to cost. */
  estimate: number;
}

/** The segments of a request, for `estimateTokens` (design 7.5.1). */
export function requestSegments(request: ModelRequest): Segment[] {
  const segments: Segment[] = [{ kind: 'prose', text: request.system }];
  for (const message of request.messages) {
    if (message.role === 'user') {
      segments.push({ kind: 'prose', text: message.content });
    } else if (message.role === 'tool') {
      // Tool results are compact JSON.
      segments.push({ kind: 'json', text: message.content });
    } else {
      if (message.text !== '') segments.push({ kind: 'prose', text: message.text });
      for (const call of message.toolCalls ?? []) {
        segments.push({ kind: 'json', text: call.name });
        segments.push({
          kind: 'json',
          text:
            typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
        });
      }
      if (message.reasoning !== undefined && message.reasoning.length > 0) {
        segments.push({ kind: 'json', text: JSON.stringify(message.reasoning) });
      }
    }
  }
  if (request.tools !== undefined && request.tools.length > 0) {
    segments.push({ kind: 'tool_schema', text: JSON.stringify(request.tools) });
  }
  if (request.responseSchema !== undefined) {
    segments.push({ kind: 'tool_schema', text: JSON.stringify(request.responseSchema.schema) });
  }
  return segments;
}

/** The uncalibrated prompt estimate of a request. */
export function estimateRequest(request: ModelRequest): number {
  return estimateTokens(requestSegments(request));
}

/** `calibrated prompt estimate + maxOutputTokens`: what the next call may cost at most. */
export function callEstimate(calibratedPrompt: number, maxOutputTokens: number): number {
  return calibratedPrompt + Math.max(0, maxOutputTokens);
}

/**
 * The first budget a call would cross, or null. The run's own tokens come first; the comparison is
 * strict (`used + estimate > limit`), so a call that lands exactly on the budget runs.
 */
export function checkBudget(
  used: BudgetUsed,
  estimate: number,
  limits: BudgetLimits,
): BudgetStop | null {
  if (used.run + estimate > limits.runTokens) {
    return { scope: 'run', limit: limits.runTokens, used: used.run, estimate };
  }
  if (used.day + estimate > limits.dayTokens) {
    return { scope: 'day', limit: limits.dayTokens, used: used.day, estimate };
  }
  return null;
}

/** What one reply is charged and stored with (`model_calls`, `anson_runs` totals). */
export interface ChargedUsage {
  input: number;
  output: number;
  cached: number;
  /** True when these are our numbers because the provider sent no usage. */
  estimated: boolean;
}

export function usageTotal(usage: Pick<ChargedUsage, 'input' | 'output'>): number {
  return usage.input + usage.output;
}

/** Output tokens of a reply we have to estimate: its text as prose and its calls as JSON. */
export function estimateOutputTokens(
  text: string,
  toolCalls: readonly { name: string; arguments: unknown }[],
): number {
  const segments: Segment[] = [];
  if (text !== '') segments.push({ kind: 'prose', text });
  for (const call of toolCalls) {
    segments.push({ kind: 'json', text: call.name });
    segments.push({
      kind: 'json',
      text: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
    });
  }
  return estimateTokens(segments);
}

/**
 * The usage to charge for a reply: the provider's numbers, or, when it sent none (`estimated`), the
 * given estimates, flagged. `fallback.input` is the calibrated estimate of the prompt.
 */
export function chargeUsage(
  usage: ModelUsage,
  fallback: { input: number; output: number },
): ChargedUsage {
  if (usage.estimated) {
    return {
      input: tokenCount(fallback.input),
      output: tokenCount(fallback.output),
      cached: 0,
      estimated: true,
    };
  }
  return {
    input: tokenCount(usage.input),
    output: tokenCount(usage.output),
    cached: tokenCount(usage.cached),
    estimated: false,
  };
}

/** The most tokens one call is charged per field. Far above any real call, far below `int`, so the
 * run's sums over many calls stay inside the `integer` columns. */
export const MAX_CHARGED_TOKENS = 100_000_000;

/**
 * A provider's count as the whole, non-negative number a `model_calls` column holds. The provider
 * layer accepts any finite number, so a server that sends 12.5 or 3e9 must still get its paid call
 * recorded and counted against the budgets (P3-20 review B L1).
 */
export function tokenCount(n: number): number {
  if (!Number.isFinite(n)) return n > 0 ? MAX_CHARGED_TOKENS : 0;
  return Math.min(MAX_CHARGED_TOKENS, Math.max(0, Math.round(n)));
}

/** The sum of charged usages (the totals added to the run row). */
export function sumUsage(usages: readonly ChargedUsage[]): ChargedUsage {
  return usages.reduce<ChargedUsage>(
    (sum, u) => ({
      input: sum.input + u.input,
      output: sum.output + u.output,
      cached: sum.cached + u.cached,
      estimated: sum.estimated || u.estimated,
    }),
    { input: 0, output: 0, cached: 0, estimated: false },
  );
}

/**
 * The notice a run posts when it stops on a budget (design 7.7): what was kept and what was left.
 * Fixed words and counts only, never model or user text.
 */
export function budgetNotice(stop: BudgetStop, done: { steps: number; writes: number }): string {
  const what =
    stop.scope === 'run'
      ? `this run reached its token budget (${stop.limit} tokens, ${stop.used} used)`
      : `this board reached its token budget for today (${stop.limit} tokens, ${stop.used} used)`;
  const kept =
    done.writes === 0
      ? 'Nothing was changed on the board.'
      : `${done.writes} change${done.writes === 1 ? ' was' : 's were'} already made and ${done.writes === 1 ? 'stays' : 'stay'} (you can undo ${done.writes === 1 ? 'it' : 'them'} under "What Anson did").`;
  const raise =
    stop.scope === 'run'
      ? 'An Owner can raise the per-run budget in the board settings, and you can ask again.'
      : 'An Owner can raise the daily budget in the board settings; otherwise it resets tomorrow.';
  return `I stopped after ${done.steps} step${done.steps === 1 ? '' : 's'} because ${what}. ${kept} The rest of the task was not done. ${raise}`;
}
