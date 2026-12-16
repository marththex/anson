import { REDACTED_HEADERS } from './redaction-paths.js';

/** Replacement text (design 9.6). pino's own censor in `logging.ts` is `[Redacted]`. */
export const REDACTED = '[redacted]';

/**
 * Header names whose values are masked: the ones pino redacts (`REDACTED_HEADERS`) plus
 * `Api-Key`, which design 9.6 lists but the pino paths do not.
 */
export const MASKED_HEADER_NAMES: readonly string[] = [...REDACTED_HEADERS, 'api-key'];

/** Object keys compared without case, `-` and `_`: `apiKey`, `api_key` and `Api-Key` are one. */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[-_]/g, '');
}

/** Keys whose values are always masked: `*.secret`, `*.password`, `*.token` and close kin. */
const MASKED_KEYS = new Set([
  ...MASKED_HEADER_NAMES.map(normalizeKey),
  'secret',
  'password',
  'passwd',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'encryptionkey',
  'appdbpassword',
  'dbpassword',
]);

/** Shorter values would mangle ordinary text, so they are not registered. */
const MIN_SECRET_LENGTH = 4;

const registry = new Map<string, number>();

/**
 * Registers a secret value so `redact` removes it from any text. Returns a function that
 * unregisters it. Registering the same value twice needs two unregister calls.
 */
export function registerSecret(value: string | undefined | null): () => void {
  if (typeof value !== 'string' || value.length < MIN_SECRET_LENGTH) return () => undefined;
  registry.set(value, (registry.get(value) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const count = (registry.get(value) ?? 1) - 1;
    if (count <= 0) registry.delete(value);
    else registry.set(value, count);
  };
}

/** Removes every registered secret. For tests and shutdown. */
export function clearRegisteredSecrets(): void {
  registry.clear();
}

const NAMES = [...MASKED_HEADER_NAMES]
  .sort((a, b) => b.length - a.length)
  .map((n) => n.replace(/-/g, '\\-'))
  .join('|');

// The regexes only find a header name and its separator (bounded, linear). The value is then
// read by a hand-written scanner, so no pattern can backtrack over a long run of quotes or
// backslashes, and scanning resumes after each value instead of rescanning it.

// Header name (optionally quoted or escaped-quoted, up to three backslashes), `:` or `=`.
const NAME_SEPARATOR = String.raw`(?<![A-Za-z0-9_])(\\{0,3}["']?)(${NAMES})\1([ \t]*[:=][ \t]*)`;

// Header pairs flattened in one array, as in Node's `rawHeaders`: ["Authorization", "value", ...].
const NAME_PAIR = String.raw`(?<![A-Za-z0-9_])(["'])(${NAMES})\1(\s*,\s*)(?=["'])`;

/** Longest input `redact` examines; the rest is dropped, since it could hold unscanned secrets. */
export const MAX_REDACT_LENGTH = 1_048_576;
const TRUNCATED = '[truncated]';

/** Closers known to be absent from the rest of the text, so a failed scan is never repeated. */
type Absent = Set<string>;

const BACKSLASH = String.fromCharCode(92);

function lineEnd(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) return i;
  }
  return text.length;
}

/** End index after the closing `quote` of a string opening at `start`, or -1. */
function quotedEnd(text: string, start: number, quote: string): number {
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === BACKSLASH) i++;
    else if (c === quote) return i + 1;
  }
  return -1;
}

/** End index after the `]` of an array opening at `start` (strings inside may hold `]`), or -1. */
function arrayEnd(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === ']') return i + 1;
    if (c === '"' || c === "'") {
      const end = quotedEnd(text, i, c);
      if (end < 0) return -1;
      i = end - 1;
    }
  }
  return -1;
}

/** End of the value that starts at `start`. Unterminated values run to the end of the line. */
function valueEnd(text: string, start: number, absent: Absent): number {
  const first = text[start];
  let closer: string | undefined;
  let end = -1;
  if (first === '[' || first === '"' || first === "'") {
    closer = first;
    if (!absent.has(closer))
      end = first === '[' ? arrayEnd(text, start) : quotedEnd(text, start, first);
  } else if (first === BACKSLASH) {
    let j = start;
    while (text[j] === BACKSLASH && j - start < 4) j++;
    const quote = text[j];
    if (j - start <= 3 && (quote === '"' || quote === "'")) {
      closer = text.slice(start, j + 1);
      if (!absent.has(closer)) {
        const found = text.indexOf(closer, j + 1);
        end = found < 0 ? -1 : found + closer.length;
      }
    }
  }
  if (end >= 0) return end;
  if (closer !== undefined) absent.add(closer);
  return lineEnd(text, start);
}

function maskValue(value: string): string {
  if (value.startsWith('[')) return `[${REDACTED}]`;
  const quote = /^(\\{0,3}["'])/.exec(value)?.[1];
  return quote === undefined ? REDACTED : `${quote}${REDACTED}${quote}`;
}

function maskWith(text: string, pattern: string): string {
  const re = new RegExp(pattern, 'gi');
  const absent: Absent = new Set();
  let out = '';
  let last = 0;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const start = m.index + m[0].length;
    const end = valueEnd(text, start, absent);
    out += text.slice(last, start) + maskValue(text.slice(start, end));
    last = end;
    re.lastIndex = Math.max(end, start);
  }
  return last === 0 && out === '' ? text : out + text.slice(last);
}

function maskHeaderValues(text: string): string {
  return maskWith(maskWith(text, NAME_SEPARATOR), NAME_PAIR);
}

/**
 * Masks auth header values and removes every registered secret. Safe to call on any error
 * message or log text; it never throws.
 */
export function redact(text: string): string {
  const bounded =
    text.length > MAX_REDACT_LENGTH ? text.slice(0, MAX_REDACT_LENGTH) + TRUNCATED : text;
  let result = maskHeaderValues(bounded);
  const secrets = [...registry.keys()].sort((a, b) => b.length - a.length);
  for (const secret of secrets) result = result.split(secret).join(REDACTED);
  return result;
}

/** Name and message of any thrown value with `redact` applied. */
export function redactError(error: unknown): string {
  if (error instanceof Error) return redact(`${error.name}: ${error.message}`);
  return redact(typeof error === 'string' ? error : 'Unknown error');
}

const MAX_DEPTH = 8;

function isMaskedHeaderName(value: unknown): boolean {
  return typeof value === 'string' && MASKED_HEADER_NAMES.includes(value.toLowerCase());
}

function redactNode(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (typeof value === 'string') return redact(value);
  if (typeof value !== 'object' || value === null) return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return '[binary]';
  if (value instanceof Date) return value.toISOString();
  if (ancestors.has(value)) return '[circular]';
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (value instanceof Error) return redact(`${value.name}: ${value.message}`);
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      // A flat [name, value, name, value] list (rawHeaders): the value after a masked name.
      return value.map((item: unknown, i) =>
        i > 0 && isMaskedHeaderName(value[i - 1])
          ? REDACTED
          : redactNode(item, depth + 1, ancestors),
      );
    }
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = MASKED_KEYS.has(normalizeKey(key))
        ? REDACTED
        : redactNode(inner, depth + 1, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Copy of `value` that is safe to log or serialize: header, secret, password, token and API key
 * keys are masked at any depth, header name/value pair arrays are masked, binary data is
 * dropped, and every string passes through `redact`.
 */
export function redactDeep(value: unknown): unknown {
  return redactNode(value, 0, new Set());
}

/** Copy of a header map with the masked header values replaced. Names match case-insensitively. */
export function redactHeaders(headers: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = isMaskedHeaderName(name) ? REDACTED : value;
  }
  return out;
}
