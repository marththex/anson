/**
 * Structured output on top of `ModelClient` (design 9.3, REQ-PROV-13, REQ-TOOL-06#1): one call
 * that sends a Zod schema as a strict JSON schema, reads the reply as JSON and validates it with
 * the original Zod schema. Where the schema travels is the client's business: natively
 * (`response_format` / `text.format`) unless the tier is `prompt_only`, and after a 400 that
 * names the schema, in the system prompt (`model-client.ts`); the reply is parsed and validated
 * the same way in both modes. The length retry (`finish: length` with no text) lives in the
 * client too, so it covers every call.
 *
 * Errors: a transport or provider failure comes back unchanged; a reply that is not JSON or does
 * not fit the schema is `provider_bad_output` whose `discardedUsage` holds the usage of that reply
 * and of the attempts before it, and whose `finish` is `length` (with a fixed sentence in the
 * message) when the reply was cut at the output limit. That message names the invalid fields and Zod's
 * issue codes, never the model's text (it can echo the prompt). The retry on the same tier and
 * the move up a tier (REQ-TOOL-06#2, #3) belong to the agent loop, which can feed the message
 * back to the model.
 */
import type { z } from 'zod';
import { err, ok, type Result } from '../../shared/index.js';
import { modelError, type ModelError, type ModelErrorExtra } from './errors.js';
import type { ModelClient } from './model-client.js';
import { assertSchemaName, parseStrictReply, toStrictSchema } from './schema.js';
import type { ModelCallConfig, ModelRequest, ModelResponse } from './types.js';

/** What the caller asks for: a name for the schema (letters, digits, `_`, `-`) and the Zod schema. */
export interface StructuredSpec<S extends z.ZodType> {
  name: string;
  schema: S;
}

export interface StructuredOutput<T> {
  /** The validated value, Zod defaults applied. */
  value: T;
  /** The reply it came from, for usage and the call record. */
  response: ModelResponse;
}

export type StructuredRequest = Omit<ModelRequest, 'responseSchema'>;

/** Most invalid fields named in an error message. */
const MAX_ISSUES_LISTED = 5;
/** A path segment from the model's own keys is cut to this many characters. */
const MAX_SEGMENT = 40;

function segmentText(segment: PropertyKey): string {
  if (typeof segment === 'number') return String(segment);
  const text = String(segment);
  // Object keys of the model's output can be anything; keep the plain ones, mask the rest.
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(text) ? text.slice(0, MAX_SEGMENT) : '?';
}

/** `title (invalid_type), items.0.id (too_small)`: where Zod found a problem, never what it saw. */
function describeIssues(error: z.ZodError): string {
  const issues = error.issues.slice(0, MAX_ISSUES_LISTED).map((issue) => {
    const path = issue.path.map(segmentText).join('.');
    return `${path === '' ? 'the reply' : path} (${issue.code})`;
  });
  const more = error.issues.length - MAX_ISSUES_LISTED;
  return more > 0 ? `${issues.join(', ')} and ${more} more` : issues.join(', ');
}

function badOutput(message: string): ModelError {
  return modelError('provider_bad_output', message);
}

/** The `{...}` span that starts at `start`, or undefined when its braces never balance. */
function balancedObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text.charAt(i);
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return undefined;
}

function tryParse(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
}

/** Most `{` positions tried when the reply has text around its JSON. */
const MAX_OBJECT_STARTS = 8;

/**
 * The JSON value in a model's reply: the whole text, else the content of a fenced code block, else
 * the first balanced `{...}` that parses. A prompt-only model (and some native-mode servers that
 * ignore the schema) wrap the JSON in a sentence or a fence; the Zod check follows either way.
 */
export function extractJson(text: string): { value: unknown } | undefined {
  const trimmed = text.trim();
  if (trimmed === '') return undefined;
  const whole = tryParse(trimmed);
  if (whole !== undefined) return whole;
  const fence = /```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)```/.exec(trimmed);
  if (fence?.[1] !== undefined) {
    const inner = tryParse(fence[1].trim());
    if (inner !== undefined) return inner;
  }
  let from = trimmed.indexOf('{');
  for (let tries = 0; from !== -1 && tries < MAX_OBJECT_STARTS; tries++) {
    const span = balancedObject(trimmed, from);
    if (span !== undefined) {
      const parsed = tryParse(span);
      if (parsed !== undefined) return parsed;
    }
    from = trimmed.indexOf('{', from + 1);
  }
  return undefined;
}

/**
 * Reads a model's text as the output of `schema`: JSON (see `extractJson`), `null` and `""` of
 * optional fields treated as absent, then the Zod schema. Never puts the text in an error.
 */
export function parseStructuredText<S extends z.ZodType>(
  schema: S,
  text: string,
): Result<z.output<S>, ModelError> {
  if (text.trim() === '') return err(badOutput('The model sent an empty reply instead of JSON.'));
  const json = extractJson(text);
  if (json === undefined) return err(badOutput('The model reply is not valid JSON.'));
  const parsed = parseStrictReply(schema, json.value);
  if (!parsed.success) {
    return err(
      badOutput(
        `The model reply does not match the expected structure: ${describeIssues(parsed.error)}.`,
      ),
    );
  }
  return ok(parsed.data);
}

/**
 * Asks the model for output that fits `spec.schema`. Throws, before any request, when `spec.name`
 * is not 1 to 64 letters, digits, `_` or `-` (a bug of the caller, not a model failure), and when
 * the schema cannot be written in strict mode (`toStrictSchema`). `request.system` is extended by the client
 * with the schema when the provider takes it in the prompt only.
 */
export async function completeStructured<S extends z.ZodType>(
  client: Pick<ModelClient, 'complete'>,
  config: ModelCallConfig,
  request: StructuredRequest,
  spec: StructuredSpec<S>,
): Promise<Result<StructuredOutput<z.output<S>>, ModelError>> {
  assertSchemaName(spec.name);
  const result = await client.complete(config, {
    ...request,
    responseSchema: { name: spec.name, schema: toStrictSchema(spec.schema) },
  });
  if (!result.ok) return result;
  const response = result.value;
  const parsed = parseStructuredText(spec.schema, response.text);
  if (parsed.ok) return ok({ value: parsed.value, response });
  // The reply is thrown away, but it was paid for: its usage travels on the error with that of the
  // attempts before it (P3-20 counts `discardedUsage` toward the budgets).
  const cut = response.finish === 'length';
  const extra: ModelErrorExtra = {
    discardedUsage: [...(response.discardedUsage ?? []), response.usage],
  };
  if (cut) extra.finish = 'length';
  return err(
    modelError(
      'provider_bad_output',
      cut
        ? `${parsed.error.message} The reply was cut off at the output limit.`
        : parsed.error.message,
      extra,
    ),
  );
}
