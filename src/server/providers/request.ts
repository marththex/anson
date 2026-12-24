/**
 * Request shaping (design 9.3): the URL, the headers, the Chat Completions body and the two
 * provider overrides that apply to every format (`extra_body` merged over the built body, then
 * `omit_fields` removed last). Pure functions, except `decryptCredentials`, which opens the
 * encrypted columns at call time. Nothing here logs or copies a prompt into an error.
 */
import { err, ok, type Result } from '../../shared/index.js';
import { decrypt } from '../security/crypto.js';
import { modelError, type ModelError } from './errors.js';
import type {
  BodyOptions,
  CanonicalMessage,
  CanonicalToolCall,
  Credentials,
  ModelRequest,
  ProviderSettings,
} from './types.js';

/** Keys of a Chat Completions message that a passback field must never overwrite. */
const RESERVED_MESSAGE_KEYS: ReadonlySet<string> = new Set([
  'role',
  'content',
  'tool_calls',
  'tool_call_id',
  'name',
  'function_call',
]);

// ---------------------------------------------------------------------------------------------
// URL and headers
// ---------------------------------------------------------------------------------------------

/** `base_url` without trailing slashes plus `path` (the format's default when the row has none). */
export function buildUrl(baseUrl: string, path: string, defaultPath: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  const chosen = path === '' ? defaultPath : path;
  return base + (chosen.startsWith('/') ? chosen : `/${chosen}`);
}

export interface HeaderInput {
  /** `json` for a whole reply, `stream` for a streamed one (design 9.3). */
  accept: 'json' | 'stream';
  authHeader: string;
  /** Empty: the raw key is the whole header value. */
  authScheme: string;
  /** Absent or empty: no auth header is sent (a local server with no key). */
  secret: string | undefined;
  /** Decrypted extra headers; they win over every built-in header, whatever the letter case. */
  extraHeaders: Readonly<Record<string, string>>;
}

/** `Content-Type`, `Accept`, the auth header and then the extra headers (design 9.3). */
export function buildHeaders(input: HeaderInput): Record<string, string> {
  const byLowerName = new Map<string, [string, string]>();
  const put = (name: string, value: string): void => {
    byLowerName.set(name.toLowerCase(), [name, value]);
  };
  put('Content-Type', 'application/json');
  put('Accept', input.accept === 'stream' ? 'text/event-stream' : 'application/json');
  if (input.secret !== undefined && input.secret !== '') {
    put(
      input.authHeader,
      input.authScheme === '' ? input.secret : `${input.authScheme} ${input.secret}`,
    );
  }
  for (const [name, value] of Object.entries(input.extraHeaders)) put(name, value);
  return Object.fromEntries(byLowerName.values());
}

/** The values `ProviderRequest.secrets` must carry: the key and every extra-header value. */
export function credentialSecrets(credentials: Credentials): string[] {
  const values = [credentials.secret, ...Object.values(credentials.extraHeaders)];
  return values.filter((v): v is string => v !== undefined && v !== '');
}

function storedText(value: Uint8Array | string): string {
  return typeof value === 'string' ? value : Buffer.from(value).toString('utf8');
}

const BAD_CREDENTIALS =
  'The provider credentials could not be decrypted. Check that secrets.json is the one that encrypted them, or enter them again.';

/** Opens `secret_enc` and `extra_headers_enc`. The error never says why, or what was inside. */
export function decryptCredentials(
  settings: Pick<ProviderSettings, 'secretEnc' | 'extraHeadersEnc'>,
  key: Uint8Array,
): Result<Credentials, ModelError> {
  let secret: string | undefined;
  if (settings.secretEnc !== null) {
    const opened = decrypt(storedText(settings.secretEnc), key);
    if (!opened.ok) return err(modelError('provider_error', BAD_CREDENTIALS));
    secret = opened.value;
  }
  const extraHeaders: Record<string, string> = {};
  if (settings.extraHeadersEnc !== null) {
    const opened = decrypt(storedText(settings.extraHeadersEnc), key);
    if (!opened.ok) return err(modelError('provider_error', BAD_CREDENTIALS));
    let parsed: unknown;
    try {
      parsed = JSON.parse(opened.value);
    } catch {
      return err(modelError('provider_error', BAD_CREDENTIALS));
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return err(modelError('provider_error', BAD_CREDENTIALS));
    }
    for (const [name, value] of Object.entries(parsed)) {
      if (typeof value !== 'string') return err(modelError('provider_error', BAD_CREDENTIALS));
      extraHeaders[name] = value;
    }
  }
  return ok({ secret, extraHeaders });
}

// ---------------------------------------------------------------------------------------------
// Body: provider overrides (steps 2 and 3 of design 9.3)
// ---------------------------------------------------------------------------------------------

/**
 * `extra_body` is shallow-merged over the built body, then every key of `omit_fields` is deleted
 * (top level only), so an omitted field is gone even when `extra_body` supplied it. Spread copies
 * own properties, so a key such as `__proto__` from stored JSON stays plain data.
 */
export function applyBodyOverrides(
  built: Readonly<Record<string, unknown>>,
  extraBody: Readonly<Record<string, unknown>>,
  omitFields: readonly string[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...built, ...extraBody };
  for (const field of omitFields) {
    delete merged[field];
  }
  return merged;
}

/**
 * Chat Completions takes `max_tokens`, newer servers `max_completion_tokens`. The built limit goes
 * under the newer name when the provider asks for it: `extra_body` sets `max_completion_tokens`
 * (and not `max_tokens`), or `omit_fields` removes `max_tokens` (and not the newer key). So the
 * body never carries both. A value set in `extra_body` still wins, as for every field.
 */
export function tokenLimitFieldFor(
  omitFields: readonly string[],
  extraBody: Readonly<Record<string, unknown>> = {},
): BodyOptions['tokenLimitField'] {
  const viaExtra = 'max_completion_tokens' in extraBody && !('max_tokens' in extraBody);
  const viaOmit =
    omitFields.includes('max_tokens') && !omitFields.includes('max_completion_tokens');
  return viaExtra || viaOmit ? 'max_completion_tokens' : 'max_tokens';
}

// ---------------------------------------------------------------------------------------------
// Body: Chat Completions
// ---------------------------------------------------------------------------------------------

/** Text of the reasoning items an earlier response carried (Chat Completions keeps text only). */
export function reasoningText(items: readonly unknown[] | undefined): string {
  if (items === undefined) return '';
  const parts: string[] = [];
  for (const item of items) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (typeof item === 'object' && item !== null) {
      const record = item as { type?: unknown; text?: unknown };
      if (record.type === 'reasoning_text' && typeof record.text === 'string') {
        parts.push(record.text);
      }
    }
  }
  return parts.filter((p) => p !== '').join('\n');
}

function argumentsText(call: CanonicalToolCall): string {
  if (typeof call.arguments === 'string') return call.arguments;
  return JSON.stringify(call.arguments ?? {});
}

function chatMessage(
  message: CanonicalMessage,
  passbackField: string | null,
): Record<string, unknown> {
  switch (message.role) {
    case 'user':
      return { role: 'user', content: message.content };
    case 'tool':
      return { role: 'tool', tool_call_id: message.callId, content: message.content };
    case 'assistant': {
      const calls = message.toolCalls ?? [];
      const out: Record<string, unknown> = {
        role: 'assistant',
        // OpenAI allows a null content next to tool calls; an empty text without them stays "".
        content: message.text === '' && calls.length > 0 ? null : message.text,
      };
      if (calls.length > 0) {
        out.tool_calls = calls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: argumentsText(call) },
        }));
      }
      if (
        passbackField !== null &&
        passbackField !== '' &&
        !RESERVED_MESSAGE_KEYS.has(passbackField)
      ) {
        const text = reasoningText(message.reasoning);
        if (text !== '') out[passbackField] = text;
      }
      return out;
    }
  }
}

/**
 * Step 1 of design 9.3 for Chat Completions: `model`, `messages` (system first), `tools`,
 * `response_format`, the token limit, `reasoning_effort`, and for a stream `stream` with
 * `stream_options.include_usage`. Never sent: `store`, `user`, `prompt_cache_key`,
 * `previous_response_id` or any conversation id (each call carries its full context, REQ-PROV-05);
 * a provider that wants one of them sets it in `extra_body`.
 */
export function buildChatCompletionsBody(
  request: ModelRequest,
  options: BodyOptions,
): Result<Record<string, unknown>, ModelError> {
  if (request.system.trim() === '') {
    return err(modelError('provider_error', 'The request has no system instructions.'));
  }
  const body: Record<string, unknown> = {
    model: options.model,
    messages: [
      { role: 'system', content: request.system },
      ...request.messages.map((m) => chatMessage(m, options.reasoningPassbackField)),
    ],
  };
  const tools = request.tools ?? [];
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
  }
  if (request.responseSchema !== undefined) {
    body.response_format = {
      type: 'json_schema',
      json_schema: {
        name: request.responseSchema.name,
        schema: request.responseSchema.schema,
        strict: true,
      },
    };
  }
  body[options.tokenLimitField] = request.maxOutputTokens;
  if (options.sendReasoningEffort) body.reasoning_effort = request.reasoningEffort;
  if (options.stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  return ok(body);
}
