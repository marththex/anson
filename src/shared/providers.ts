/**
 * Model provider and tier settings shared by the server and the web form (design 3.2, 5.2, 9.3;
 * REQ-PROV-01, 04, 10, REQ-SEC-07): defaults, the Ollama preset, the pure validation of a provider
 * URL, path and extra settings, and the Zod bodies of the admin endpoints.
 *
 * Nothing here is secret: the API key and the extra headers travel in `secret` and `extraHeaders`
 * of a request and are encrypted by the server; `extraBody` is stored in plain text, so it is
 * checked for keys that look like credentials. Validation messages are fixed texts that never quote
 * the value they reject.
 */
import { z } from 'zod';
import { err, ok } from './result.js';
import type { Result } from './result.js';

export const PROVIDER_KINDS = ['llm', 'transcription'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

export const API_FORMATS = ['chat_completions', 'responses'] as const;
export type ApiFormatName = (typeof API_FORMATS)[number];

export const STREAM_FORMATS = ['auto', 'sse', 'ndjson', 'off'] as const;
export type StreamFormatName = (typeof STREAM_FORMATS)[number];

export const TIER_NAMES = ['triage', 'writer', 'planner'] as const;
export type TierName = (typeof TIER_NAMES)[number];

export const EFFORT_NAMES = ['none', 'low', 'medium', 'high'] as const;
export type EffortName = (typeof EFFORT_NAMES)[number];

export const JSON_SCHEMA_MODE_NAMES = ['native', 'prompt_only'] as const;
export type JsonSchemaModeName = (typeof JSON_SCHEMA_MODE_NAMES)[number];

/** Defaults applied when a provider is created (design 9.3, REQ-PROV-01). */
export const PROVIDER_DEFAULTS = {
  authHeader: 'Authorization',
  authScheme: 'Bearer',
  timeoutMs: 120_000,
  maxRetries: 2,
  streamFormat: 'auto' as StreamFormatName,
} as const;

/** The path an `llm` provider gets when it names none (`buildUrl` uses the same ones). */
export const DEFAULT_PATHS: Readonly<Record<ApiFormatName, string>> = {
  responses: '/responses',
  chat_completions: '/chat/completions',
};

/** Effort a new tier mapping starts with (design 3.2: triage none, writer low, planner medium). */
export const DEFAULT_TIER_EFFORT: Readonly<Record<TierName, EffortName>> = {
  triage: 'none',
  writer: 'low',
  planner: 'medium',
};

export const DEFAULT_TIER_MAX_OUTPUT_TOKENS: Readonly<Record<TierName, number>> = {
  triage: 1024,
  writer: 4096,
  planner: 4096,
};

export const DEFAULT_CONTEXT_WINDOW = 32_768;

/**
 * Shown next to the "Probe context size" button (P3-11, P3-31; design 9.7): the probe really sends
 * a prompt as long as the setting.
 */
export const PROBE_COST_WARNING =
  'The context probe sends a prompt as long as the whole context_window setting (up to four, if the server cuts the first), so on a paid provider it uses that many input tokens.';

/** Bounds that mirror the CHECK constraints of migration 0005 (the schema is the backstop). */
export const PROVIDER_LIMITS = {
  nameMax: 100,
  baseUrlMax: 2048,
  pathMax: 500,
  secretMax: 4096,
  headerCountMax: 20,
  headerValueMax: 4096,
  omitFieldsMax: 100,
  omitFieldMax: 100,
  extraBodyBytesMax: 65_536,
  passbackFieldMax: 100,
  timeoutMs: { min: 1000, max: 3_600_000 },
  maxRetries: { min: 0, max: 10 },
  modelMax: 200,
  maxOutputTokens: { min: 1, max: 1_000_000 },
  contextWindow: { min: 1024, max: 10_000_000 },
} as const;

// ---------------------------------------------------------------------------------------------
// The Ollama preset: data that fills the form (REQ-PROV-01#2), never applied silently. It is the
// one place a vendor name may appear in `src` outside a comment (the scan test lists it).
// ---------------------------------------------------------------------------------------------

export interface TierMappingInput {
  tier: TierName;
  providerId: string;
  model: string;
  reasoningEffort: EffortName;
  maxOutputTokens: number;
  contextWindow: number;
}

export const OLLAMA_PRESET = {
  label: 'Ollama',
  provider: {
    name: 'Ollama',
    kind: 'llm' as ProviderKind,
    apiFormat: 'chat_completions' as ApiFormatName,
    baseUrl: 'http://localhost:11434/v1',
    path: DEFAULT_PATHS.chat_completions,
  },
  tiers: {
    // A thinking effort costs about 13 s per step on a 14B local model (requirements REQ-PROV-01#2).
    reasoningEffort: 'none' as EffortName,
    contextWindow: 32_768,
    maxOutputTokens: 4096,
  },
} as const;

/**
 * The one-call helper of the preset: all three tiers on one provider and one model, with the
 * preset's effort (`none`) and context window. The result is a valid body for `PUT /api/admin/tiers`.
 */
export function mapAllTiersToModel(
  providerId: string,
  model: string,
  preset: typeof OLLAMA_PRESET.tiers = OLLAMA_PRESET.tiers,
): TierMappingInput[] {
  return TIER_NAMES.map((tier) => ({
    tier,
    providerId,
    model,
    reasoningEffort: preset.reasoningEffort,
    maxOutputTokens: preset.maxOutputTokens,
    contextWindow: preset.contextWindow,
  }));
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

/** A problem found in one field: a fixed sentence that never quotes the rejected value. */
export type FieldMessage = string;

export const MSG = {
  urlSyntax: 'Enter a full URL such as http://localhost:11434/v1.',
  urlScheme: 'The URL must start with http:// or https://.',
  urlHost: 'The URL needs a host name.',
  urlCredentials:
    'Do not put a user name or password in the URL. Use the API key field or the Extra headers field instead; they are stored encrypted.',
  urlQuery: 'The base URL cannot have a query string or a fragment. Put a query in the path.',
  urlLength: 'The URL is too long.',
  urlDots: 'The base URL path cannot contain . or .. segments.',
  pathStart: 'The path must be empty or start with /.',
  pathChars: 'The path cannot contain spaces, control characters or #.',
  pathLength: 'The path is too long.',
  pathCredential:
    'The path has a query parameter that looks like a credential. Use the API key field or the Extra headers field instead; they are stored encrypted. A plain ?api-version= is fine.',
  extraBodyCredential:
    'This extra_body key looks like a credential, and extra_body is not secret. Use the API key field or the Extra headers field instead; they are stored encrypted.',
  extraBodyDepth: 'extra_body is nested too deeply (at most 16 levels).',
  textChars: 'Text cannot contain NUL characters or invalid Unicode.',
  extraBodyShape: 'extra_body must be a JSON object.',
  extraBodySize: 'extra_body is too large.',
  headerName: "A header name can only use letters, digits and the characters !#$%&'*+-.^_`|~.",
  headerReserved: 'This header is set by Anson and cannot be overridden.',
  headerValue: 'A header value must be 1 to 4096 characters (Latin-1 only) without line breaks.',
  headerCount: 'At most 20 extra headers are allowed.',
  secretShape: 'The API key must be 1 to 4096 characters without line breaks.',
  nameShape: 'The name must be 1 to 100 characters without control characters.',
} as const;

/** A lone UTF-16 surrogate: PostgreSQL would store U+FFFD, or refuse the text. */
const LONE_SURROGATE = /\p{Surrogate}/u;

/** True for a control character (NUL included), DEL or a lone surrogate. */
function hasControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return LONE_SURROGATE.test(text);
}

/** Text for a column or a JSON string: no NUL (PostgreSQL refuses it) and no lone surrogate. */
function hasBadChars(text: string): boolean {
  return text.includes('\u0000') || LONE_SURROGATE.test(text);
}

/**
 * The base URL as stored (design 9.3): trimmed, scheme and host in lower case, no trailing slash.
 * It is parsed with `new URL()`, so a user name or password is found wherever it hides (the
 * database check only sees an `@` before the first `/`), and a query or fragment is refused.
 */
export function normalizeBaseUrl(input: string): Result<string, FieldMessage> {
  const raw = input.trim();
  if (raw.length > PROVIDER_LIMITS.baseUrlMax) return err(MSG.urlLength);
  if (raw === '' || /\s/u.test(raw) || hasControl(raw)) return err(MSG.urlSyntax);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return err(MSG.urlSyntax);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return err(MSG.urlScheme);
  // `http:///v1` and `http:\\h` parse to a host taken from the path; refuse them instead of rewriting.
  if (url.hostname === '' || !/^https?:\/\/[^/\\]/iu.test(raw)) return err(MSG.urlHost);
  if (url.username !== '' || url.password !== '') return err(MSG.urlCredentials);
  // `?` and `#` can be empty in the parsed URL (`http://h/v1?`), so look at the text.
  if (raw.includes('?') || raw.includes('#')) return err(MSG.urlQuery);
  const rawPath = raw.replace(/^[^:]+:\/\/[^/]*/u, '');
  if (rawPath.split('/').some((segment) => /^(?:\.|%2e){1,2}$/iu.test(segment))) {
    return err(MSG.urlDots);
  }
  if (pathHasCredentialParam(url.pathname)) return err(MSG.pathCredential);
  const pathname = url.pathname.replace(/\/+$/, '');
  const normalized = `${url.protocol}//${url.host}${pathname}`;
  if (normalized.length < 8 || normalized.length > PROVIDER_LIMITS.baseUrlMax) {
    return err(MSG.urlLength);
  }
  return ok(normalized);
}

/** Words of a name: split at anything that is not a letter or digit, and at camelCase borders. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((w) => w !== '');
}

/** Words that mark a credential wherever they stand in a name (`x-api-key`, `password_hash`). */
const STRONG_WORDS: ReadonlySet<string> = new Set([
  'apikey',
  'secret',
  'password',
  'passwd',
  'pwd',
  'authorization',
  'bearer',
  'credential',
  'credentials',
]);

/** Words that mark a credential only as the last word: `auth_token` yes, `token_limit` no. */
const LAST_WORDS: ReadonlySet<string> = new Set(['key', 'token', 'auth']);

/** Run-together forms found inside a name once `-`, `_` and `.` are removed (`ACCESSTOKEN`). */
const JOINED_PARTS = [
  'apikey',
  'secret',
  'password',
  'passwd',
  'credential',
  'bearer',
  'authorization',
  'authtoken',
];

/** `...token` at the end (`accesstoken`, `bearertoken`; `tokens` and `token_limit` do not end so). */
const JOINED_SUFFIX =
  /(?:token|(?:api|access|secret|private|auth|session|signing|encryption|client|master|license|service)key)$/u;

/**
 * Known non-secret `extra_body` parameters that the rules below would flag (a `*_key` or `*_token`
 * name). Matched exactly on the normalised key (lower case, `-`, `_`, `.` removed), so `stopToken`
 * and `stop_token` are the same entry. Add a name only if it is a documented model parameter.
 */
const NON_SECRET_KEYS: ReadonlySet<string> = new Set(
  [
    // Cache and routing keys (OpenAI `prompt_cache_key`, `safety_identifier` style).
    'prompt_cache_key',
    'cache_key',
    'partition_key',
    'routing_key',
    'idempotency_key',
    'sort_key',
    'shard_key',
    'group_key',
    // Tokenizer special tokens and stop tokens.
    'stop_token',
    'stop_tokens',
    'eos_token',
    'bos_token',
    'pad_token',
    'unk_token',
    'sep_token',
    'cls_token',
    'mask_token',
    'stop_token_ids',
    // Token counts and sampling controls.
    'max_tokens',
    'max_completion_tokens',
    'max_new_tokens',
    'min_tokens',
    'min_new_tokens',
    'num_predict',
    'num_keep',
    'num_ctx',
    'logit_bias',
    'top_k',
    'top_p',
    'keep_alive',
  ].map((name) => name.replace(/[-_.]/gu, '')),
);

/**
 * True for an `extra_body` key that looks like a credential, case-insensitive. A key is checked
 * as words (`api_key`, `Authorization`, `accessToken`, `x-api-key`) and as one run-together word
 * with `-`, `_` and `.` removed (`ACCESSTOKEN`, `secretkey`, `passwordhash`). `max_tokens`,
 * `token_limit`, `budget_tokens`, `top_k`, `keep_alive` and `monkey` stay allowed, and so do the
 * exact names of `NON_SECRET_KEYS` (`prompt_cache_key`, `stop_token`, ...).
 */
export function looksLikeCredentialKey(name: string): boolean {
  if (NON_SECRET_KEYS.has(name.toLowerCase().replace(/[-_.\s]/gu, ''))) return false;
  const words = nameWords(name);
  if (words.some((w) => STRONG_WORDS.has(w))) return true;
  const last = words[words.length - 1];
  if (last !== undefined && LAST_WORDS.has(last)) return true;
  const joined = name.toLowerCase().replace(/[-_.\s]/gu, '');
  return JOINED_PARTS.some((part) => joined.includes(part)) || JOINED_SUFFIX.test(joined);
}

/** Deepest `extra_body` nesting accepted (a stack-safe walk, and nothing real needs more). */
export const EXTRA_BODY_MAX_DEPTH = 16;

export type ExtraBodyProblem = 'credential' | 'depth' | 'chars';

interface ScanItem {
  value: unknown;
  path: string;
  depth: number;
}

/**
 * Walks an `extra_body` value without recursion and reports the first problem: a key that looks
 * like a credential (with its path, `options.token`, `items[0].password`), nesting deeper than
 * `EXTRA_BODY_MAX_DEPTH`, or a NUL or lone surrogate in a key or a string.
 */
export function scanExtraBody(
  root: unknown,
): { problem: ExtraBodyProblem; path: string } | undefined {
  const stack: ScanItem[] = [{ value: root, path: '', depth: 0 }];
  while (stack.length > 0) {
    const item = stack.pop();
    if (item === undefined) break;
    const { value, path, depth } = item;
    if (typeof value === 'string') {
      if (hasBadChars(value)) return { problem: 'chars', path };
      continue;
    }
    if (typeof value !== 'object' || value === null) continue;
    if (depth >= EXTRA_BODY_MAX_DEPTH) return { problem: 'depth', path };
    const children: ScanItem[] = [];
    if (Array.isArray(value)) {
      value.forEach((child: unknown, i) => {
        children.push({ value: child, path: `${path}[${i}]`, depth: depth + 1 });
      });
    } else {
      for (const [key, child] of Object.entries(value)) {
        const here = path === '' ? key : `${path}.${key}`;
        if (hasBadChars(key)) return { problem: 'chars', path: here };
        if (looksLikeCredentialKey(key)) return { problem: 'credential', path: here };
        children.push({ value: child, path: here, depth: depth + 1 });
      }
    }
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child !== undefined) stack.push(child);
    }
  }
  return undefined;
}

/**
 * The path of the first `extra_body` key that looks like a credential, nested objects and arrays
 * included, or undefined.
 */
export function findCredentialKey(value: unknown): string | undefined {
  const found = scanExtraBody(value);
  return found?.problem === 'credential' ? found.path : undefined;
}

/** The database's accident guard for a query parameter of `path` (migration 0005), in JavaScript. */
const CREDENTIAL_PARAM =
  /^(?:.*(?:key|token|secret|passw|pwd|signature|auth|credential).*|sig|code)$/iu;

function decodeName(name: string): string {
  // Servers decode once; a double-encoded name (`%256Bey`) is decoded again so it cannot hide.
  let current = name;
  for (let i = 0; i < 3; i++) {
    const next = new URLSearchParams(`${current}=`).keys().next().value ?? current;
    if (next === current) break;
    current = next;
  }
  return current;
}

/** True when a path's query (split at `&` and at `;`) or a `;name=` matrix parameter looks like a credential. */
function pathHasCredentialParam(path: string): boolean {
  const q = path.indexOf('?');
  const pathPart = q === -1 ? path : path.slice(0, q);
  const query = q === -1 ? '' : path.slice(q + 1);
  const pairs: string[] = [];
  for (const piece of query.split(/[&;]/u)) pairs.push(piece);
  // `/v1;key=abc/chat`: a parameter inside the path itself.
  for (const piece of pathPart.split(';').slice(1)) pairs.push(piece.split('/')[0] ?? '');
  for (const pair of pairs) {
    if (pair === '') continue;
    const eq = pair.indexOf('=');
    const rawName = eq === -1 ? pair : pair.slice(0, eq);
    for (const [decoded] of new URLSearchParams(`${rawName}=`)) {
      if (CREDENTIAL_PARAM.test(decoded) || CREDENTIAL_PARAM.test(decodeName(rawName))) return true;
    }
  }
  return false;
}

/** The path as stored: empty (the format's default) or starting with `/`, without a credential parameter. */
export function checkProviderPath(input: string): Result<string, FieldMessage> {
  const path = input.trim();
  if (path === '') return ok('');
  if (path.length > PROVIDER_LIMITS.pathMax) return err(MSG.pathLength);
  if (!path.startsWith('/')) return err(MSG.pathStart);
  if (/\s/u.test(path) || hasControl(path) || path.includes('#')) return err(MSG.pathChars);
  if (pathHasCredentialParam(path)) return err(MSG.pathCredential);
  return ok(path);
}

const HEADER_TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/u;
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'te',
  'trailer',
  'keep-alive',
  'proxy-connection',
  'content-type',
  'content-encoding',
  'accept-encoding',
  'expect',
]);

/** Extra headers: HTTP token names, values without line breaks, none that the transport owns. */
export function checkExtraHeaders(
  headers: Readonly<Record<string, string>>,
): Result<Record<string, string>, FieldMessage> {
  const entries = Object.entries(headers);
  if (entries.length > PROVIDER_LIMITS.headerCountMax) return err(MSG.headerCount);
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    if (!HEADER_TOKEN.test(name)) return err(MSG.headerName);
    const lower = name.toLowerCase();
    if (RESERVED_HEADERS.has(lower) || seen.has(lower)) return err(MSG.headerReserved);
    seen.add(lower);
    if (
      value.length < 1 ||
      value.length > PROVIDER_LIMITS.headerValueMax ||
      hasControl(value) ||
      /[^\p{ASCII}\u0080-\u00ff]/u.test(value) ||
      value !== value.trim()
    ) {
      return err(MSG.headerValue);
    }
    out[name] = value;
  }
  return ok(out);
}

// ---------------------------------------------------------------------------------------------
// Request bodies
// ---------------------------------------------------------------------------------------------

type Ctx = z.core.$RefinementCtx;

function viaResult<T>(result: Result<T, FieldMessage>, ctx: Ctx): T {
  if (result.ok) return result.value;
  ctx.addIssue({ code: 'custom', message: result.error });
  return z.NEVER;
}

const nameField = z
  .string()
  .trim()
  .superRefine((v, ctx) => {
    if (v.length < 1 || v.length > PROVIDER_LIMITS.nameMax || hasControl(v)) {
      ctx.addIssue({ code: 'custom', message: MSG.nameShape });
    }
  });

const baseUrlField = z.string().transform((v, ctx) => viaResult(normalizeBaseUrl(v), ctx));

const pathField = z.string().transform((v, ctx) => viaResult(checkProviderPath(v), ctx));

const authHeaderField = z
  .string()
  .trim()
  .regex(HEADER_TOKEN, { message: MSG.headerName })
  .refine((v) => !RESERVED_HEADERS.has(v.toLowerCase()), { message: MSG.headerReserved });

const authSchemeField = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{0,50}$/u, { message: 'Invalid value.' });

const secretField = z.string().transform((v, ctx) => {
  const trimmed = v.trim();
  if (trimmed.length < 1 || trimmed.length > PROVIDER_LIMITS.secretMax || hasControl(trimmed)) {
    ctx.addIssue({ code: 'custom', message: MSG.secretShape });
    return z.NEVER;
  }
  return trimmed;
});

const headersField = z
  .record(z.string(), z.string())
  .transform((v, ctx) => viaResult(checkExtraHeaders(v), ctx));

const extraBodyField = z.record(z.string(), z.unknown()).superRefine((v, ctx) => {
  // The message names no key (a pasted secret can sit in a key), so the issue has no deeper path.
  const found = scanExtraBody(v);
  if (found !== undefined) {
    const message = {
      credential: MSG.extraBodyCredential,
      depth: MSG.extraBodyDepth,
      chars: MSG.textChars,
    }[found.problem];
    ctx.addIssue({ code: 'custom', message });
    return;
  }
  if (new TextEncoder().encode(JSON.stringify(v)).length > PROVIDER_LIMITS.extraBodyBytesMax) {
    ctx.addIssue({ code: 'custom', message: MSG.extraBodySize });
  }
});

const noBadChars = (v: string): boolean => !hasBadChars(v);
const textOptions = { message: MSG.textChars } as const;

const omitFieldsField = z
  .array(z.string().trim().min(1).max(PROVIDER_LIMITS.omitFieldMax).refine(noBadChars, textOptions))
  .max(PROVIDER_LIMITS.omitFieldsMax);

const timeoutField = z.int().min(PROVIDER_LIMITS.timeoutMs.min).max(PROVIDER_LIMITS.timeoutMs.max);
const retriesField = z
  .int()
  .min(PROVIDER_LIMITS.maxRetries.min)
  .max(PROVIDER_LIMITS.maxRetries.max);
const passbackField = z
  .string()
  .trim()
  .max(PROVIDER_LIMITS.passbackFieldMax)
  .refine(noBadChars, textOptions)
  .nullable()
  .transform((v) => (v === '' ? null : v));

/** The body of `POST /api/admin/providers`. Unknown keys are refused. */
export const providerCreateSchema = z.strictObject({
  name: nameField,
  kind: z.enum(PROVIDER_KINDS).default('llm'),
  apiFormat: z.enum(API_FORMATS),
  baseUrl: baseUrlField,
  path: pathField.optional(),
  authHeader: authHeaderField.optional(),
  authScheme: authSchemeField.optional(),
  secret: secretField.optional(),
  extraHeaders: headersField.optional(),
  extraBody: extraBodyField.optional(),
  omitFields: omitFieldsField.optional(),
  streamFormat: z.enum(STREAM_FORMATS).optional(),
  timeoutMs: timeoutField.optional(),
  maxRetries: retriesField.optional(),
  reasoningPassbackField: passbackField.optional(),
});
export type ProviderCreateInput = z.output<typeof providerCreateSchema>;

/**
 * The body of `PATCH /api/admin/providers/:id`. `secret` and `extraHeaders` are write-only: a
 * value replaces the stored one, `null` clears it, and leaving the key out keeps it. `archived`
 * archives (true) or restores (false): a provider is never deleted.
 */
export const providerPatchSchema = z
  .strictObject({
    name: nameField.optional(),
    kind: z.enum(PROVIDER_KINDS).optional(),
    apiFormat: z.enum(API_FORMATS).optional(),
    baseUrl: baseUrlField.optional(),
    path: pathField.optional(),
    authHeader: authHeaderField.optional(),
    authScheme: authSchemeField.optional(),
    secret: secretField.nullable().optional(),
    extraHeaders: headersField.nullable().optional(),
    extraBody: extraBodyField.optional(),
    omitFields: omitFieldsField.optional(),
    streamFormat: z.enum(STREAM_FORMATS).optional(),
    timeoutMs: timeoutField.optional(),
    maxRetries: retriesField.optional(),
    reasoningPassbackField: passbackField.optional(),
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: 'No change.' });
export type ProviderPatchInput = z.output<typeof providerPatchSchema>;

const modelField = z
  .string()
  .trim()
  .min(1)
  .max(PROVIDER_LIMITS.modelMax)
  .refine(noBadChars, textOptions);
const contextWindowField = z
  .int()
  .min(PROVIDER_LIMITS.contextWindow.min)
  .max(PROVIDER_LIMITS.contextWindow.max);
const outputTokensField = z
  .int()
  .min(PROVIDER_LIMITS.maxOutputTokens.min)
  .max(PROVIDER_LIMITS.maxOutputTokens.max);

const tierEntrySchema = z.strictObject({
  tier: z.enum(TIER_NAMES),
  providerId: z.uuid(),
  model: modelField,
  reasoningEffort: z.enum(EFFORT_NAMES).optional(),
  maxOutputTokens: outputTokensField.optional(),
  contextWindow: contextWindowField.optional(),
  /** Admin override: `true` or `null` re-enables the effort field after a 4xx turned it off. */
  reasoningEffortSupported: z.boolean().nullable().optional(),
  /** Admin override of what was learned about the response schema (`null`: learn again). */
  jsonSchemaMode: z.enum(JSON_SCHEMA_MODE_NAMES).nullable().optional(),
});
export type TierEntryInput = z.output<typeof tierEntrySchema>;

/** The body of `PUT /api/admin/tiers`: all three tiers, once each, written in one transaction. */
export const tiersPutSchema = z.strictObject({
  tiers: z
    .array(tierEntrySchema)
    .length(TIER_NAMES.length)
    .superRefine((tiers, ctx) => {
      const seen = new Set<string>();
      tiers.forEach((t, i) => {
        if (seen.has(t.tier)) {
          ctx.addIssue({ code: 'custom', path: [i, 'tier'], message: 'Each tier appears once.' });
        }
        seen.add(t.tier);
      });
    }),
});
export type TiersPutInput = z.output<typeof tiersPutSchema>;

/** The body of `POST /api/admin/providers/:id/test`: which model to try, and its limits. */
export const providerTestSchema = z.strictObject({
  model: modelField,
  reasoningEffort: z.enum(EFFORT_NAMES).optional(),
  maxOutputTokens: outputTokensField.optional(),
  /** Size the context probe starts from (`?probe=1`). */
  contextWindow: contextWindowField.optional(),
  routing: z.boolean().optional(),
});
export type ProviderTestInput = z.output<typeof providerTestSchema>;

/** The optional body of `POST /api/admin/tiers/test`. */
export const tiersTestSchema = z.strictObject({
  routing: z.boolean().optional(),
});
export type TiersTestInput = z.output<typeof tiersTestSchema>;
