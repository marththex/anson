/**
 * Pure helpers of window fitting (design 7.5, 9.5): the canonical form of the tool definitions, the
 * size caps of tool results, the elision of old ones, and the token counts at which the
 * silent-truncation rules of the provider layer (`providers/estimate.ts`) could fire by chance.
 */
import {
  estimateTokens,
  NEAR_TOLERANCE,
  OVERSHOOT,
  WINDOW_SHARE_FOR_POWER_RULE,
} from '../providers/estimate.js';
import type { JsonSchema, ToolDefinition } from '../providers/types.js';
import type { RunMessage } from './history.js';
import { cutUnits } from './text-cut.js';

/** The fixed part (blocks 1 to 5 and the tool definitions) may take at most this share of `usable`. */
export const FIXED_PART_SHARE = 0.5;

/** The most calibrated tokens the fixed part may take of a prompt whose usable size is `usable`. */
export function fixedPartMax(usable: number): number {
  return Math.floor(FIXED_PART_SHARE * usable);
}

/**
 * The 50% rule of design 7.5: does a fixed part of this calibrated size fit? The context builder
 * asks it for every shrink step of the prompt, and `request_tools` asks it before it grants a group
 * (design 7.4), so a chat cannot grow into `context_too_small`. There is no other formula.
 */
export function fixedPartFits(calibratedFixed: number, usable: number): boolean {
  return calibratedFixed <= fixedPartMax(usable);
}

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

/**
 * The raw (uncalibrated) estimate of tool definitions as the loop counts them: one `tool_schema`
 * segment of the JSON the request carries (`requestSegments`, design 7.5.1). The size budget of a
 * task (4,000 tokens, 6,000 for a chat with every group) is asserted on this number.
 */
export function toolsTokens(tools: readonly ToolDefinition[]): number {
  if (tools.length === 0) return 0;
  return estimateTokens([{ kind: 'tool_schema', text: JSON.stringify(canonicalTools(tools)) }]);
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

/** What a cut result tells the model (REQ-TOOL-02#2); a shorter line when the cap is tiny. */
export const NARROW_HINT = 'Narrow the query: add filters or ask for fewer rows.';
const NARROW_HINT_SHORT = 'Narrow the query.';

/** The hint that fits a cap: the long one needs about 120 characters of room. */
export function narrowHint(capTokens: number): string {
  return capTokens * CHARS_PER_JSON_TOKEN >= 150 ? NARROW_HINT : NARROW_HINT_SHORT;
}

/**
 * A result longer than the cap becomes valid JSON that says so, tells the model to narrow the
 * query, and keeps its start: `{"truncated":true,"hint":"...","head":"..."}`. The head never ends
 * inside a wrapper: its open `<untrusted>` tags are closed (`closeWrappers`). Other results are
 * returned as they are.
 */
const OPEN_TAG = '<untrusted';
const CLOSE_TAG = '</untrusted>';

/**
 * A head cut out of a result must not end inside a wrapper: a partial tag at its end is dropped
 * (`<untrus`, `<untrusted source=...`, `</untr`), a lone backslash (half an escape) too, and every
 * `<untrusted` still open gets its `</untrusted>`. Text inside a wrapper has its own tags escaped
 * (`<\untrusted`), so only real tags are counted.
 */
function closeWrappers(head: string): string {
  let text = head;
  const lt = text.lastIndexOf('<');
  if (lt >= 0 && !text.includes('>', lt)) {
    const tail = text.slice(lt);
    if (tail.startsWith(OPEN_TAG) || OPEN_TAG.startsWith(tail) || CLOSE_TAG.startsWith(tail)) {
      text = text.slice(0, lt);
    }
  }
  const slashes = /\\*$/.exec(text)?.[0].length ?? 0;
  if (slashes % 2 === 1) text = text.slice(0, -1);
  const opened = text.split(OPEN_TAG).length - 1;
  const closed = text.split(CLOSE_TAG).length - 1;
  return opened > closed ? text + CLOSE_TAG.repeat(opened - closed) : text;
}

export function capToolResult(content: string, capTokens: number): string {
  const capChars = capTokens * CHARS_PER_JSON_TOKEN;
  if (content.length <= capChars) return content;
  const hint = narrowHint(capTokens);
  const shell = (head: string): string => JSON.stringify({ truncated: true, hint, head });
  const room = Math.max(0, capChars - shell('').length);
  // `head` is a JSON string: escaping can make it longer than its source, so shrink until it fits.
  let head = cutUnits(content, room);
  let out = shell(closeWrappers(head));
  while (out.length > capChars && head.length > 0) {
    // Shrink in proportion to how far escaping made the head grow (it stays exact for uniform
    // text), and by at least one unit so the loop ends.
    const fixed = shell('').length;
    const next = Math.floor((head.length * (capChars - fixed)) / (out.length - fixed));
    head = cutUnits(head, Math.min(next, head.length - 1));
    out = shell(closeWrappers(head));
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
