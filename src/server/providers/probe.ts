/**
 * The context-window probe (design 9.7 item 5, REQ-PROV-12#3, D4-M1/D4-L3), shared by Test
 * connection and the Ollama e2e preflight.
 *
 * A server that is started with a smaller context than `context_window` may cut the prompt without
 * an error and report only what it kept (a truncating Ollama says about window/2 + 2). The probe
 * sends one prompt of `context_window - margin` tokens of repeated " the" with one output token,
 * and reads only `usage.input`: it passes when that is at least 90% of the size sent. After a
 * failure it steps down to 75%, 50% and 25% of `context_window` (each minus the same margin) and
 * stops at the first size that passes. That size, the prompt size actually sent, is the lower bound
 * stored as `detected_context` ("at least N"); a truncated count is never a window and is never
 * stored. At most four calls, and only after a failure.
 *
 * Nothing here logs. The prompt is a plain repeat of one word, built from the size alone, so it is
 * deterministic and costs one string allocation. The caller persists `detectedContext`.
 */
import { MAX_TIMEOUT_MS } from './client.js';
import { failureKind, type ModelError } from './errors.js';
import type { ModelClient } from './model-client.js';
import type { ModelCallConfig, ModelRequest, ReasoningEffort } from './types.js';

/** Share of the requested size that `usage.input` must reach for a probe to pass. */
export const PROBE_PASS_RATIO = 0.9;
/** Smallest margin, in tokens, kept below each probed size (room for the chat template). */
export const PROBE_MIN_MARGIN = 256;
/** Share of `context_window` kept as margin when that is more than `PROBE_MIN_MARGIN`. */
export const PROBE_MARGIN_SHARE = 0.03;
/** The first probe and the step-down sizes, as a percentage of `context_window`. */
export const PROBE_STEPS = [100, 75, 50, 25] as const;
export type ProbeStep = (typeof PROBE_STEPS)[number];
/** Most tokens one probe sends, whatever the setting (a 10,000,000-token window is probed at this size). */
export const MAX_PROBE_TOKENS = 2_000_000;
/**
 * Shown next to the "Probe context size" button (P3-11, P3-31; design 9.7): the probe really sends
 * a prompt as long as the setting.
 */
export const PROBE_COST_WARNING =
  'The context probe sends a prompt as long as the whole context_window setting (up to four, if the server cuts the first), so on a paid provider it uses that many input tokens.';
/** The word the prompt repeats: about one token each in common tokenizers. */
export const PROBE_WORD = ' the';
/** Longest the whole probe may take unless the caller says otherwise (it is one slow call per size). */
export const DEFAULT_PROBE_BUDGET_MS = 300_000;
/** `AbortSignal.timeout` accepts at most this many milliseconds (2^31 - 1). */
export const MAX_TIMER_MS = 2_147_483_647;
/**
 * The least time one probe call may take before the HTTP layer gives up: a big prompt on a CPU host
 * is slow, so the provider's own timeout (default 120 s) is raised to this (still bounded by the
 * probe's time budget and by the client's maximum).
 */
export const PROBE_CALL_TIMEOUT_MS = 600_000;

/**
 * A time budget as `AbortSignal.timeout` can take it: a number above 0 is used (at most 2^31 - 1,
 * so Infinity means that), anything else (NaN, 0, a negative, a missing value) is `fallback`.
 */
export function boundedTimeoutMs(ms: number | undefined, fallback: number): number {
  if (ms === undefined || Number.isNaN(ms) || ms <= 0) return fallback;
  return Math.min(ms, MAX_TIMER_MS);
}

/** The timeout of one probe call for a provider whose own timeout is `providerTimeoutMs`. */
export function probeCallTimeoutMs(providerTimeoutMs: number): number {
  return Math.min(MAX_TIMEOUT_MS, Math.max(providerTimeoutMs, PROBE_CALL_TIMEOUT_MS));
}

const PROBE_SYSTEM = 'You are a connectivity test.';

/**
 * The warning texts of design 9.7 item 5, with `{n}` where the number goes. Design 9.7 quotes them
 * word for word (a test compares), so the server, the UI and the docs say the same thing.
 */
export const PROBE_CUT_WARNING_TEMPLATE =
  'The server cut the prompt; its context is at least {n} tokens. Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or set context_window to about {n}.';
export const PROBE_NONE_WARNING_TEMPLATE =
  'The server cut the prompt at every size tried; its context is under 25% of the context_window setting ({n} tokens). Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or lower context_window.';

/**
 * The texts for a server that answers with an error because the prompt is too long
 * (`provider_context_overflow`: OpenAI, Azure, vLLM, OpenRouter, ...), as opposed to one that cuts
 * the prompt silently (Ollama). Design 9.7 quotes them word for word too.
 */
export const PROBE_REJECTED_WARNING_TEMPLATE =
  'The server refused the prompt as too long; its context is at least {n} tokens. Set context_window to about {n}.';
export const PROBE_REJECTED_NONE_WARNING_TEMPLATE =
  'The server refused the prompt as too long at every size tried; its context is under 25% of the context_window setting ({n} tokens). Lower context_window.';

/**
 * The "no size passed" texts when the first size was capped (a window above about 2.7 million):
 * the smallest size tried is not 25% of the setting, so the number is named as that size.
 */
export const PROBE_NONE_CAPPED_WARNING_TEMPLATE =
  'The server cut the prompt at every size tried; its context is under {n} tokens, the smallest size tried (the context_window setting is too large to probe in full). Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or lower context_window.';
export const PROBE_REJECTED_NONE_CAPPED_WARNING_TEMPLATE =
  'The server refused the prompt as too long at every size tried; its context is under {n} tokens, the smallest size tried (the context_window setting is too large to probe in full). Lower context_window.';

function formatCount(n: number): string {
  return n.toLocaleString('en-US');
}

export function probeCutWarning(detected: number): string {
  return PROBE_CUT_WARNING_TEMPLATE.replaceAll('{n}', formatCount(detected));
}

export function probeRejectedWarning(detected: number): string {
  return PROBE_REJECTED_WARNING_TEMPLATE.replaceAll('{n}', formatCount(detected));
}

export function probeRejectedNoneWarning(quarterWindow: number): string {
  return PROBE_REJECTED_NONE_WARNING_TEMPLATE.replaceAll('{n}', formatCount(quarterWindow));
}

export function probeNoneWarning(quarterWindow: number): string {
  return PROBE_NONE_WARNING_TEMPLATE.replaceAll('{n}', formatCount(quarterWindow));
}

/** The capped variants: `smallest` is the smallest size tried. */
export function probeNoneCappedWarning(smallest: number): string {
  return PROBE_NONE_CAPPED_WARNING_TEMPLATE.replaceAll('{n}', formatCount(smallest));
}

export function probeRejectedNoneCappedWarning(smallest: number): string {
  return PROBE_REJECTED_NONE_CAPPED_WARNING_TEMPLATE.replaceAll('{n}', formatCount(smallest));
}

/**
 * The fewest prompt tokens a probe of `size` tokens must report to pass: 90% of the size, rounded
 * down to a whole token (the server counts whole tokens). Exactly this passes; one less steps down.
 */
export function probeThreshold(size: number): number {
  // The small epsilon keeps 0.9 * 10 style products that land just under an integer from rounding down.
  return Math.floor(size * PROBE_PASS_RATIO + 1e-9);
}

/** `max(256, 3% of the window)`, rounded up (D4-L3). */
export function probeMargin(contextWindow: number): number {
  return Math.max(PROBE_MIN_MARGIN, Math.ceil(PROBE_MARGIN_SHARE * contextWindow));
}

/** Tokens of one probe: `percent` of the window minus the margin (never below 0). */
export function probeSize(contextWindow: number, percent: ProbeStep = 100): number {
  return Math.max(0, Math.floor((contextWindow * percent) / 100) - probeMargin(contextWindow));
}

/** The prompt of a probe: the same word, `tokens` times. */
export function probePrompt(tokens: number): string {
  return PROBE_WORD.repeat(tokens);
}

export type ProbeCause = 'cut' | 'rejected';

export interface ContextProbeReport {
  /** Tokens asked for in the first probe (`context_window - margin`, or the `size` given). */
  requested: number;
  /** `usage.input` the first probe reported; 0 when it failed with an error or reported none. */
  reported: number;
  /** True when the first probe passed: the server took the whole prompt. */
  ok: boolean;
  warn?: string;
  /**
   * Set when the first probe failed and a step-down passed: the prompt size sent in that probe, a
   * lower bound ("at least N", within about 25% of the real window). Never a truncated count.
   */
  detected?: number;
  /** The percentage of the step that passed (100 when the first did): of `context_window`, or, when
   * the first size was capped (a window above about 2.7 million), of that capped size. Absent when
   * a first probe that passed was not the full-window size (a `size` was given, or it was capped). */
  step?: ProbeStep;
  /**
   * Why the prompt failed, when it did: `cut` (the server took a prompt but read only part of it,
   * as Ollama does) or `rejected` (it answered with a context-overflow error at every size that
   * failed). The warning text follows the cause. Absent when the first probe passed or the probe
   * reached no verdict.
   */
  cause?: ProbeCause;
  /**
   * What to store in `model_tiers.detected_context`: a number (`detected`), `null` to clear it (the
   * full-window probe passed, or no step passed: an older lower bound no longer holds), or absent
   * when the probe reached no verdict (an error, a cancel or the time budget) or passed only at a
   * size smaller than the window (a `size` was given or the size was capped), which leaves it as it is.
   */
  detectedContext?: number | null;
  /** Calls made. */
  calls: number;
  ms: number;
  /** Why the probe reached no verdict (redacted, no model text). */
  error?: string;
  cancelled?: true;
  timedOut?: true;
}

export interface ProbeOptions {
  client: Pick<ModelClient, 'complete'>;
  config: ModelCallConfig;
  /** The tier's `context_window`. */
  contextWindow: number;
  /** Stops the probe; a call in flight ends as cancelled. */
  signal?: AbortSignal;
  /** Longest the whole probe may take (default 5 minutes; NaN, 0 or a negative means the default,
   * more than 2^31 - 1 ms is cut to that). */
  timeBudgetMs?: number;
  /** Effort sent with the probe (default `none`; the client drops the field if it is refused). */
  reasoningEffort?: ReasoningEffort;
}

type CallOutcome =
  | { kind: 'reported'; input: number }
  /** The server said the prompt does not fit (`provider_context_overflow`): this size failed. */
  | { kind: 'overflow' }
  /** The provider reported no usage: the probe cannot judge any size. */
  | { kind: 'unavailable' }
  | { kind: 'stop'; error: ModelError };

/** True when `usage` says how many prompt tokens the server counted. */
function usableInput(usage: { input: number; estimated: boolean }): boolean {
  return !usage.estimated && Number.isFinite(usage.input) && usage.input > 0;
}

/**
 * One probe call. A reasoning model may spend its single output token before writing anything
 * (`finish: length`, no text): that reply is still a reply with `usage.input`, and the call
 * sets `lengthRetry: false`, so the client does not send the huge prompt a second time.
 */
async function callOnce(
  options: ProbeOptions,
  size: number,
  signal: AbortSignal,
): Promise<CallOutcome> {
  const request: ModelRequest = {
    system: PROBE_SYSTEM,
    messages: [{ role: 'user', content: probePrompt(size) }],
    reasoningEffort: options.reasoningEffort ?? 'none',
    // One output token; the Responses adapter raises it to the API minimum of 16, and the probe
    // reads only `usage.input`, so a longer reply changes nothing.
    maxOutputTokens: 1,
    signal,
  };
  // A big prompt is not sent twice because of a network blip: the probe makes no retries of its own.
  const config: ModelCallConfig = {
    ...options.config,
    lengthRetry: false,
    provider: {
      ...options.config.provider,
      maxRetries: 0,
      timeoutMs: probeCallTimeoutMs(options.config.provider.timeoutMs),
    },
  };
  const result = await options.client.complete(config, request);
  if (result.ok) {
    return usableInput(result.value.usage)
      ? { kind: 'reported', input: result.value.usage.input }
      : { kind: 'unavailable' };
  }
  const error = result.error;
  if (failureKind(error) === 'provider_context_overflow') return { kind: 'overflow' };
  return { kind: 'stop', error };
}

/** The probe's budget and the caller's signal as one signal, and which of them ended it. */
function probeSignal(options: ProbeOptions): {
  signal: AbortSignal;
  cause: () => 'cancelled' | 'timed_out' | undefined;
} {
  const budget = AbortSignal.timeout(
    boundedTimeoutMs(options.timeBudgetMs, DEFAULT_PROBE_BUDGET_MS),
  );
  const signal = options.signal === undefined ? budget : AbortSignal.any([options.signal, budget]);
  return {
    signal,
    cause: () =>
      options.signal?.aborted === true ? 'cancelled' : budget.aborted ? 'timed_out' : undefined,
  };
}

/**
 * Runs the probe (see the file comment). Never throws and never rejects: every outcome is in the
 * report. `size` replaces the size of the first probe (the step-down sizes still follow
 * `contextWindow`, and a step that is not smaller than a size that failed is skipped).
 */
export async function probeContext(
  options: ProbeOptions,
  size?: number,
): Promise<ContextProbeReport> {
  const started = performance.now();
  const window = options.contextWindow;
  // A size from the caller must be a whole number of tokens within the limit; the sizes derived from
  // the window are capped instead (a window of 10 million is probed at `MAX_PROBE_TOKENS`).
  const sizeError =
    size === undefined
      ? undefined
      : !Number.isSafeInteger(size) || size < 1
        ? 'The probe size must be a whole number of tokens, at least 1.'
        : size > MAX_PROBE_TOKENS
          ? `The probe size is above the limit of ${formatCount(MAX_PROBE_TOKENS)} tokens.`
          : undefined;
  const derived = Number.isFinite(window) ? probeSize(Math.floor(window), 100) : 0;
  const first = size ?? Math.min(derived, MAX_PROBE_TOKENS);
  // True when a pass proves less than the whole window: a smaller size was asked for, or capped.
  const partial = size !== undefined || derived > MAX_PROBE_TOKENS;
  const report: ContextProbeReport = {
    requested: sizeError === undefined && Number.isSafeInteger(first) ? Math.max(0, first) : 0,
    reported: 0,
    ok: false,
    calls: 0,
    ms: 0,
  };
  const finish = (): ContextProbeReport => {
    report.ms = Math.round(performance.now() - started);
    return report;
  };
  if (sizeError !== undefined) {
    report.error = sizeError;
    return finish();
  }
  if (!Number.isSafeInteger(window) || window <= 0 || report.requested < 1) {
    report.error = 'The context_window setting is not valid or too small to probe.';
    return finish();
  }

  // The step sizes follow the window; when the first size was capped (a window above about 2.7
  // million) they follow the capped size instead, so the step-down still has sizes to try.
  const capped = size === undefined && derived > MAX_PROBE_TOKENS;
  const steps: { percent: ProbeStep; size: number }[] = [
    { percent: 100, size: report.requested },
    ...PROBE_STEPS.filter((p) => p !== 100)
      .map((percent) => ({
        percent,
        size: capped
          ? Math.floor((report.requested * percent) / 100)
          : Math.min(probeSize(window, percent), MAX_PROBE_TOKENS),
      }))
      .filter((step) => step.size >= 1 && step.size < report.requested),
  ];

  const { signal, cause } = probeSignal(options);
  // True while every failed size was an error reply (context overflow) and none a cut prompt.
  let allRejected = true;
  for (const step of steps) {
    const ended = cause();
    if (ended !== undefined || signal.aborted) {
      return stopped(report, cause() ?? 'cancelled', finish);
    }
    report.calls++;
    const outcome = await callOnce(options, step.size, signal);
    if (outcome.kind === 'stop') {
      const why = cause();
      if (why !== undefined || failureKind(outcome.error) === 'cancelled') {
        return stopped(report, why ?? 'cancelled', finish);
      }
      report.error = outcome.error.message;
      return finish();
    }
    if (outcome.kind === 'unavailable') {
      report.error =
        'The provider did not report how many tokens it read, so the context size cannot be checked.';
      return finish();
    }
    const reported = outcome.kind === 'reported' ? outcome.input : 0;
    if (step.percent === 100) report.reported = reported;
    if (outcome.kind === 'reported' && reported >= probeThreshold(step.size)) {
      if (step.percent === 100) {
        report.ok = true;
        if (!partial) {
          report.step = 100;
          report.detectedContext = null;
        }
      } else {
        report.step = step.percent;
        report.detected = step.size;
        report.detectedContext = step.size;
        report.cause = allRejected ? 'rejected' : 'cut';
        report.warn = allRejected ? probeRejectedWarning(step.size) : probeCutWarning(step.size);
      }
      return finish();
    }
    if (outcome.kind === 'reported') allRejected = false;
  }
  // Every size was cut: nothing is a usable lower bound, and an older stored one no longer holds.
  report.detectedContext = null;
  report.cause = allRejected ? 'rejected' : 'cut';
  if (capped) {
    // The smallest size tried is not 25% of the setting: name it as what it is.
    const smallest = steps[steps.length - 1]?.size ?? report.requested;
    report.warn = allRejected
      ? probeRejectedNoneCappedWarning(smallest)
      : probeNoneCappedWarning(smallest);
  } else {
    const quarter = Math.floor(window / 4);
    report.warn = allRejected ? probeRejectedNoneWarning(quarter) : probeNoneWarning(quarter);
  }
  return finish();
}

function stopped(
  report: ContextProbeReport,
  cause: 'cancelled' | 'timed_out',
  finish: () => ContextProbeReport,
): ContextProbeReport {
  if (cause === 'cancelled') {
    report.cancelled = true;
    report.error = 'The context probe was cancelled.';
  } else {
    report.timedOut = true;
    report.error = 'The context probe ran out of time.';
  }
  return finish();
}

/** What identifies a tier's mapping for `detected_context`: a change of any of these clears it. */
export interface DetectedContextKey {
  providerId: string;
  model: string;
  contextWindow: number;
}

/**
 * `model_tiers.detected_context` after an edit of the tier: cleared (`null`) when the provider, the
 * model or `context_window` changed, because the old lower bound described another server setup;
 * otherwise kept. P3-11's tier service calls this on every tier update (design 7.5).
 */
export function detectedContextAfterChange(
  stored: number | null,
  before: DetectedContextKey,
  after: DetectedContextKey,
): number | null {
  const same =
    before.providerId === after.providerId &&
    before.model === after.model &&
    before.contextWindow === after.contextWindow;
  return same ? stored : null;
}
