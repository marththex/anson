/**
 * Strict JSON schemas for structured output (design 9.3, REQ-PROV-13).
 *
 * `toStrictSchema(zodSchema)` turns a Zod schema into the JSON Schema subset that strict providers
 * accept: every property listed in `required`, optional and defaulted properties nullable,
 * `additionalProperties: false` on every object, and only the keywords such providers take.
 * `normalizeStrictReply` is its other half: a model that was told to send every property answers
 * `null` (or, as Ollama does, `""`) for an absent one, and that is turned back into "absent" so
 * the original Zod schema validates the reply and applies its defaults. Zod stays the judge; the
 * strict schema only steers the model.
 *
 * Pure functions. Building a schema throws for a Zod schema that cannot be written in strict mode
 * (a record, a tuple, a union at the root): that is a bug in the schema's author, found by any
 * test that builds it, not a failure of a model call.
 */
import { z } from 'zod';
import type { JsonSchema } from './types.js';

/** `format` values strict providers accept (OpenAI and the llama.cpp grammar converter agree on these). */
const ALLOWED_FORMATS: ReadonlySet<string> = new Set(['date-time', 'date', 'time', 'uuid']);

/** Longest `$ref` chain and deepest value `normalizeStrictReply` follows. */
const MAX_DEPTH = 64;

const PRIMITIVE_TYPES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------------------------
// Zod to strict JSON Schema
// ---------------------------------------------------------------------------------------------

interface Converted {
  /** What the model is sent. */
  strict: JsonSchema;
  /** `z.toJSONSchema` as it came out (input side, with `required`): `normalizeStrictReply` walks it. */
  source: JsonSchema;
}

const converted = new WeakMap<z.ZodType, Converted>();

function convert(schema: z.ZodType): Converted {
  const cached = converted.get(schema);
  if (cached !== undefined) return cached;
  // `io: 'input'`: a property with a default is optional for what the model sends.
  const source = z.toJSONSchema(schema, { io: 'input' }) as JsonSchema;
  const strict = strictRoot(source);
  const entry = { strict, source };
  converted.set(schema, entry);
  return entry;
}

/**
 * The strict JSON Schema of a Zod schema (design 9.3). It is built once per schema and shared, so
 * treat it as read-only.
 *
 * Strict schemas are static: they are written in code and never carry board-derived or user text
 * (no `z.enum(columnNames)`, no `.describe(itemTitle)`), because in `prompt_only` mode the whole
 * schema is copied into the system prompt.
 */
export function toStrictSchema(schema: z.ZodType): JsonSchema {
  return convert(schema).strict;
}

function strictRoot(source: JsonSchema): JsonSchema {
  const root = strictNode(source, '$');
  if (root.type !== 'object') {
    throw new Error('toStrictSchema: the root of a structured-output schema must be an object');
  }
  // Definitions (a recursive or shared schema) are converted like any other node.
  if (isRecord(source.$defs)) {
    const defs: Record<string, unknown> = {};
    for (const [name, def] of Object.entries(source.$defs)) {
      defs[name] = strictNode(def, `$defs.${name}`);
    }
    root.$defs = defs;
  }
  return root;
}

function fail(path: string, what: string): never {
  throw new Error(`toStrictSchema: ${what} cannot be written as a strict schema (at ${path})`);
}

/** True when `null` is already a valid value of the (strict) node. */
function acceptsNull(node: JsonSchema): boolean {
  const type = node.type;
  if (type === 'null') return true;
  if (Array.isArray(type) && type.includes('null')) return true;
  if (Array.isArray(node.enum) && node.enum.includes(null)) return true;
  if (node.const === null) return true;
  return Array.isArray(node.anyOf) && node.anyOf.some((b) => isRecord(b) && acceptsNull(b));
}

/** The node with `null` added as a valid value (optional and defaulted properties). */
function nullable(node: JsonSchema): JsonSchema {
  if (acceptsNull(node)) return node;
  const type = node.type;
  const types: unknown[] | undefined =
    typeof type === 'string' ? [type] : Array.isArray(type) ? (type as unknown[]) : undefined;
  const onlyPrimitive =
    types !== undefined &&
    node.const === undefined &&
    types.every((t) => typeof t === 'string' && PRIMITIVE_TYPES.has(t));
  if (types !== undefined && onlyPrimitive) {
    const out: JsonSchema = { ...node, type: [...types, 'null'] };
    // A strict provider checks `enum` as well as `type`, so `null` has to be listed there too.
    if (Array.isArray(node.enum)) out.enum = [...(node.enum as unknown[]), null];
    return out;
  }
  if (Array.isArray(node.anyOf)) {
    return { ...node, anyOf: [...(node.anyOf as unknown[]), { type: 'null' }] };
  }
  // An object, an array, a `$ref` or a constant: wrap it, and keep the description on the outside.
  const { description, ...inner } = node;
  const wrapper: JsonSchema = { anyOf: [inner, { type: 'null' }] };
  if (description !== undefined) wrapper.description = description;
  return wrapper;
}

/** One schema node, converted. `path` is for the error message only. */
function strictNode(node: unknown, path: string): JsonSchema {
  if (!isRecord(node)) return fail(path, 'a boolean or non-object schema');
  if (node.allOf !== undefined) return fail(path, 'an intersection (allOf)');
  if (node.not !== undefined || node.if !== undefined) return fail(path, 'a conditional schema');
  const out: JsonSchema = {};
  if (typeof node.description === 'string') out.description = node.description;

  if (typeof node.$ref === 'string') {
    out.$ref = node.$ref;
    return out;
  }

  const branches = node.anyOf ?? node.oneOf;
  if (Array.isArray(branches)) {
    out.anyOf = branches.map((b, i) => strictNode(b, `${path}.anyOf[${i}]`));
    return out;
  }

  const type = node.type;
  if (Array.isArray(node.prefixItems)) return fail(path, 'a tuple');
  if (type === 'object' || node.properties !== undefined) {
    if (isRecord(node.additionalProperties) && Object.keys(node.additionalProperties).length > 0) {
      return fail(path, 'a record with free keys');
    }
    if (node.propertyNames !== undefined || node.patternProperties !== undefined) {
      return fail(path, 'a record with free keys');
    }
    const properties = isRecord(node.properties) ? node.properties : {};
    const required = new Set(
      Array.isArray(node.required) ? node.required.filter((k) => typeof k === 'string') : [],
    );
    const strictProperties: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(properties)) {
      const strictChild = strictNode(child, `${path}.${key}`);
      strictProperties[key] = required.has(key) ? strictChild : nullable(strictChild);
    }
    out.type = 'object';
    out.properties = strictProperties;
    out.required = Object.keys(strictProperties);
    out.additionalProperties = false;
    return out;
  }
  if (type === 'array') {
    out.type = 'array';
    out.items = node.items === undefined ? {} : strictNode(node.items, `${path}[]`);
    return out;
  }
  if (type !== undefined) out.type = type;
  if (node.enum !== undefined) out.enum = node.enum;
  if (node.const !== undefined) out.const = node.const;
  if (type === undefined && node.enum === undefined && node.const === undefined) {
    // z.unknown() and z.any() give `{}`; strict providers refuse a node with no type, and the
    // refusal would read as "this provider has no schema mode".
    return fail(path, 'an untyped value (z.unknown or z.any)');
  }
  if (typeof node.format === 'string' && ALLOWED_FORMATS.has(node.format)) {
    out.format = node.format;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Reply side
// ---------------------------------------------------------------------------------------------

/** Own data property, so a model-chosen key such as `__proto__` can never change the prototype. */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function resolveRef(node: JsonSchema, root: JsonSchema): JsonSchema | undefined {
  let current: JsonSchema | undefined = node;
  for (let hops = 0; current !== undefined && hops < MAX_DEPTH; hops++) {
    const ref: unknown = current.$ref;
    if (typeof ref !== 'string') return current;
    if (ref === '#') {
      current = root;
      continue;
    }
    const match = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref);
    const defs = isRecord(root.$defs)
      ? root.$defs
      : isRecord(root.definitions)
        ? root.definitions
        : {};
    const name = match?.[1];
    const target = name === undefined || !Object.hasOwn(defs, name) ? undefined : defs[name];
    current = isRecord(target) ? target : undefined;
  }
  return undefined;
}

function nodeAcceptsNull(node: unknown, root: JsonSchema): boolean {
  if (!isRecord(node)) return false;
  const resolved = resolveRef(node, root);
  if (resolved === undefined) return false;
  if (acceptsNull(resolved)) return true;
  const branches = resolved.anyOf ?? resolved.oneOf;
  return Array.isArray(branches) && branches.some((b) => nodeAcceptsNull(b, root));
}

/** The branch of a union a value is meant for, or undefined when none stands out. */
function pickBranch(value: unknown, branches: unknown[], root: JsonSchema): JsonSchema | undefined {
  const candidates = branches
    .filter(isRecord)
    .map((b) => resolveRef(b, root))
    .filter((b): b is JsonSchema => b !== undefined);
  if (Array.isArray(value)) {
    return candidates.find((b) => b.type === 'array' || b.items !== undefined);
  }
  if (!isRecord(value)) return undefined;
  const objects = candidates.filter((b) => isRecord(b.properties));
  const matching = objects.filter((b) => {
    const props = b.properties as Record<string, unknown>;
    return Object.entries(props).every(([key, child]) => {
      const resolved = isRecord(child) ? resolveRef(child, root) : undefined;
      if (resolved === undefined) return true;
      const fixed =
        resolved.const !== undefined
          ? [resolved.const]
          : Array.isArray(resolved.enum) && resolved.enum.length === 1
            ? resolved.enum
            : undefined;
      return fixed === undefined || !Object.hasOwn(value, key) || fixed.includes(value[key]);
    });
  });
  const pool = matching.length > 0 ? matching : objects;
  // Among several, prefer the branch that knows every key the model sent.
  return (
    pool.find((b) =>
      Object.keys(value).every((k) => Object.hasOwn(b.properties as Record<string, unknown>, k)),
    ) ?? pool[0]
  );
}

function normalizeValue(value: unknown, node: unknown, root: JsonSchema, depth: number): unknown {
  if (depth > MAX_DEPTH || !isRecord(node)) return value;
  const resolved = resolveRef(node, root);
  if (resolved === undefined) return value;
  const branches = resolved.anyOf ?? resolved.oneOf;
  if (Array.isArray(branches)) {
    const branch = pickBranch(value, branches, root);
    return branch === undefined ? value : normalizeValue(value, branch, root, depth + 1);
  }
  if (Array.isArray(value)) {
    return resolved.items === undefined
      ? value
      : value.map((entry) => normalizeValue(entry, resolved.items, root, depth + 1));
  }
  if (isRecord(value) && isRecord(resolved.properties)) {
    const properties = resolved.properties;
    const required = new Set(Array.isArray(resolved.required) ? resolved.required : []);
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const child = Object.hasOwn(properties, key) ? properties[key] : undefined;
      if (child === undefined) {
        setOwn(out, key, entry);
        continue;
      }
      const absent =
        !required.has(key) && (entry === '' || (entry === null && !nodeAcceptsNull(child, root)));
      if (!absent) setOwn(out, key, normalizeValue(entry, child, root, depth + 1));
    }
    return out;
  }
  return value;
}

/**
 * A model's parsed reply with the "absent" markers of strict mode turned back into absent
 * properties: for a property the Zod schema marks optional or defaulted (anywhere inside the
 * reply, in nested objects, arrays and the branch of a union that fits), `null` and `""` are
 * removed, so a default applies. `null` stays where the schema itself allows it. Required
 * properties and values the schema does not know are left alone for Zod to judge.
 */
export function normalizeStrictReply(schema: z.ZodType, value: unknown): unknown {
  const { source } = convert(schema);
  return normalizeValue(value, source, source, 0);
}

/** `normalizeStrictReply`, then the original Zod schema: the one way a strict-schema reply is read. */
export function parseStrictReply<S extends z.ZodType>(
  schema: S,
  value: unknown,
): z.ZodSafeParseResult<z.output<S>> {
  return schema.safeParse(normalizeStrictReply(schema, value));
}

// ---------------------------------------------------------------------------------------------
// Prompt-only mode
// ---------------------------------------------------------------------------------------------

/**
 * Wording that names the structured-output field in a 4xx (lower case, matched in the provider's
 * own error fields only). Phrases that name the request field, the feature or a server's own
 * schema error: a bare "schema" or "json schema" also appears in errors about tool parameters
 * ("Invalid schema for function ..."), which prompt-only mode would not fix, and a bare "strict"
 * in unrelated words. `'strict'` is the quoted parameter name. The last group is llama.cpp
 * ("JSON schema conversion failed", "Unrecognized schema") and vLLM with xgrammar.
 */
export const SCHEMA_MENTIONS: readonly string[] = [
  'response_format',
  'json_schema',
  'structured output',
  'structured_output',
  `'strict'`,
  '"strict"',
  'strict mode',
  'json schema in format',
  'json schema conversion',
  'unrecognized schema',
  'xgrammar',
  'guided_json',
  'guided decoding',
];

/**
 * Wording that says the provider does not know or take the field itself: the tier is recorded as
 * `prompt_only`. (Checked first: "Unknown parameter: 'response_format.json_schema.schema...'" has
 * a schema keyword in it too.)
 */
export const SCHEMA_PARAMETER_CUES: readonly string[] = [
  'extra_forbidden',
  'extra inputs',
  'unknown parameter',
  'unknown_parameter',
  'unsupported_parameter',
  'unsupported parameter',
  'unrecognized request argument',
  'unrecognized parameter',
  'unexpected keyword',
  'not supported with this model',
];

/**
 * Wording that says this schema was refused (its name, its depth, a keyword in it), not that the
 * provider has no schema mode: the call is retried in prompt mode, but the tier is not recorded and
 * nothing is remembered, so the next call tries native again. Anything else that names the field
 * counts as the provider not taking it.
 */
export const SCHEMA_CONTENT_CUES: readonly string[] = [
  'invalid schema',
  'invalid json schema',
  'schema conversion',
  'unrecognized schema',
  'contains features',
  'invalid_json_schema',
  'json_schema.name',
  'schema name',
  'additionalproperties',
  'in context=',
];

const SCHEMA_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Throws for a name providers refuse (letters, digits, `_`, `-`, 1 to 64): a bug of the caller. */
export function assertSchemaName(name: string): void {
  if (!SCHEMA_NAME.test(name)) {
    throw new Error('A response schema name must be 1 to 64 letters, digits, "_" or "-"');
  }
}

/**
 * The fixed instruction block that goes after the system prompt when the provider does not take a
 * native schema (`json_schema_mode = prompt_only`, design 9.3).
 */
export function schemaPromptBlock(name: string, schema: JsonSchema): string {
  assertSchemaName(name);
  return [
    'OUTPUT FORMAT',
    `Reply with one JSON object named "${name}" and nothing else: no Markdown, no code fence, and no text before or after it.`,
    'It must follow this JSON Schema exactly. Include every property listed in "required"; where a property does not apply, give null.',
    JSON.stringify(schema),
  ].join('\n');
}
