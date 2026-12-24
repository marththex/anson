/**
 * Tool-call arguments, shared by both request formats: reading what a model sent (parsed JSON, or
 * the raw text when it is not JSON) and writing a call back as the JSON text the formats expect.
 */
import type { CanonicalToolCall } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Most distinct tool calls (Chat) or output items (Responses) one streamed reply may have. */
export const MAX_TOOL_CALLS_PER_REPLY = 128;

/** Deepest nesting of arguments JSON that is parsed; deeper text stays a raw string (as invalid JSON does). */
export const MAX_ARGUMENT_DEPTH = 64;

/**
 * Is the JSON text nested deeper than `limit`? A scan without recursion: it counts `[` and `{`
 * outside strings, so it is linear and cannot overflow the stack, whatever the input.
 */
export function exceedsDepth(text: string, limit: number): boolean {
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 0x5c) i++;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x5b || c === 0x7b) {
      if (++depth > limit) return true;
    } else if (c === 0x5d || c === 0x7d) {
      depth--;
    }
  }
  return false;
}

/** What arguments that were sent as an object nested too deeply become (a raw string, like invalid JSON). */
export const TOO_DEEP_ARGUMENTS = '[the arguments are nested too deeply]';

/** Is an already parsed value nested deeper than `limit`? An explicit stack, no recursion. */
export function valueExceedsDepth(value: unknown, limit: number): boolean {
  const stack: Array<{ node: unknown; depth: number }> = [{ node: value, depth: 0 }];
  for (let top = stack.pop(); top !== undefined; top = stack.pop()) {
    const { node, depth } = top;
    if (typeof node !== 'object' || node === null) continue;
    if (depth + 1 > limit) return true;
    const children: unknown[] = Array.isArray(node) ? node : Object.values(node);
    for (const child of children) {
      if (typeof child === 'object' && child !== null)
        stack.push({ node: child, depth: depth + 1 });
    }
  }
  return false;
}

/** `"{...}"` parses; text that is not JSON stays as the raw string; no arguments at all is `{}`. */
export function parseToolArguments(raw: unknown): unknown {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === 'string') {
    if (raw.trim() === '') return {};
    // Arguments are stored and logged downstream: very deep nesting is treated like invalid JSON.
    if (exceedsDepth(raw, MAX_ARGUMENT_DEPTH)) return raw;
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  // An object (some servers) is kept, unless it is nested too deeply (it is stored and logged
  // downstream, and cannot be stringified safely); anything else becomes its JSON text.
  if (typeof raw === 'object' && valueExceedsDepth(raw, MAX_ARGUMENT_DEPTH)) {
    return TOO_DEEP_ARGUMENTS;
  }
  return isRecord(raw) ? raw : JSON.stringify(raw);
}

/** The arguments of a call as the text sent back: a raw string stays as it is. */
export function argumentsText(call: CanonicalToolCall): string {
  if (typeof call.arguments === 'string') return call.arguments;
  return JSON.stringify(call.arguments ?? {});
}
