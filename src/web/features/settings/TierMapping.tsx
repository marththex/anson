import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_TIER_EFFORT,
  DEFAULT_TIER_MAX_OUTPUT_TOKENS,
  EFFORT_NAMES,
  OLLAMA_PRESET,
  PROBE_COST_WARNING,
  PROVIDER_LIMITS,
  TIER_NAMES,
} from '../../../shared/providers.js';
import type { EffortName, TierName } from '../../../shared/providers.js';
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
import { ConnectionReport, ProbeResult } from './ConnectionReport.js';
import type {
  ProviderRowView,
  TierRowView,
  TierTestItemView,
  TiersResponse,
  TiersTestResponse,
} from './modelTypes.js';
import { NOT_STORED_MESSAGES } from './ConnectionReport.js';

export interface TierDraft {
  providerId: string;
  model: string;
  reasoningEffort: EffortName;
  maxOutputTokens: string;
  contextWindow: string;
}

export type Drafts = Record<TierName, TierDraft>;

const FIELDS = [
  'providerId',
  'model',
  'reasoningEffort',
  'maxOutputTokens',
  'contextWindow',
] as const;
type TierField = (typeof FIELDS)[number];

const TIER_TITLES: Readonly<Record<TierName, string>> = {
  triage: 'Triage',
  writer: 'Writer',
  planner: 'Planner',
};

/** Drafts from the saved tiers; a tier that is not mapped yet starts from the defaults. */
export function draftsFrom(
  tiers: readonly TierRowView[],
  providers: readonly ProviderRowView[],
): Drafts {
  const firstProvider = providers.find((p) => p.kind === 'llm' && p.archivedAt === null)?.id ?? '';
  const make = (tier: TierName): TierDraft => {
    const saved = tiers.find((t) => t.tier === tier);
    return {
      providerId: saved?.providerId ?? firstProvider,
      model: saved?.model ?? '',
      reasoningEffort: saved?.reasoningEffort ?? DEFAULT_TIER_EFFORT[tier],
      maxOutputTokens: String(saved?.maxOutputTokens ?? DEFAULT_TIER_MAX_OUTPUT_TOKENS[tier]),
      contextWindow: String(saved?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
    };
  };
  return { triage: make('triage'), writer: make('writer'), planner: make('planner') };
}

/** "Use one model for all three tiers": the triage provider and model go to the other two tiers. */
export function copyTriageModel(drafts: Drafts): Drafts {
  const { providerId, model } = drafts.triage;
  return {
    triage: drafts.triage,
    writer: { ...drafts.writer, providerId, model },
    planner: { ...drafts.planner, providerId, model },
  };
}

/** The Ollama preset's tier values (effort none, window, output) for all three tiers; fields only. */
export function applyOllamaTierValues(drafts: Drafts): Drafts {
  const preset = OLLAMA_PRESET.tiers;
  const patch = (d: TierDraft): TierDraft => ({
    ...d,
    reasoningEffort: preset.reasoningEffort,
    contextWindow: String(preset.contextWindow),
    maxOutputTokens: String(preset.maxOutputTokens),
  });
  return {
    triage: patch(drafts.triage),
    writer: patch(drafts.writer),
    planner: patch(drafts.planner),
  };
}

function sameAsSaved(drafts: Drafts, tiers: readonly TierRowView[]): boolean {
  return TIER_NAMES.every((tier) => {
    const saved = tiers.find((t) => t.tier === tier);
    const d = drafts[tier];
    return (
      saved !== undefined &&
      saved.providerId === d.providerId &&
      saved.model === d.model.trim() &&
      saved.reasoningEffort === d.reasoningEffort &&
      String(saved.maxOutputTokens) === d.maxOutputTokens.trim() &&
      String(saved.contextWindow) === d.contextWindow.trim()
    );
  });
}

const wholeNumber = (text: string, min: number, max: number): number | undefined => {
  const n = Number(text);
  return text.trim() !== '' && Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

/** `tiers.1.model` to the draft field `writer-model`; paths that name no field are dropped. */
export function tierProblemsFromError(error: CommandError): FieldProblem[] {
  const out: FieldProblem[] = [];
  for (const field of error.fields ?? []) {
    const [root, index, name] = field.path.split('.');
    const tier = TIER_NAMES[Number(index)];
    if (
      root !== 'tiers' ||
      tier === undefined ||
      !(FIELDS as readonly string[]).includes(name ?? '')
    )
      continue;
    const key = `${tier}-${name}`;
    if (!out.some((p) => p.name === key)) out.push({ name: key, message: field.message });
  }
  return out;
}

function tierErrorText(error: CommandError): string {
  switch (error.code) {
    case 'validation_failed':
      return 'Fix these problems and try again.';
    case 'forbidden':
      return 'Only an admin can change the model tiers.';
    case 'invalid_state':
      return error.message || 'That is not possible in the current state.';
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    default:
      return 'Could not save the tiers. Try again.';
  }
}

function testErrorText(error: CommandError): string {
  switch (error.code) {
    case 'invalid_state':
      return error.message || 'The tiers cannot be tested now.';
    case 'forbidden':
      return 'Only an admin can test the model tiers.';
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    default:
      return 'The test could not run. Try again.';
  }
}

/**
 * Provider, model, reasoning effort, max output tokens and context window for triage, writer and
 * planner (REQ-PROV-04), with "Use one model for all three tiers", the Ollama values, Save, and
 * Test connection / Probe again per tier. Tests run on the saved mapping.
 */
export function TierMapping({
  providers,
  saved,
  onChanged,
}: {
  providers: readonly ProviderRowView[];
  saved: TiersResponse;
  /** Called with the tiers the server returned after a save or a test, to refresh the page. */
  onChanged: (tiers: TiersResponse) => void;
}): ReactNode {
  const formId = useId().replace(/:/g, '');
  const { announce } = useAnnouncer();
  const saveToken = useLatest();
  const testToken = useLatest();
  const controller = useRef<AbortController | undefined>(undefined);
  const [drafts, setDrafts] = useState<Drafts>(() => draftsFrom(saved.tiers, providers));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | undefined>();
  const [state, { formRef, summaryRef }] = useFormProblems(formId);
  const [running, setRunning] = useState<'test' | 'probe' | undefined>();
  const [testProblem, setTestProblem] = useState<string | undefined>();
  const [results, setResults] = useState<TierTestItemView[]>([]);
  const hasSaved = saved.tiers.length === TIER_NAMES.length;

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );

  const setField = (tier: TierName, field: TierField, value: string): void =>
    setDrafts((previous) => ({ ...previous, [tier]: { ...previous[tier], [field]: value } }));

  // A tier with no provider yet uses the first usable one once it exists (no remount, no lost drafts).
  const firstUsable = providers.find((p) => p.kind === 'llm' && p.archivedAt === null)?.id ?? '';
  const withDefaults = (d: Drafts): Drafts => {
    const fill = (t: TierDraft): TierDraft =>
      t.providerId === '' ? { ...t, providerId: firstUsable } : t;
    return { triage: fill(d.triage), writer: fill(d.writer), planner: fill(d.planner) };
  };
  const shown = withDefaults(drafts);
  const dirty = !sameAsSaved(shown, saved.tiers);

  const usable = (current: string): ProviderRowView[] =>
    providers.filter((p) => p.kind === 'llm' && (p.archivedAt === null || p.id === current));

  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const problems: FieldProblem[] = [];
    const entries = TIER_NAMES.map((tier) => {
      const d = shown[tier];
      const maxOutputTokens = wholeNumber(
        d.maxOutputTokens,
        PROVIDER_LIMITS.maxOutputTokens.min,
        PROVIDER_LIMITS.maxOutputTokens.max,
      );
      const contextWindow = wholeNumber(
        d.contextWindow,
        PROVIDER_LIMITS.contextWindow.min,
        PROVIDER_LIMITS.contextWindow.max,
      );
      const label = TIER_TITLES[tier];
      if (d.providerId === '')
        problems.push({ name: `${tier}-providerId`, message: `${label}: choose a provider.` });
      if (d.model.trim() === '')
        problems.push({ name: `${tier}-model`, message: `${label}: enter the model name.` });
      if (maxOutputTokens === undefined) {
        problems.push({
          name: `${tier}-maxOutputTokens`,
          message: `${label}: enter max output tokens from 1 to 1000000.`,
        });
      }
      if (contextWindow === undefined) {
        problems.push({
          name: `${tier}-contextWindow`,
          message: `${label}: enter a context window from 1024 to 10000000.`,
        });
      }
      return {
        tier,
        providerId: d.providerId,
        model: d.model.trim(),
        reasoningEffort: d.reasoningEffort,
        maxOutputTokens,
        contextWindow,
      };
    });
    if (problems.length > 0) {
      state.fail(problems);
      return;
    }
    state.clear();
    setMessage(undefined);
    setBusy(true);
    const current = saveToken();
    const result = await api.request<TiersResponse>('PUT', '/api/admin/tiers', {
      body: { tiers: entries },
    });
    if (!current()) return;
    setBusy(false);
    if (!result.ok) {
      state.fail(tierProblemsFromError(result.error), tierErrorText(result.error));
      return;
    }
    setDrafts(draftsFrom(result.value.tiers, providers));
    // A test of the old mapping must not report into the new one.
    controller.current?.abort();
    testToken();
    setRunning(undefined);
    setResults([]);
    onChanged(result.value);
    setMessage('Tiers saved.');
    announce('Tiers saved');
  };

  const runTest = async (kind: 'test' | 'probe'): Promise<void> => {
    if (running) return;
    setRunning(kind);
    setTestProblem(undefined);
    setResults([]);
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = testToken();
    let outcome;
    try {
      outcome = await api.post<TiersTestResponse>(
        `/api/admin/tiers/test${kind === 'probe' ? '?probe=only' : ''}`,
        {},
        abort.signal,
      );
    } catch {
      return; // aborted
    }
    if (!current()) return;
    setRunning(undefined);
    if (!outcome.ok) {
      setTestProblem(testErrorText(outcome.error));
      return;
    }
    setResults(outcome.value.results);
    // The learned values (detected context, schema mode) are on the returned tiers.
    onChanged({ tiers: outcome.value.tiers, modelConnected: outcome.value.modelConnected });
    announce(kind === 'probe' ? 'Probe finished' : 'Test finished');
  };

  const cancel = (): void => {
    controller.current?.abort();
    testToken();
    setRunning(undefined);
    announce('Test cancelled');
  };

  const errorFor = (name: string): string | undefined =>
    state.problems.find((p) => p.name === name)?.message;

  return (
    <form
      ref={formRef}
      className="tier-mapping"
      aria-labelledby={`${formId}-heading`}
      noValidate
      onSubmit={(event) => void save(event)}
    >
      <h3 id={`${formId}-heading`}>Model tiers</h3>
      <p className="form-hint">
        Anson uses three tiers: triage for quick classification, writer for drafting text, planner
        for multi-step work. Different tiers can use different providers and models.
      </p>
      <ErrorSummary
        formId={formId}
        problems={state.problems}
        general={state.general}
        summaryRef={summaryRef}
      />
      {message ? <p role="status">{message}</p> : null}
      <p>
        <button
          type="button"
          onClick={() => {
            setDrafts((previous) => copyTriageModel(withDefaults(previous)));
            announce(
              'All three tiers now use the triage provider and model. Press Save tiers to keep it.',
            );
          }}
        >
          Use one model for all three tiers
        </button>{' '}
        <button
          type="button"
          onClick={() => {
            setDrafts(applyOllamaTierValues);
            announce('Ollama values filled in for all three tiers. Press Save tiers to keep them.');
          }}
        >
          Fill in the Ollama values for all tiers
        </button>
      </p>
      <p className="form-hint">
        The first button copies the triage provider and model to writer and planner. The second sets
        reasoning effort none, a 32768 context window and 4096 output tokens. Both only fill the
        fields; nothing is saved until you press Save tiers.
      </p>
      {TIER_NAMES.map((tier) => {
        const d = shown[tier];
        const current = saved.tiers.find((t) => t.tier === tier);
        const item = results.find((r) => r.tier === tier);
        const id = (field: TierField): string => fieldId(formId, `${tier}-${field}`);
        const props = (field: TierField): Record<string, unknown> => {
          const error = errorFor(`${tier}-${field}`);
          return {
            id: id(field),
            'aria-invalid': error ? true : undefined,
            'aria-describedby': error ? `${id(field)}-error` : undefined,
          };
        };
        const err = (field: TierField): ReactNode => {
          const text = errorFor(`${tier}-${field}`);
          return text ? (
            <p id={`${id(field)}-error`} className="form-error">
              {text}
            </p>
          ) : null;
        };
        return (
          <fieldset key={tier} className="tier-row">
            <legend>{TIER_TITLES[tier]}</legend>
            <div className="form-field">
              <label htmlFor={id('providerId')}>{TIER_TITLES[tier]} provider</label>
              <select
                {...props('providerId')}
                value={d.providerId}
                onChange={(e) => setField(tier, 'providerId', e.target.value)}
              >
                {d.providerId === '' ? <option value="">Choose a provider</option> : null}
                {usable(d.providerId).map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.archivedAt === null ? p.name : `${p.name} (archived)`}
                  </option>
                ))}
              </select>
              {err('providerId')}
            </div>
            <div className="form-field">
              <label htmlFor={id('model')}>{TIER_TITLES[tier]} model</label>
              <input
                {...props('model')}
                type="text"
                autoComplete="off"
                value={d.model}
                onChange={(e) => setField(tier, 'model', e.target.value)}
              />
              {err('model')}
            </div>
            <div className="form-field">
              <label htmlFor={id('reasoningEffort')}>{TIER_TITLES[tier]} reasoning effort</label>
              <select
                {...props('reasoningEffort')}
                value={d.reasoningEffort}
                onChange={(e) => setField(tier, 'reasoningEffort', e.target.value)}
              >
                {EFFORT_NAMES.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
              {err('reasoningEffort')}
            </div>
            <div className="form-field">
              <label htmlFor={id('maxOutputTokens')}>{TIER_TITLES[tier]} max output tokens</label>
              <input
                {...props('maxOutputTokens')}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={d.maxOutputTokens}
                onChange={(e) => setField(tier, 'maxOutputTokens', e.target.value)}
              />
              {err('maxOutputTokens')}
            </div>
            <div className="form-field">
              <label htmlFor={id('contextWindow')}>
                {TIER_TITLES[tier]} context window (tokens)
              </label>
              <input
                {...props('contextWindow')}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                value={d.contextWindow}
                onChange={(e) => setField(tier, 'contextWindow', e.target.value)}
              />
              {err('contextWindow')}
            </div>
            {current ? (
              <ul className="tier-facts" aria-label={`${TIER_TITLES[tier]} facts`}>
                {current.detectedContext !== null ? (
                  <li>
                    Context found by the probe: at least {current.detectedContext} tokens. Anson
                    uses the smaller of this and the context window.
                  </li>
                ) : null}
                {current.reasoningEffortSupported === false ? (
                  <li>
                    The provider rejected reasoning effort for this model, so Anson leaves the field
                    out. Test connection checks it again.
                  </li>
                ) : null}
                {current.jsonSchemaMode === 'prompt_only' ? (
                  <li>
                    Structured output goes in the prompt for this model (the provider did not take a
                    native schema).
                  </li>
                ) : null}
              </ul>
            ) : null}
            {item?.sharedWith && item.sharedWith.length > 0 ? (
              <p className="form-hint">
                Same provider and model as{' '}
                {item.sharedWith.map((t) => TIER_TITLES[t]).join(' and ')}: tested once.
              </p>
            ) : null}
            {item?.report ? (
              <ConnectionReport
                report={item.report}
                stored={item.stored}
                notStoredReason={item.notStoredReason}
              />
            ) : null}
            {item?.probe ? (
              <>
                <ProbeResult probe={item.probe} />
                {item.notStoredReason ? (
                  <p role="alert">{NOT_STORED_MESSAGES[item.notStoredReason]}</p>
                ) : item.stored ? (
                  <p>The result was saved.</p>
                ) : null}
              </>
            ) : null}
            <p>
              <button
                type="button"
                aria-disabled={running !== undefined || !hasSaved || undefined}
                onClick={() => {
                  if (hasSaved) void runTest('test');
                }}
              >
                Test connection for {tier}
              </button>{' '}
              <button
                type="button"
                aria-disabled={running !== undefined || !hasSaved || undefined}
                aria-describedby={`${formId}-probe-hint ${formId}-probe-all-hint`}
                onClick={() => {
                  if (hasSaved) void runTest('probe');
                }}
              >
                Probe again for {tier}
              </button>
            </p>
          </fieldset>
        );
      })}
      <p id={`${formId}-probe-hint`} className="form-hint">
        {PROBE_COST_WARNING}
      </p>
      <p id={`${formId}-probe-all-hint`} className="form-hint">
        Probe again runs the probe for all three tiers, so up to three full-window probes if their
        models differ.
      </p>
      <p className="form-hint">
        Test connection and Probe again run on the saved mapping of all three tiers; tiers that
        share a provider and model are tested once.
        {dirty ? ' You have unsaved changes: save them first.' : ''}
      </p>
      {running ? (
        <p>
          <span role="status">
            {running === 'probe'
              ? 'Probing the context size. This can take a few minutes.'
              : 'Testing. This can take a few minutes.'}
          </span>{' '}
          <button type="button" onClick={cancel}>
            Cancel test
          </button>
        </p>
      ) : null}
      {testProblem ? <p role="alert">{testProblem}</p> : null}
      <p>
        <button type="submit" aria-disabled={busy || undefined}>
          {busy ? 'Saving' : 'Save tiers'}
        </button>
      </p>
    </form>
  );
}
