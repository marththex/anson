/**
 * What happens to a tool's result before the model sees it (design 7.3 `execTool`, 7.4, 7.8,
 * REQ-TOOL-02, REQ-TOOL-05): text written by people is wrapped in `<untrusted>`, a list is cut to 25
 * rows, the whole result to 4,000 estimated tokens (less when the window is small), and the results
 * of the parallel calls of one step share a budget so that the latest results alone cannot overflow
 * the window. A cut result says so (`truncated: true`) and tells the model to narrow the query.
 */
import { capToolResult, NARROW_HINT, toolResultCapTokens } from '../context-fit.js';
import { untrusted } from '../untrusted.js';

/** A result holds at most this many rows per list (REQ-TOOL-02#1). */
export const MAX_ROWS = 25;

/**
 * JSON `content` longer than this is not parsed: its start is wrapped as one block of text. A longer
 * result is never an error: it is cut to the token cap like every other (REQ-TOOL-02#2).
 */
export const MAX_RESULT_INPUT_CHARS = 256_000;

/** At most this many tool calls run in one step; the others are told to come back next step. */
export const MAX_CALLS_PER_STEP = 8;

/** The results of one step together take at most this share of `usable` (and `STEP_RESULTS_MAX_TOKENS`). */
export const STEP_RESULTS_SHARE = 0.25;
export const STEP_RESULTS_MAX_TOKENS = 12_000;

/** A call that would get fewer tokens than this is not run (its result would be only a cut stub). */
export const MIN_CALL_RESULT_TOKENS = 100;

/** JSON counts as three characters per token (design 7.5.1). */
const CHARS_PER_TOKEN = 3;

/**
 * Text that a person (or anything outside the system) wrote, inside a tool result. Serializing the
 * result wraps it in `<untrusted source="...">` with every framing tag in it escaped. Use it in a
 * result `value` to name the source of a text (`item:ANS-12:title`); `shapeResult` wraps every other
 * string outside the safe fields anyway (`wrapText`), with the field name as the source.
 */
export class UserText {
  constructor(
    readonly source: string,
    readonly text: string,
  ) {}

  toJSON(): string {
    return untrusted(this.source, this.text);
  }
}

export function userText(source: string, text: string): UserText {
  return new UserText(source, text);
}

/**
 * Text the system wrote itself (a refusal, a fixed message): the one way to send a string outside
 * the safe fields without wrapping it. Never build it from board text, or from anything a person or
 * a model wrote.
 */
export class SystemText {
  constructor(readonly text: string) {}

  toJSON(): string {
    return this.text;
  }
}

export function systemText(text: string): SystemText {
  return new SystemText(text);
}

const MAX_DEPTH = 32;

/**
 * The fields of a result that may hold a string without it being wrapped: ids, keys, enums,
 * statuses, dates and counts, which the system writes. A string is left as it is only when its
 * field is on this list AND its value has the shape of such a value (`SAFE_VALUE`). Every other
 * string in a result (a title, a name, a description, a comment, a reason, a label, or anything
 * with a space or a tag in it) is wrapped in `<untrusted>` here, whether the handler returned a
 * `value` or JSON `content`, so a handler cannot send board text unwrapped by forgetting
 * `userText`: wrapping is the default and the allow-list is what is safe.
 */
const SAFE_KEY =
  /^(?:id|key|status|type|kind|state|role|error|code|unit|metric|group|tier|task|priority|direction|outcome|severity|format|date|day|at|loaded|refused|tools)$|(?:Id|Ids|Key|Keys|At|Date|Status|Type|Kind|Count)$/;

/** The longest string of a safe field: a uuid is 36, an item key at most 40, a date 35. */
const MAX_SAFE_LENGTH = 64;

/** The shapes of the values the system writes: uuid, item key, ISO date, number, enum token. */
const SAFE_VALUE: readonly RegExp[] = [
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[A-Z][A-Z0-9]+-\d+$/,
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?)?$/,
  /^-?\d{1,15}(?:\.\d{1,9})?$/,
  /^[a-z0-9_.-]{1,64}$/,
];

function isSafeValue(value: string): boolean {
  return value.length <= MAX_SAFE_LENGTH && SAFE_VALUE.some((shape) => shape.test(value));
}

/** The label of the `source` of text a tool returned without saying where it came from. */
const FIELD_SOURCE = 'tool_result:';

/**
 * A copy of `value` with every string that is not in a safe field wrapped (see `SAFE_KEY`). An
 * object that has `toJSON` (an already wrapped `UserText`, a Date) is kept as it is. Text deeper than
 * `MAX_DEPTH` levels is wrapped as one block of JSON. Object keys are not wrapped: a tool returns a
 * list of rows, not a map keyed by names.
 */
export function wrapText(value: unknown, key?: string, depth = 0): unknown {
  if (typeof value === 'string') {
    const safe = key !== undefined && SAFE_KEY.test(key) && isSafeValue(value);
    return safe ? value : new UserText(FIELD_SOURCE + (key ?? 'value'), value);
  }
  if (typeof value !== 'object' || value === null) return value;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  if (depth >= MAX_DEPTH) {
    return new UserText(FIELD_SOURCE + (key ?? 'value'), JSON.stringify(value));
  }
  if (Array.isArray(value)) {
    return (value as unknown[]).map((row) => wrapText(row, key, depth + 1));
  }
  const copy: Record<string, unknown> = {};
  for (const [name, item] of Object.entries(value)) {
    setOwn(copy, name, wrapText(item, name, depth + 1));
  }
  return copy;
}

interface Walk {
  cut: boolean;
}

function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // `__proto__` from parsed JSON is an own key; a plain assignment would change the prototype.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function walk(value: unknown, depth: number, state: Walk): unknown {
  if (typeof value !== 'object' || value === null) return value;
  // An object with `toJSON` (a UserText, a Date) is one value: `JSON.stringify` turns it into text.
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  if (depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    const rows: unknown[] = value as unknown[];
    const kept = rows.length > MAX_ROWS ? rows.slice(0, MAX_ROWS) : rows;
    if (kept !== rows) state.cut = true;
    return kept.map((row) => walk(row, depth + 1, state));
  }
  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    setOwn(copy, key, walk(item, depth + 1, state));
  }
  return copy;
}

/**
 * The value with every list cut to 25 rows (a copy; the handler's data is not touched). A result
 * that was cut gets `truncated: true` and a hint to narrow the query; a list at the top becomes
 * `{rows, truncated, hint}`.
 */
export function capRows(value: unknown): { value: unknown; cut: boolean } {
  const state: Walk = { cut: false };
  const copy = walk(value, 0, state);
  if (!state.cut) return { value, cut: false };
  const object: Record<string, unknown> = Array.isArray(copy)
    ? { rows: copy }
    : (copy as Record<string, unknown>);
  setOwn(object, 'truncated', true);
  // A system sentence, not data: it must not be wrapped with the rest of the result.
  if (!Object.hasOwn(object, 'hint')) setOwn(object, 'hint', systemText(NARROW_HINT));
  return { value: object, cut: true };
}

export type Shaped =
  { ok: true; content: string; truncated: boolean } | { ok: false; error: 'internal' };

/** What a handler returned: text, or a value that is serialized here. */
export interface RawResult {
  content?: string | undefined;
  value?: unknown;
}

/** The first `max` UTF-16 units, without a lone high surrogate at the end. */
function headOf(text: string, max: number): string {
  let end = Math.min(text.length, max);
  const last = end > 0 ? text.charCodeAt(end - 1) : 0;
  if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
  return text.slice(0, end);
}

/**
 * The text the model gets for a result: cut to 25 rows, every string outside the safe fields wrapped
 * in `<untrusted>` (`wrapText`; for a `value` and for JSON `content` alike, and text that is not
 * JSON as one block), then cut to `capTokens` (a result of any length: `{"truncated":true,"hint":...,
 * "head":...}`, valid JSON, never over the cap). Never throws.
 */
export function shapeResult(raw: RawResult, capTokens: number): Shaped {
  let content: string;
  let cut = false;
  if (raw.content !== undefined) {
    let text = raw.content;
    if (text.length > MAX_RESULT_INPUT_CHARS) {
      // Too long to parse: its start is wrapped as text.
      text = headOf(text, MAX_RESULT_INPUT_CHARS);
      cut = true;
    }
    const first = cut ? '' : text.trimStart().charAt(0);
    let parsed: unknown;
    let valid = false;
    if (first === '{' || first === '[') {
      try {
        parsed = JSON.parse(text);
        valid = true;
      } catch {
        valid = false;
      }
    }
    try {
      if (valid) {
        const capped = capRows(parsed);
        cut = capped.cut;
        content = JSON.stringify(wrapText(capped.value));
      } else {
        // Text that is not a JSON object or list is one block of data.
        content = JSON.stringify(wrapText(text));
      }
    } catch {
      return { ok: false, error: 'internal' };
    }
  } else {
    let text: string | undefined;
    try {
      const capped = capRows(raw.value);
      cut = capped.cut;
      text = JSON.stringify(wrapText(capped.value));
    } catch {
      return { ok: false, error: 'internal' };
    }
    if (text === undefined) return { ok: false, error: 'internal' };
    content = text;
  }
  const capped = capToolResult(content, capTokens);
  return { ok: true, content: capped, truncated: cut || capped !== content };
}

// ---------------------------------------------------------------------------------------------
// The results of one step
// ---------------------------------------------------------------------------------------------

export interface ResultLimits {
  /** One result: `min(4,000, 10% of usable)` tokens, the cap the builder applies too. */
  perResult: number;
  /** The results of one step together. */
  perStep: number;
}

export function resultLimits(usable: number): ResultLimits {
  const perResult = toolResultCapTokens(usable);
  const perStep = Math.max(
    perResult,
    Math.min(STEP_RESULTS_MAX_TOKENS, Math.floor(usable * STEP_RESULTS_SHARE)),
  );
  return { perResult, perStep };
}

export type StepGate =
  | { ok: true; capTokens: number }
  | { ok: false; error: 'too_many_calls' | 'step_results_full'; message: string };

export function resultTokens(content: string): number {
  return Math.ceil(content.length / CHARS_PER_TOKEN);
}

/**
 * The budget of the parallel calls of one step (REQ-TOOL-02, P3-21 review B L2): at most
 * `MAX_CALLS_PER_STEP` calls run, and each result may take what is left of the step's share. A call
 * the budget refuses is not run (nothing is written, nothing is lost: the model makes it in the
 * next step). `next()` is asked before a call, `spend()` after it.
 */
export class StepResults {
  private calls = 0;
  private spent = 0;

  constructor(
    readonly limits: ResultLimits,
    readonly maxCalls: number = MAX_CALLS_PER_STEP,
  ) {}

  next(): StepGate {
    this.calls++;
    if (this.calls > this.maxCalls) {
      return {
        ok: false,
        error: 'too_many_calls',
        message: `At most ${this.maxCalls} tool calls run in one step. This call was not run; make it in the next step.`,
      };
    }
    const left = this.limits.perStep - this.spent;
    if (left < Math.min(MIN_CALL_RESULT_TOKENS, this.limits.perResult)) {
      return {
        ok: false,
        error: 'step_results_full',
        message:
          'The results of this step already fill the room for tool results. This call was not run; make it in the next step and ask for less.',
      };
    }
    return { ok: true, capTokens: Math.min(this.limits.perResult, left) };
  }

  spend(content: string): void {
    this.spent += resultTokens(content);
  }
}
