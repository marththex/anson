/**
 * Pure helpers of window fitting (design 7.5, 9.5): the canonical form of the tool definitions, the
 * size caps of tool results, the elision of old ones, and the token counts at which the
 * silent-truncation rules of the provider layer (`providers/estimate.ts`) could fire by chance.
 */
import { NEAR_TOLERANCE, OVERSHOOT, WINDOW_SHARE_FOR_POWER_RULE } from '../providers/estimate.js';
import type { JsonSchema, ToolDefinition } from '../providers/types.js';
import type { RunMessage } from './history.js';
import { cutUnits } from './text-cut.js';

/** The fixed part (blocks 1 to 5 and the tool definitions) may take at most this share of `usable`. */
export const FIXED_PART_SHARE = 0.5;

/** A tool result is capped at `min(4,000, 10% of usable)` tokens (design 7.5). */
export const TOOL_RESULT_MAX_TOKENS = 4_000;
export const TOOL_RESULT_SHARE = 0.1;

/** The text an old tool result is replaced with; the call structure around it stays. */
export const ELIDED_RESULT = '{"elided":true}';

// ---------------------------------------------------------------------------------------------
// Canonical tool definitions (block 2).
// ---------------------------------------------------------------------------------------------

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (typeof value !== 'object' || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = sortKeys((value as Record<string, unknown>)[key]);
  }
  return out;
}

/**
 * The tool definitions in their canonical form: sorted by name (code-unit order), every object of
 * the JSON Schema with its keys in alphabetical order (arrays such as `required` keep theirs), so
 * the same tools always serialize to the same bytes whatever order a registry or a schema converter
 * produced them in.
 */
export function canonicalTools(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: sortKeys(tool.parameters) as JsonSchema,
    }));
}

// ---------------------------------------------------------------------------------------------
// Tool results.
// ---------------------------------------------------------------------------------------------

/** The most tokens one tool result may take in a prompt of this `usable` size. */
export function toolResultCapTokens(usable: number): number {
  return Math.max(1, Math.min(TOOL_RESULT_MAX_TOKENS, Math.floor(usable * TOOL_RESULT_SHARE)));
}

/** JSON counts as three characters per token (design 7.5.1). */
const CHARS_PER_JSON_TOKEN = 3;

/**
 * A result longer than the cap becomes valid JSON that says so and keeps its start:
 * `{"truncated":true,"head":"..."}`. Other results are returned as they are.
 */
export function capToolResult(content: string, capTokens: number): string {
  const capChars = capTokens * CHARS_PER_JSON_TOKEN;
  if (content.length <= capChars) return content;
  const room = Math.max(0, capChars - 40);
  // `head` is a JSON string: escaping can make it longer than its source, so shrink until it fits.
  let head = cutUnits(content, room);
  let out = JSON.stringify({ truncated: true, head });
  while (out.length > capChars && head.length > 0) {
    head = cutUnits(head, Math.floor(head.length * 0.8));
    out = JSON.stringify({ truncated: true, head });
  }
  return out;
}

export function capToolResults(messages: readonly RunMessage[], capTokens: number): RunMessage[] {
  return messages.map((m) =>
    m.role === 'tool' ? { ...m, content: capToolResult(m.content, capTokens) } : m,
  );
}

/**
 * Indexes of the tool results that count as old, oldest first: every tool message except the
 * unbroken run of them at the very end (the answers to the latest assistant turn, which the model
 * is about to read).
 */
export function oldToolResultIndexes(messages: readonly RunMessage[]): number[] {
  let end = messages.length;
  while (end > 0 && (messages[end - 1] as RunMessage).role === 'tool') end--;
  const out: number[] = [];
  for (let i = 0; i < end; i++) {
    if ((messages[i] as RunMessage).role === 'tool') out.push(i);
  }
  return out;
}

/** The messages with the tool results at `indexes` replaced by `{"elided":true}`. */
export function elide(messages: readonly RunMessage[], indexes: readonly number[]): RunMessage[] {
  const gone = new Set(indexes);
  return messages.map((m, i) =>
    gone.has(i) && m.role === 'tool' ? { ...m, content: ELIDED_RESULT } : m,
  );
}

// ---------------------------------------------------------------------------------------------
// The half-window and power-of-two truncation rules (design 9.5).
// ---------------------------------------------------------------------------------------------

/**
 * How far above the real token count our calibrated estimate may be (20%). The rules of 9.5 need
 * the estimate more than 5% above what the provider reports; a calibrated estimate rarely
 * overshoots by much more than that.
 */
export const ESTIMATE_OVERSHOOT_BOUND = 1.2;

export interface Band {
  /** Calibrated estimates above this ... */
  above: number;
  /** ... and up to this are inside the band. */
  upTo: number;
}

/**
 * The calibrated-estimate ranges in which a prompt could *coincidentally* trip a truncation rule of
 * 9.5 although the provider cut nothing. A rule fires when the provider's count `U` is within 8
 * tokens of a target `x` while our estimate `E` is more than 5% above it. With `U` anywhere in
 * `[x - 8, x + 8]` and `E` at most 20% above `U`, the estimates at risk are
 * `1.05 (x - 8) < E <= 1.2 (x + 8)`. The targets are `floor(effective / 2) + 2` (the half-window
 * rule) and every power of two from 2,048 up to the window (the power-of-two rule, which also needs
 * `E >= 60%` of the window). A prompt whose estimate is in no band cannot be mistaken for a cut one.
 */
export function truncationBands(effective: number): Band[] {
  if (!Number.isFinite(effective) || effective <= 0) return [];
  const bands: Band[] = [];
  const half = Math.floor(effective / 2) + 2;
  bands.push({
    above: OVERSHOOT * (half - NEAR_TOLERANCE),
    upTo: ESTIMATE_OVERSHOOT_BOUND * (half + NEAR_TOLERANCE),
  });
  for (let k = 11; 2 ** k <= effective; k++) {
    const x = 2 ** k;
    const above = Math.max(
      WINDOW_SHARE_FOR_POWER_RULE * effective,
      OVERSHOOT * (x - NEAR_TOLERANCE),
    );
    const upTo = ESTIMATE_OVERSHOOT_BOUND * (x + NEAR_TOLERANCE);
    if (above < upTo) bands.push({ above, upTo });
  }
  return bands;
}

export function inTruncationBand(estimate: number, bands: readonly Band[]): boolean {
  return bands.some((b) => estimate > b.above && estimate <= b.upTo);
}
