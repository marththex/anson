import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import {
  DEFAULT_CONTEXT_WINDOW,
  EFFORT_NAMES,
  PROBE_COST_WARNING,
} from '../../../shared/providers.js';
import type { EffortName } from '../../../shared/providers.js';
import type { CommandError } from '../../../shared/index.js';
import { api, useLatest } from '../../api/client.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { retryMessage } from '../../components/FormParts.js';
import { ConnectionReport } from './ConnectionReport.js';
import type { ProviderRowView, ProviderTestResponse } from './modelTypes.js';

/** What a failed test request says. The server's fixed sentences are shown for 409 and 404. */
export function testProblem(error: CommandError): string {
  switch (error.code) {
    case 'invalid_state':
    case 'not_found':
      return error.message || 'This provider cannot be tested now.';
    case 'forbidden':
      return 'Only an admin can test providers.';
    case 'validation_failed':
      return 'Check the model name and the limits, then try again.';
    case 'rate_limited':
      return retryMessage(error.retryAfterMs);
    default:
      return 'The test could not run. Try again.';
  }
}

/**
 * "Test connection" for one provider (REQ-PROV-09): a model name and optional limits, an optional
 * context probe (with its cost warning in view before it can be started), and the report. A test can
 * be cancelled; closing the panel or leaving the page aborts it so the server stops calling the model.
 */
export function ConnectionTest({
  provider,
  defaultModel,
  onTested,
}: {
  provider: ProviderRowView;
  defaultModel: string;
  /** Called after a test that may have saved capabilities, so the lists refresh. */
  onTested: () => void;
}): ReactNode {
  const id = useId().replace(/:/g, '');
  const { announce } = useAnnouncer();
  const begin = useLatest();
  const controller = useRef<AbortController | undefined>(undefined);
  const [model, setModel] = useState(defaultModel);
  const [effort, setEffort] = useState<EffortName | ''>('');
  const [maxOutput, setMaxOutput] = useState('');
  const [windowText, setWindowText] = useState(String(DEFAULT_CONTEXT_WINDOW));
  const [probe, setProbe] = useState(false);
  const [routing, setRouting] = useState(false);
  const [running, setRunning] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [result, setResult] = useState<ProviderTestResponse | undefined>();

  useEffect(
    () => () => {
      controller.current?.abort();
    },
    [],
  );

  const run = async (): Promise<void> => {
    if (running) return;
    const body: Record<string, unknown> = { model: model.trim() };
    if (model.trim() === '') {
      setProblem('Enter the model name to test.');
      return;
    }
    if (effort !== '') body.reasoningEffort = effort;
    if (maxOutput.trim() !== '') {
      const n = Number(maxOutput);
      if (!Number.isInteger(n) || n < 1) {
        setProblem('Max output tokens must be a whole number of at least 1.');
        return;
      }
      body.maxOutputTokens = n;
    }
    if (probe) {
      const n = Number(windowText);
      if (!Number.isInteger(n) || n < 1024) {
        setProblem('The context window must be a whole number of at least 1024.');
        return;
      }
      body.contextWindow = n;
    }
    if (routing) body.routing = true;
    setProblem(undefined);
    setResult(undefined);
    setRunning(true);
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const current = begin();
    let outcome;
    try {
      outcome = await api.post<ProviderTestResponse>(
        `/api/admin/providers/${provider.id}/test${probe ? '?probe=1' : ''}`,
        body,
        abort.signal,
      );
    } catch {
      return; // aborted: cancelled by the Admin or the panel closed
    }
    if (!current()) return;
    setRunning(false);
    if (!outcome.ok) {
      setProblem(testProblem(outcome.error));
      return;
    }
    setResult(outcome.value);
    announce('Test finished');
    onTested();
  };

  const cancel = (): void => {
    controller.current?.abort();
    begin(); // makes the pending answer stale
    setRunning(false);
    announce('Test cancelled');
  };

  const probeHint = `${id}-probe-hint`;
  return (
    <section aria-labelledby={`${id}-heading`} className="connection-test">
      <h4 id={`${id}-heading`}>Test connection: {provider.name}</h4>
      <div className="form-field">
        <label htmlFor={`${id}-model`}>Model to test</label>
        <input
          id={`${id}-model`}
          type="text"
          autoComplete="off"
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
      </div>
      <div className="form-field">
        <label htmlFor={`${id}-effort`}>Reasoning effort</label>
        <select
          id={`${id}-effort`}
          value={effort}
          onChange={(e) => setEffort(e.target.value as EffortName | '')}
        >
          <option value="">Default</option>
          {EFFORT_NAMES.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <div className="form-field">
        <label htmlFor={`${id}-max`}>Max output tokens (optional)</label>
        <input
          id={`${id}-max`}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={maxOutput}
          onChange={(e) => setMaxOutput(e.target.value)}
        />
      </div>
      <p>
        <label>
          <input type="checkbox" checked={routing} onChange={(e) => setRouting(e.target.checked)} />{' '}
          Also check tool routing
        </label>
      </p>
      <p>
        <label>
          <input
            type="checkbox"
            checked={probe}
            aria-describedby={probeHint}
            onChange={(e) => setProbe(e.target.checked)}
          />{' '}
          Also probe the context size
        </label>
      </p>
      <p id={probeHint} className="form-hint">
        {PROBE_COST_WARNING}
      </p>
      {probe ? (
        <div className="form-field">
          <label htmlFor={`${id}-window`}>Context window to probe (tokens)</label>
          <input
            id={`${id}-window`}
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={windowText}
            onChange={(e) => setWindowText(e.target.value)}
          />
        </div>
      ) : null}
      <p>
        <button type="button" aria-disabled={running || undefined} onClick={() => void run()}>
          Test connection
        </button>{' '}
        {running ? (
          <button type="button" onClick={cancel}>
            Cancel test
          </button>
        ) : null}
      </p>
      {running ? <p role="status">Testing. This can take a few minutes.</p> : null}
      {problem ? <p role="alert">{problem}</p> : null}
      {result ? (
        <ConnectionReport
          report={result.report}
          stored={result.stored}
          notStoredReason={result.notStoredReason}
        />
      ) : null}
    </section>
  );
}
