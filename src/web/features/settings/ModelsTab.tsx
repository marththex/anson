import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, useLatest } from '../../api/client.js';
import { ApiQueryError, getJson } from '../../api/query.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { invalidateAnsonPrompts } from '../anson/AnsonOff.js';
import { ConnectionTest } from './ConnectionTest.js';
import { ProviderForm, providerProblem } from './ProviderForm.js';
import { TierMapping } from './TierMapping.js';
import { formatWhen } from './modelTypes.js';
import type { ProviderRowView, TiersResponse } from './modelTypes.js';

const PROVIDERS_KEY = ['admin', 'providers'] as const;
export const TIERS_KEY = ['admin', 'tiers'] as const;

const FORMAT_NAMES = { responses: 'Responses', chat_completions: 'Chat Completions' } as const;

/** What the latest test learned about a provider, and when (the time is stored with the result). */
export function CapabilitySummary({
  capabilities,
}: {
  capabilities: Record<string, unknown>;
}): ReactNode {
  const parts: string[] = [];
  const reliable = capabilities.toolCallsReliable;
  if (typeof reliable === 'boolean') {
    parts.push(reliable ? 'tool calls reliable (3 of 3)' : 'tool calls not reliable');
  }
  const schema = capabilities.jsonSchemaMode;
  if (schema === 'native' || schema === 'prompt_only' || schema === 'failed') {
    parts.push(`JSON schema ${schema === 'prompt_only' ? 'prompt only' : schema}`);
  }
  const streaming = capabilities.streaming;
  if (streaming === 'sse' || streaming === 'ndjson' || streaming === 'none') {
    parts.push(`streaming ${streaming}`);
  }
  if (parts.length === 0) return <>Not tested yet.</>;
  const testedAt = capabilities.testedAt;
  return (
    <>
      From the latest test: {parts.join(', ')}.{' '}
      {typeof testedAt === 'string'
        ? `Last test that saved results: ${formatWhen(testedAt)}.`
        : 'Time of the last test not recorded.'}
    </>
  );
}

const HINT_ID = 'models-panel-open-hint';

type Panel = { kind: 'create' } | { kind: 'edit' | 'test'; id: string } | undefined;

/**
 * Settings, Models tab (Admin only; design 16.9, REQ-PROV-01, 04, 09): the providers (add, edit,
 * archive, Test connection), and the tier mapping. Keys and headers are write-only.
 */
export function ModelsTab(): ReactNode {
  const headingId = useId();
  const { announce } = useAnnouncer();
  const queryClient = useQueryClient();
  const begin = useLatest();
  const [panel, setPanel] = useState<Panel>();
  const [notice, setNotice] = useState<string | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const [busyId, setBusyId] = useState<string | undefined>();
  const focusId = useRef<string | undefined>(undefined);
  const providers = useQuery({
    queryKey: PROVIDERS_KEY,
    queryFn: getJson<{ providers: ProviderRowView[] }>('/api/admin/providers'),
  });
  const tiers = useQuery({
    queryKey: TIERS_KEY,
    queryFn: getJson<TiersResponse>('/api/admin/tiers'),
  });

  useEffect(() => {
    // After a panel closes, focus goes back to the button that opened it.
    if (focusId.current === undefined) return;
    document.getElementById(focusId.current)?.focus();
    focusId.current = undefined;
  }, [panel]);

  const refresh = (): Promise<unknown> =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: PROVIDERS_KEY }),
      queryClient.invalidateQueries({ queryKey: TIERS_KEY }),
      invalidateAnsonPrompts(queryClient),
    ]);

  const forbidden = [providers.error, tiers.error].some(
    (e) => e instanceof ApiQueryError && e.code === 'forbidden',
  );
  if (forbidden) return <p role="alert">Only an admin can manage models.</p>;
  // A failed refetch keeps the page (and the tier drafts); only a missing first load is a dead end.
  if (
    (providers.isError && providers.data === undefined) ||
    (tiers.isError && tiers.data === undefined)
  ) {
    return (
      <p role="alert">
        Could not load the model settings.{' '}
        <button
          type="button"
          onClick={() => {
            void providers.refetch();
            void tiers.refetch();
          }}
        >
          Retry
        </button>
      </p>
    );
  }
  if (providers.data === undefined || tiers.data === undefined) {
    return <p role="status">Loading model settings</p>;
  }
  const list = providers.data.providers;
  const savedTiers = tiers.data;

  const close = (returnTo: string): void => {
    setPanel(undefined);
    focusId.current = returnTo;
  };

  const setArchived = async (provider: ProviderRowView, archived: boolean): Promise<void> => {
    if (busyId !== undefined) return;
    setBusyId(provider.id);
    setProblem(undefined);
    setNotice(undefined);
    const current = begin();
    const result = await api.request<{ provider: ProviderRowView }>(
      'PATCH',
      `/api/admin/providers/${provider.id}`,
      { body: { archived } },
    );
    if (!current()) return;
    setBusyId(undefined);
    if (!result.ok) {
      setProblem(providerProblem(result.error));
      if (result.error.code === 'not_found') await refresh();
      return;
    }
    announce(archived ? `${provider.name} archived` : `${provider.name} restored`);
    setNotice(archived ? `${provider.name} archived.` : `${provider.name} restored.`);
    await refresh();
  };

  const modelOf = (providerId: string): string =>
    savedTiers.tiers.find((t) => t.providerId === providerId)?.model ?? '';

  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>Models</h2>
      <p role="status">
        {savedTiers.modelConnected
          ? 'A model is connected: all three tiers point at an active provider.'
          : 'No model is connected yet. Add a provider, then map the three tiers to it.'}
      </p>
      {notice ? <p role="status">{notice}</p> : null}
      {providers.isError || tiers.isError ? (
        <p role="alert">
          The latest refresh failed, so this page may be out of date.{' '}
          <button
            type="button"
            onClick={() => {
              void providers.refetch();
              void tiers.refetch();
            }}
          >
            Retry
          </button>
        </p>
      ) : null}
      {problem ? <p role="alert">{problem}</p> : null}

      <h3>Providers</h3>
      {list.length === 0 ? <p>No providers yet.</p> : null}
      {panel !== undefined ? (
        <p id={HINT_ID} className="visually-hidden">
          Close the open panel first.
        </p>
      ) : null}
      <ul className="provider-list">
        {list.map((provider) => (
          <li key={provider.id}>
            <h4>
              {provider.name}
              {provider.archivedAt !== null ? ' (archived)' : ''}
            </h4>
            <p>
              {provider.kind === 'llm' ? FORMAT_NAMES[provider.apiFormat] : 'Transcription'} at{' '}
              {provider.baseUrl}
              {provider.path}
            </p>
            <p>
              API key: {provider.secretSet ? 'set' : 'not set'}. Extra headers:{' '}
              {provider.headersSet ? 'set' : 'not set'}.
            </p>
            {provider.kind === 'llm' ? (
              <p>
                <CapabilitySummary capabilities={provider.capabilities} />
              </p>
            ) : null}
            <p>
              <button
                id={`edit-${provider.id}`}
                type="button"
                aria-label={`Edit ${provider.name}`}
                aria-disabled={panel !== undefined || undefined}
                aria-describedby={panel !== undefined ? HINT_ID : undefined}
                onClick={() => {
                  if (panel === undefined) setPanel({ kind: 'edit', id: provider.id });
                }}
              >
                Edit
              </button>{' '}
              {provider.kind === 'llm' ? (
                <>
                  <button
                    id={`test-${provider.id}`}
                    type="button"
                    aria-label={`Test connection for ${provider.name}`}
                    aria-disabled={panel !== undefined || undefined}
                    aria-describedby={panel !== undefined ? HINT_ID : undefined}
                    onClick={() => {
                      if (panel === undefined) setPanel({ kind: 'test', id: provider.id });
                    }}
                  >
                    Test connection
                  </button>{' '}
                </>
              ) : null}
              <button
                type="button"
                aria-label={`${provider.archivedAt === null ? 'Archive' : 'Restore'} ${provider.name}`}
                aria-disabled={busyId !== undefined || undefined}
                onClick={() => void setArchived(provider, provider.archivedAt === null)}
              >
                {provider.archivedAt === null ? 'Archive' : 'Restore'}
              </button>
            </p>
            {panel?.kind === 'edit' && panel.id === provider.id ? (
              <ProviderForm
                provider={provider}
                onCancel={() => close(`edit-${provider.id}`)}
                onSaved={(message) => {
                  setNotice(message);
                  close(`edit-${provider.id}`);
                  void refresh();
                }}
              />
            ) : null}
            {panel?.kind === 'test' && panel.id === provider.id ? (
              <>
                <ConnectionTest
                  provider={provider}
                  defaultModel={modelOf(provider.id)}
                  onTested={() => void refresh()}
                />
                <p>
                  <button type="button" onClick={() => close(`test-${provider.id}`)}>
                    Close test
                  </button>
                </p>
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {panel?.kind === 'create' ? (
        <ProviderForm
          onCancel={() => close('add-provider')}
          onSaved={(message) => {
            setNotice(message);
            close('add-provider');
            void refresh();
          }}
        />
      ) : (
        <p>
          <button
            id="add-provider"
            type="button"
            aria-disabled={panel !== undefined || undefined}
            aria-describedby={panel !== undefined ? HINT_ID : undefined}
            onClick={() => {
              if (panel === undefined) setPanel({ kind: 'create' });
            }}
          >
            Add a provider
          </button>
        </p>
      )}

      <TierMapping
        providers={list}
        saved={savedTiers}
        onChanged={(next) => {
          queryClient.setQueryData(TIERS_KEY, next);
          void queryClient.invalidateQueries({ queryKey: PROVIDERS_KEY });
          void invalidateAnsonPrompts(queryClient);
        }}
      />
    </section>
  );
}
