import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  API_FORMATS,
  DEFAULT_PATHS,
  OLLAMA_PRESET,
  PROVIDER_DEFAULTS,
  PROVIDER_LIMITS,
  STREAM_FORMATS,
} from '../../../shared/providers.js';
import type { ApiFormatName, StreamFormatName } from '../../../shared/providers.js';
import type { CommandError } from '../../../shared/index.js';
import { api, useLatest } from '../../api/client.js';
import { useAnnouncer } from '../../components/Announcer.js';
import {
  ErrorSummary,
  fieldId,
  retryMessage,
  useFormProblems,
} from '../../components/FormParts.js';
import type { FieldProblem } from '../../components/FormParts.js';
import type { ProviderRowView } from './modelTypes.js';

export const EXTRA_BODY_HELP =
  'Extra body fields are merged into every request. They are not secret: they are stored as plain text, and a key that looks like a credential is refused (put keys in API key or Extra headers). Known non-secret names such as prompt_cache_key and stop_token are allowed.';

const FORMAT_LABELS: Readonly<Record<ApiFormatName, string>> = {
  responses: 'Responses',
  chat_completions: 'Chat Completions',
};
const STREAM_LABELS: Readonly<Record<StreamFormatName, string>> = {
  auto: 'Detect automatically',
  sse: 'Server-sent events',
  ndjson: 'Newline-delimited JSON',
  off: 'Off (no streaming)',
};

/** The fields of the create and patch bodies, which are also the names of form fields. */
const FIELD_NAMES = [
  'name',
  'apiFormat',
  'baseUrl',
  'path',
  'authHeader',
  'authScheme',
  'secret',
  'extraHeaders',
  'extraBody',
  'omitFields',
  'streamFormat',
  'timeoutMs',
  'maxRetries',
  'reasoningPassbackField',
] as const;
type FieldName = (typeof FIELD_NAMES)[number];

const isFieldName = (value: string): value is FieldName =>
  (FIELD_NAMES as readonly string[]).includes(value);

interface Values {
  name: string;
  apiFormat: ApiFormatName;
  baseUrl: string;
  path: string;
  authHeader: string;
  authScheme: string;
  extraBody: string;
  omitFields: string;
  streamFormat: StreamFormatName;
  timeoutSeconds: string;
  maxRetries: string;
  passbackField: string;
}

function initialValues(provider: ProviderRowView | undefined): Values {
  return {
    name: provider?.name ?? '',
    apiFormat: provider?.apiFormat ?? 'chat_completions',
    baseUrl: provider?.baseUrl ?? '',
    path: provider?.path ?? '',
    authHeader: provider?.authHeader ?? PROVIDER_DEFAULTS.authHeader,
    authScheme: provider?.authScheme ?? PROVIDER_DEFAULTS.authScheme,
    extraBody:
      provider && Object.keys(provider.extraBody).length > 0
        ? JSON.stringify(provider.extraBody, null, 2)
        : '',
    omitFields: provider?.omitFields.join(', ') ?? '',
    streamFormat: provider?.streamFormat ?? PROVIDER_DEFAULTS.streamFormat,
    timeoutSeconds: String((provider?.timeoutMs ?? PROVIDER_DEFAULTS.timeoutMs) / 1000),
    maxRetries: String(provider?.maxRetries ?? PROVIDER_DEFAULTS.maxRetries),
    passbackField: provider?.reasoningPassbackField ?? '',
  };
}

/** The Ollama preset fills these fields only; it never saves (REQ-PROV-01#2). */
export function presetValues(values: Values): Values {
  return {
    ...values,
    name: values.name.trim() === '' ? OLLAMA_PRESET.provider.name : values.name,
    apiFormat: OLLAMA_PRESET.provider.apiFormat,
    baseUrl: OLLAMA_PRESET.provider.baseUrl,
    path: OLLAMA_PRESET.provider.path,
  };
}

/** One header per line as `Name: value`. */
function parseHeaders(text: string): Record<string, string> | undefined {
  const headers: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    const colon = line.indexOf(':');
    if (colon < 1) return undefined;
    headers[line.slice(0, colon).trim()] = line.slice(colon + 1).trim();
  }
  return headers;
}

function parseExtraBody(text: string): Record<string, unknown> | undefined {
  if (text.trim() === '') return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

const parseList = (text: string): string[] =>
  text
    .split(/[\n,]/)
    .map((part) => part.trim())
    .filter((part) => part !== '');

/** Server field problems to form problems. Paths never carry keys; unknown paths are dropped. */
export function problemsFromError(error: CommandError): FieldProblem[] {
  const out: FieldProblem[] = [];
  for (const field of error.fields ?? []) {
    const name = field.path.split('.')[0] ?? '';
    if (isFieldName(name) && !out.some((p) => p.name === name)) {
      out.push({ name, message: field.message });
    }
  }
  return out;
}

export function providerProblem(error: CommandError): string {
  switch (error.code) {
    case 'validation_failed':
      return 'Fix these problems and try again.';
    case 'forbidden':
      return 'Only an admin can change providers.';
    case 'key_taken':
    case 'invalid_state':
      return error.message || 'That is not possible in the current state.';
    case 'not_found':
      return 'That provider no longer exists. The list was refreshed.';
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    default:
      return 'Could not save the provider. Try again.';
  }
}

function Field({
  formId,
  name,
  label,
  hint,
  error,
  children,
}: {
  formId: string;
  name: FieldName;
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  children: (props: {
    id: string;
    'aria-invalid': true | undefined;
    'aria-describedby': string | undefined;
  }) => ReactNode;
}): ReactNode {
  const id = fieldId(formId, name);
  const describedBy =
    [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
  return (
    <div className="form-field">
      <label htmlFor={id}>{label}</label>
      {hint ? (
        <p id={`${id}-hint`} className="form-hint">
          {hint}
        </p>
      ) : null}
      {children({ id, 'aria-invalid': error ? true : undefined, 'aria-describedby': describedBy })}
      {error ? (
        <p id={`${id}-error`} className="form-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Create or edit one provider (REQ-PROV-01). The API key and extra headers are write-only: the
 * inputs start empty, a stored key shows as "set", and leaving them empty keeps what is stored.
 * The "Ollama" preset fills fields and saves nothing.
 */
export function ProviderForm({
  provider,
  onSaved,
  onCancel,
}: {
  provider?: ProviderRowView | undefined;
  onSaved: (message: string) => void;
  onCancel: () => void;
}): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const headersRef = useRef<HTMLTextAreaElement>(null);
  const [values, setValues] = useState<Values>(() => initialValues(provider));
  const [clearSecret, setClearSecret] = useState(false);
  const [clearHeaders, setClearHeaders] = useState(false);
  const [busy, setBusy] = useState(false);
  const [state, { formRef, summaryRef }] = useFormProblems(formId);
  const editing = provider !== undefined;

  // The button that opened the form is gone or inactive: focus moves to the form's heading.
  useEffect(() => {
    headingRef.current?.focus();
  }, []);
  const set = <K extends keyof Values>(key: K, value: Values[K]): void =>
    setValues((previous) => ({ ...previous, [key]: value }));
  const error = (name: FieldName): string | undefined =>
    state.problems.find((p) => p.name === name)?.message;

  const applyPreset = (): void => {
    setValues(presetValues);
    announce('Ollama preset filled in. Nothing is saved until you press Save.');
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const problems: FieldProblem[] = [];
    const name = values.name.trim();
    if (name === '') problems.push({ name: 'name', message: 'Enter a name.' });
    if (values.baseUrl.trim() === '') {
      problems.push({
        name: 'baseUrl',
        message: 'Enter the base URL, for example http://localhost:11434/v1.',
      });
    }
    const extraBody = parseExtraBody(values.extraBody);
    if (extraBody === undefined) {
      problems.push({
        name: 'extraBody',
        message: 'Extra body must be a JSON object, for example {"top_p": 0.9}.',
      });
    }
    const secretText = secretRef.current?.value.trim() ?? '';
    const headersText = headersRef.current?.value ?? '';
    const headers = parseHeaders(headersText);
    if (headers === undefined) {
      problems.push({
        name: 'extraHeaders',
        message: 'Write each header as Name: value, one per line.',
      });
    }
    const seconds = Number(values.timeoutSeconds);
    const timeoutMs = Math.round(seconds * 1000);
    if (
      values.timeoutSeconds.trim() === '' ||
      !Number.isFinite(seconds) ||
      timeoutMs < PROVIDER_LIMITS.timeoutMs.min ||
      timeoutMs > PROVIDER_LIMITS.timeoutMs.max
    ) {
      problems.push({ name: 'timeoutMs', message: 'Enter a timeout from 1 to 3600 seconds.' });
    }
    const retries = Number(values.maxRetries);
    if (
      values.maxRetries.trim() === '' ||
      !Number.isInteger(retries) ||
      retries < PROVIDER_LIMITS.maxRetries.min ||
      retries > PROVIDER_LIMITS.maxRetries.max
    ) {
      problems.push({
        name: 'maxRetries',
        message: 'Enter a whole number of retries from 0 to 10.',
      });
    }
    if (problems.length > 0 || extraBody === undefined || headers === undefined) {
      state.fail(problems);
      return;
    }

    const passback = values.passbackField.trim() === '' ? null : values.passbackField.trim();
    let body: Record<string, unknown>;
    if (provider === undefined) {
      body = {
        name,
        apiFormat: values.apiFormat,
        baseUrl: values.baseUrl.trim(),
        authHeader: values.authHeader.trim(),
        authScheme: values.authScheme.trim(),
        extraBody,
        omitFields: parseList(values.omitFields),
        streamFormat: values.streamFormat,
        timeoutMs,
        maxRetries: retries,
        reasoningPassbackField: passback,
      };
      if (values.path.trim() !== '') body.path = values.path.trim();
      if (secretText !== '') body.secret = secretText;
      if (Object.keys(headers).length > 0) body.extraHeaders = headers;
    } else {
      body = {};
      if (name !== provider.name) body.name = name;
      if (values.apiFormat !== provider.apiFormat) body.apiFormat = values.apiFormat;
      if (values.baseUrl.trim() !== provider.baseUrl) body.baseUrl = values.baseUrl.trim();
      if (values.path.trim() !== provider.path) body.path = values.path.trim();
      if (values.authHeader.trim() !== provider.authHeader)
        body.authHeader = values.authHeader.trim();
      if (values.authScheme.trim() !== provider.authScheme)
        body.authScheme = values.authScheme.trim();
      if (JSON.stringify(extraBody) !== JSON.stringify(provider.extraBody))
        body.extraBody = extraBody;
      const omit = parseList(values.omitFields);
      if (JSON.stringify(omit) !== JSON.stringify(provider.omitFields)) body.omitFields = omit;
      if (values.streamFormat !== provider.streamFormat) body.streamFormat = values.streamFormat;
      if (timeoutMs !== provider.timeoutMs) body.timeoutMs = timeoutMs;
      if (retries !== provider.maxRetries) body.maxRetries = retries;
      if (passback !== provider.reasoningPassbackField) body.reasoningPassbackField = passback;
      if (secretText !== '') body.secret = secretText;
      else if (clearSecret) body.secret = null;
      if (Object.keys(headers).length > 0) body.extraHeaders = headers;
      else if (clearHeaders) body.extraHeaders = null;
      if (Object.keys(body).length === 0) {
        state.fail([], 'Nothing to save: no field was changed.');
        return;
      }
    }

    state.clear();
    setBusy(true);
    const current = begin();
    const result =
      provider === undefined
        ? await api.post<{ provider: ProviderRowView }>('/api/admin/providers', body)
        : await api.request<{ provider: ProviderRowView }>(
            'PATCH',
            `/api/admin/providers/${provider.id}`,
            { body },
          );
    if (!current()) return;
    setBusy(false);
    // The write-only inputs are emptied whatever the outcome; a rejected key is typed again.
    if (secretRef.current) secretRef.current.value = '';
    if (headersRef.current) headersRef.current.value = '';
    if (!result.ok) {
      state.fail(problemsFromError(result.error), providerProblem(result.error));
      return;
    }
    announce(editing ? 'Provider saved' : 'Provider created');
    onSaved(editing ? 'Provider saved.' : 'Provider created.');
  };

  const heading = editing ? `Edit ${provider.name}` : 'Add a provider';
  return (
    <form
      ref={formRef}
      className="auth-form provider-form"
      aria-labelledby={`${formId}-heading`}
      noValidate
      onSubmit={(event) => void submit(event)}
    >
      <h3 id={`${formId}-heading`} ref={headingRef} tabIndex={-1}>
        {heading}
      </h3>
      <ErrorSummary
        formId={formId}
        problems={state.problems}
        general={state.general}
        summaryRef={summaryRef}
      />
      {editing ? null : (
        <p>
          <button type="button" onClick={applyPreset}>
            Fill in the Ollama preset
          </button>{' '}
          <span className="form-hint">
            Fills the name, format, base URL and path. Nothing is saved until you press Save.
          </span>
        </p>
      )}
      <Field formId={formId} name="name" label="Name" error={error('name')}>
        {(p) => (
          <input
            {...p}
            name="name"
            type="text"
            maxLength={PROVIDER_LIMITS.nameMax}
            autoComplete="off"
            value={values.name}
            onChange={(e) => set('name', e.target.value)}
          />
        )}
      </Field>
      <Field formId={formId} name="apiFormat" label="Request format" error={error('apiFormat')}>
        {(p) => (
          <select
            {...p}
            name="apiFormat"
            value={values.apiFormat}
            onChange={(e) => set('apiFormat', e.target.value as ApiFormatName)}
          >
            {API_FORMATS.map((format) => (
              <option key={format} value={format}>
                {FORMAT_LABELS[format]}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field formId={formId} name="baseUrl" label="Base URL" error={error('baseUrl')}>
        {(p) => (
          <input
            {...p}
            name="baseUrl"
            type="text"
            inputMode="url"
            autoComplete="off"
            value={values.baseUrl}
            onChange={(e) => set('baseUrl', e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="path"
        label="Path"
        hint={`Leave empty for the default of the format (${DEFAULT_PATHS[values.apiFormat]}).`}
        error={error('path')}
      >
        {(p) => (
          <input
            {...p}
            name="path"
            type="text"
            autoComplete="off"
            value={values.path}
            onChange={(e) => set('path', e.target.value)}
          />
        )}
      </Field>
      <Field formId={formId} name="authHeader" label="Auth header name" error={error('authHeader')}>
        {(p) => (
          <input
            {...p}
            name="authHeader"
            type="text"
            autoComplete="off"
            value={values.authHeader}
            onChange={(e) => set('authHeader', e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="authScheme"
        label="Auth scheme"
        hint="Sent before the key, for example Bearer. Leave empty to send the raw key."
        error={error('authScheme')}
      >
        {(p) => (
          <input
            {...p}
            name="authScheme"
            type="text"
            autoComplete="off"
            value={values.authScheme}
            onChange={(e) => set('authScheme', e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="secret"
        label="API key"
        hint={
          provider?.secretSet
            ? 'A key is set. It is never shown. Type a new key to replace it, or leave this empty to keep it.'
            : 'No key is set. The key is stored encrypted and is never shown again.'
        }
        error={error('secret')}
      >
        {(p) => (
          <input
            {...p}
            ref={secretRef}
            name="secret"
            type="password"
            autoComplete="new-password"
            defaultValue=""
          />
        )}
      </Field>
      {provider?.secretSet ? (
        <label>
          <input
            type="checkbox"
            checked={clearSecret}
            onChange={(e) => setClearSecret(e.target.checked)}
          />{' '}
          Remove the stored API key
        </label>
      ) : null}
      <Field
        formId={formId}
        name="extraHeaders"
        label="Extra headers"
        hint={
          provider?.headersSet
            ? 'Headers are set. Names and values are never shown. Type headers to replace them, or leave this empty to keep them. One per line as Name: value. Typed values are hidden in most browsers.'
            : 'No extra headers are set. One per line as Name: value. They are stored encrypted. Typed values are hidden in most browsers.'
        }
        error={error('extraHeaders')}
      >
        {(p) => (
          <textarea
            {...p}
            ref={headersRef}
            className="masked-text"
            name="extraHeaders"
            rows={3}
            autoComplete="off"
            spellCheck={false}
            defaultValue=""
          />
        )}
      </Field>
      {provider?.headersSet ? (
        <label>
          <input
            type="checkbox"
            checked={clearHeaders}
            onChange={(e) => setClearHeaders(e.target.checked)}
          />{' '}
          Remove the stored extra headers
        </label>
      ) : null}
      <Field
        formId={formId}
        name="extraBody"
        label="Extra body (JSON)"
        hint={EXTRA_BODY_HELP}
        error={error('extraBody')}
      >
        {(p) => (
          <textarea
            {...p}
            name="extraBody"
            rows={4}
            spellCheck={false}
            value={values.extraBody}
            onChange={(e) => set('extraBody', e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="omitFields"
        label="Omitted fields"
        hint="Request fields to remove before sending, separated by commas."
        error={error('omitFields')}
      >
        {(p) => (
          <input
            {...p}
            name="omitFields"
            type="text"
            autoComplete="off"
            value={values.omitFields}
            onChange={(e) => set('omitFields', e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="streamFormat"
        label="Streaming format"
        error={error('streamFormat')}
      >
        {(p) => (
          <select
            {...p}
            name="streamFormat"
            value={values.streamFormat}
            onChange={(e) => set('streamFormat', e.target.value as StreamFormatName)}
          >
            {STREAM_FORMATS.map((format) => (
              <option key={format} value={format}>
                {STREAM_LABELS[format]}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field formId={formId} name="timeoutMs" label="Timeout (seconds)" error={error('timeoutMs')}>
        {(p) => (
          <input
            {...p}
            name="timeoutMs"
            type="text"
            inputMode="decimal"
            autoComplete="off"
            value={values.timeoutSeconds}
            onChange={(e) => set('timeoutSeconds', e.target.value)}
          />
        )}
      </Field>
      <Field formId={formId} name="maxRetries" label="Retries" error={error('maxRetries')}>
        {(p) => (
          <input
            {...p}
            name="maxRetries"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={values.maxRetries}
            onChange={(e) => set('maxRetries', e.target.value)}
          />
        )}
      </Field>
      <Field
        formId={formId}
        name="reasoningPassbackField"
        label="Reasoning pass-back field"
        hint="Optional. For Chat Completions, the field that carries earlier reasoning text back, for example reasoning."
        error={error('reasoningPassbackField')}
      >
        {(p) => (
          <input
            {...p}
            name="reasoningPassbackField"
            type="text"
            autoComplete="off"
            value={values.passbackField}
            onChange={(e) => set('passbackField', e.target.value)}
          />
        )}
      </Field>
      <p className="dialog-actions">
        <button
          type="button"
          aria-disabled={busy || undefined}
          onClick={() => {
            // A save in flight finishes on the server; closing now would drop its list refresh.
            if (!busy) onCancel();
          }}
        >
          Cancel
        </button>
        <button type="submit" aria-disabled={busy || undefined}>
          {busy ? 'Saving' : 'Save'}
        </button>
      </p>
    </form>
  );
}
