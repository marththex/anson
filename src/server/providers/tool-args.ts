/**
 * Tool-call arguments, shared by both request formats: reading what a model sent (parsed JSON, or
 * the raw text when it is not JSON) and writing a call back as the JSON text the formats expect.
 */
import type { CanonicalToolCall } from './types.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `"{...}"` parses; text that is not JSON stays as the raw string; no arguments at all is `{}`. */
export function parseToolArguments(raw: unknown): unknown {
  if (raw === null || raw === undefined) return {};
  if (typeof raw === 'string') {
    if (raw.trim() === '') return {};
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  // An object (some servers) is kept; anything else (a number, an array) becomes its JSON text.
  return isRecord(raw) ? raw : JSON.stringify(raw);
}

/** The arguments of a call as the text sent back: a raw string stays as it is. */
export function argumentsText(call: CanonicalToolCall): string {
  if (typeof call.arguments === 'string') return call.arguments;
  return JSON.stringify(call.arguments ?? {});
}
