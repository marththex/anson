/**
 * Token estimator, per-tier calibration, truncation rules and window helpers
 * (design 7.5, 7.5.1, 7.7 and 9.5). Everything here is pure or in-memory; nothing calls a provider.
 */

/** What a segment is. Tool definitions are `tool_schema` even though they serialize to JSON. */
export type SegmentKind = 'prose' | 'json' | 'tool_schema';

export interface Segment {
  kind: SegmentKind;
  text: string;
}

/** Share of digit characters above which text counts as digit-dense. */
export const DIGIT_DENSE_THRESHOLD = 0.15;

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Fraction of UTF-16 code units that are ASCII digits (0 for empty text). */
export function digitFraction(text: string): number {
  if (text.length === 0) return 0;
  let digits = 0;
  for (let i = 0; i < text.length; i++) {
    if (isDigit(text.charCodeAt(i))) digits++;
  }
  return digits / text.length;
}

/** Characters per token used for one segment: 4 for prose and tool schemas, 3 for JSON and digit-dense text. */
export function charsPerToken(segment: Segment): 3 | 4 {
  if (segment.kind === 'tool_schema') return 4;
  if (segment.kind === 'json') return 3;
  return digitFraction(segment.text) > DIGIT_DENSE_THRESHOLD ? 3 : 4;
}

/** Raw (uncalibrated) estimate: sum of `ceil(chars / charsPerToken)` per segment. Deterministic. */
export function estimateTokens(segments: readonly Segment[]): number {
  let total = 0;
  for (const segment of segments) {
    total += Math.ceil(segment.text.length / charsPerToken(segment));
  }
  return total;
}

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

export const CALIBRATION_START = 1.0;
export const CALIBRATION_MIN = 0.7;
export const CALIBRATION_MAX = 2.0;
/** Weight of the newest observation in the moving average. */
export const CALIBRATION_ALPHA = 0.3;

/** Storage for per-tier ratios; the default is in memory, later tasks can persist. */
export interface CalibrationStore {
  get(tier: string): number | undefined;
  set(tier: string, ratio: number): void;
  delete(tier: string): void;
}

export function createMemoryCalibrationStore(): CalibrationStore {
  const map = new Map<string, number>();
  return {
    get: (tier) => map.get(tier),
    set: (tier, ratio) => {
      map.set(tier, ratio);
    },
    delete: (tier) => {
      map.delete(tier);
    },
  };
}

export interface Calibration {
  /** Current ratio for the tier (1.0 until observed). */
  ratio(tier: string): number;
  /** `ceil(rawEstimate × ratio(tier))`, the number every fitting and budget check uses. Rounded up so budgets never under-count. */
  calibrate(tier: string, rawEstimate: number): number;
  /**
   * Feed one real call. Update rule: `ratio = 0.7·ratio + 0.3·(usageInput / rawEstimate)`, clamped to
   * 0.7–2.0, start 1.0. `usageInput` is the full prompt count (cached tokens included). Ignored when
   * `excluded` is true (the call tripped a truncation rule or returned `provider_context_overflow`),
   * or when either number is not a positive finite value. Returns the ratio after the call.
   */
  /**
   * Forget the tier's ratio (back to 1.0). Callers reset when the tier's provider, model or
   * `context_window` changes, because the old ratio describes another tokenizer.
   */
  reset(tier: string): void;
  observe(
    tier: string,
    input: { rawEstimate: number; usageInput: number; excluded: boolean },
  ): number;
}

export function clampRatio(value: number): number {
  return Math.min(CALIBRATION_MAX, Math.max(CALIBRATION_MIN, value));
}

export function createCalibration(
  store: CalibrationStore = createMemoryCalibrationStore(),
): Calibration {
  const ratio = (tier: string): number => store.get(tier) ?? CALIBRATION_START;
  return {
    ratio,
    calibrate: (tier, rawEstimate) => Math.ceil(rawEstimate * ratio(tier)),
    reset: (tier) => {
      store.delete(tier);
    },
    observe: (tier, { rawEstimate, usageInput, excluded }) => {
      const current = ratio(tier);
      if (
        excluded ||
        !Number.isFinite(rawEstimate) ||
        !Number.isFinite(usageInput) ||
        rawEstimate <= 0 ||
        usageInput <= 0
      ) {
        return current;
      }
      const observed = usageInput / rawEstimate;
      const next = clampRatio((1 - CALIBRATION_ALPHA) * current + CALIBRATION_ALPHA * observed);
      store.set(tier, next);
      return next;
    },
  };
}

// ---------------------------------------------------------------------------
// Window helpers
// ---------------------------------------------------------------------------

/**
 * `min(contextWindow, detectedContext ?? Infinity)`. A non-finite or non-positive `detectedContext`
 * counts as absent.
 */
export function effectiveWindow(contextWindow: number, detectedContext: number | null): number {
  const detected =
    detectedContext !== null && Number.isFinite(detectedContext) && detectedContext > 0
      ? detectedContext
      : Infinity;
  return Math.min(contextWindow, detected);
}

/** Share of the effective window reserved as margin. */
export const WINDOW_MARGIN = 0.1;

/**
 * `effective − maxOutputTokens − 10% of effective`, floored to an integer and clamped at 0
 * (an output larger than the window leaves nothing usable). Returns 0 when `effective` is not finite
 * or not positive, or `maxOutputTokens` is not finite or negative.
 */
export function usable(effective: number, maxOutputTokens: number): number {
  if (!Number.isFinite(effective) || effective <= 0) return 0;
  if (!Number.isFinite(maxOutputTokens) || maxOutputTokens < 0) return 0;
  return Math.max(0, Math.floor(effective - maxOutputTokens - effective * WINDOW_MARGIN));
}

// ---------------------------------------------------------------------------
// Silent-truncation rules (design 9.5)
// ---------------------------------------------------------------------------

export type TruncationRule = 'ratio' | 'half_window' | 'power_of_two';

export interface TruncationCheck {
  /** Real prompt token count from the provider, cached tokens included (D4-L1). */
  usageInput: number;
  /** Calibrated estimate: `estimateTokens(...) × ratio(tier)`. */
  calibratedEstimate: number;
  effectiveWindow: number;
  /** Informational only. Never changes the result; no rule is skipped because it is large. */
  cachedTokens?: number;
}

export const RATIO_RULE_MIN_ESTIMATE = 2000;
export const RATIO_RULE_THRESHOLD = 0.7;
export const NEAR_TOLERANCE = 8;
export const POWER_OF_TWO_MIN_EXPONENT = 11;
export const OVERSHOOT = 1.05;
export const WINDOW_SHARE_FOR_POWER_RULE = 0.6;

/** Rule 1: estimate above 2,000 and `usageInput < 0.7 × estimate`. */
export function ratioRuleFires(c: TruncationCheck): boolean {
  return (
    c.calibratedEstimate > RATIO_RULE_MIN_ESTIMATE &&
    c.usageInput < RATIO_RULE_THRESHOLD * c.calibratedEstimate
  );
}

/**
 * Rule 2: `usageInput` within 8 tokens of `floor(window / 2) + 2` (what a truncating Ollama reports)
 * while the estimate is more than 5% above it.
 */
export function halfWindowRuleFires(c: TruncationCheck): boolean {
  if (!Number.isFinite(c.effectiveWindow)) return false;
  const target = Math.floor(c.effectiveWindow / 2) + 2;
  return (
    Math.abs(c.usageInput - target) <= NEAR_TOLERANCE &&
    c.calibratedEstimate > c.usageInput * OVERSHOOT
  );
}

/**
 * Rule 3: `usageInput` within 8 tokens of 2^k (k ≥ 11), estimate more than 5% above it and at least
 * 60% of the effective window.
 */
export function powerOfTwoRuleFires(c: TruncationCheck): boolean {
  if (!(c.usageInput > 0) || !(c.calibratedEstimate > c.usageInput * OVERSHOOT)) return false;
  if (!(c.calibratedEstimate >= WINDOW_SHARE_FOR_POWER_RULE * c.effectiveWindow)) return false;
  const k = Math.round(Math.log2(c.usageInput));
  if (k < POWER_OF_TWO_MIN_EXPONENT) return false;
  return Math.abs(c.usageInput - 2 ** k) <= NEAR_TOLERANCE;
}

/** First rule that fires, in the order ratio, half_window, power_of_two; `null` when none does. */
export function detectTruncation(c: TruncationCheck): TruncationRule | null {
  if (ratioRuleFires(c)) return 'ratio';
  if (halfWindowRuleFires(c)) return 'half_window';
  if (powerOfTwoRuleFires(c)) return 'power_of_two';
  return null;
}

/**
 * Whether a call is kept out of calibration: it tripped a truncation rule, or the provider call
 * returned `provider_context_overflow` (`overflow`). Pass the result as `observe`'s `excluded`.
 */
export function shouldExclude(rule: TruncationRule | null, overflow = false): boolean {
  return overflow || rule !== null;
}
