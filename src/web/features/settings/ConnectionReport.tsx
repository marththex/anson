import type { ReactNode } from 'react';
import type { ConnectionReportView, ContextProbeView, NotStoredReasonView } from './modelTypes.js';

/** design 9.7 item 2 (REQ-PROV-09#2): shown for 1 or 2 of 3 tool trials. */
export const TOOL_UNRELIABLE_WARNING =
  'This model does not make tool calls reliably; Anson may fail on multi-step tasks.';

/** Why a finished test saved nothing (P3-11). */
export const NOT_STORED_MESSAGES: Readonly<Record<NotStoredReasonView, string>> = {
  provider_changed:
    'The provider settings changed while the test ran, so nothing was saved. Run it again.',
  tier_changed: 'The tier settings changed while the test ran, so nothing was saved. Run it again.',
};

const SCHEMA_LABELS: Readonly<Record<'native' | 'prompt_only' | 'failed', string>> = {
  native: 'native (the provider enforces the schema)',
  prompt_only: 'prompt only (works only when the schema is in the prompt)',
  failed: 'failed',
};

const STREAM_LABELS: Readonly<Record<'sse' | 'ndjson' | 'none', string>> = {
  sse: 'server-sent events',
  ndjson: 'newline-delimited JSON',
  none: 'no streaming',
};

const EFFORT_STATUS: Readonly<Record<string, string>> = {
  supported: 'accepted',
  unsupported: 'not accepted by this model (Anson sends none)',
  value_rejected: 'this value was rejected by the provider',
  by_setting: 'decided by the provider settings',
  unknown: 'not known',
};

function Row({
  label,
  ok,
  inconclusive,
  children,
  ms,
}: {
  label: string;
  ok: boolean | undefined;
  inconclusive?: boolean | undefined;
  children?: ReactNode;
  ms?: number | undefined;
}): ReactNode {
  const state = inconclusive
    ? 'Inconclusive'
    : ok === undefined
      ? 'Skipped'
      : ok
        ? 'Passed'
        : 'Failed';
  return (
    <li>
      <strong>{label}:</strong> {state}
      {ms === undefined ? null : ` (${ms} ms)`}
      {children}
    </li>
  );
}

/** The context probe part of a report or a probe-only result: "at least N" and the warning text. */
export function ProbeResult({ probe }: { probe: ContextProbeView }): ReactNode {
  const stopped = probe.cancelled === true || probe.timedOut === true;
  return (
    <div className="probe-result">
      <p>
        <strong>Context probe:</strong>{' '}
        {stopped
          ? probe.timedOut === true
            ? 'The time budget ended the probe. Nothing was saved.'
            : 'Cancelled. Nothing was saved.'
          : probe.ok
            ? `The server took the whole prompt (${probe.requested} tokens).`
            : probe.detected !== undefined
              ? `The context is at least ${probe.detected} tokens.`
              : 'No verdict on the context size.'}
        {` (${probe.calls} ${probe.calls === 1 ? 'call' : 'calls'}, ${probe.ms} ms)`}
      </p>
      {probe.warn ? <p role="note">{probe.warn}</p> : null}
      {probe.error ? <p>Error: {probe.error}</p> : null}
    </div>
  );
}

/**
 * One Test connection report (design 9.7, REQ-PROV-09): plain, tool call "n of 3", JSON schema mode,
 * streaming, effort, the optional probe and routing checks, warnings and timings. Text comes from
 * the server already redacted; it is only ever shown as text.
 */
export function ConnectionReport({
  report,
  stored,
  notStoredReason,
}: {
  report: ConnectionReportView;
  stored?: boolean;
  notStoredReason?: NotStoredReasonView | undefined;
}): ReactNode {
  const { plain, toolCall, jsonSchema, streaming } = report;
  const partial = report.cancelled === true || report.timedOut === true;
  return (
    <div className="connection-report">
      {report.cancelled ? (
        <p role="status">The test was cancelled. The report is partial and nothing was saved.</p>
      ) : null}
      {report.timedOut ? (
        <p role="status">
          The time budget ended the test. The report is partial and nothing was saved.
        </p>
      ) : null}
      <ul>
        <Row label="Plain call" ok={plain.skipped ? undefined : plain.ok} ms={plain.ms}>
          {plain.error ? <> Error: {plain.error}</> : null}
        </Row>
        <Row
          label="Tool call"
          ok={toolCall.skipped ? undefined : toolCall.ok}
          inconclusive={toolCall.inconclusive}
          ms={toolCall.ms}
        >
          {toolCall.skipped ? null : (
            <>
              {' '}
              {toolCall.passed} of {toolCall.of} trials passed.
            </>
          )}
          {toolCall.warn === 'unreliable' ? <> {TOOL_UNRELIABLE_WARNING}</> : null}
          {toolCall.error ? <> Error: {toolCall.error}</> : null}
        </Row>
        <Row
          label="JSON schema"
          ok={jsonSchema.skipped ? undefined : jsonSchema.mode !== 'failed' && jsonSchema.ok}
          inconclusive={jsonSchema.inconclusive}
          ms={jsonSchema.ms}
        >
          {jsonSchema.skipped ? null : <> Mode: {SCHEMA_LABELS[jsonSchema.mode]}.</>}
          {jsonSchema.bySetting ? (
            <>
              {' '}
              The provider settings put the schema in the prompt, so this is not stored as learned.
            </>
          ) : null}
          {jsonSchema.error ? <> Error: {jsonSchema.error}</> : null}
        </Row>
        <Row label="Streaming" ok={streaming.skipped ? undefined : streaming.ok} ms={streaming.ms}>
          {streaming.skipped ? <> Off in the provider settings.</> : null}
          {streaming.detected ? <> Format: {STREAM_LABELS[streaming.detected]}.</> : null}
          {streaming.error ? <> Error: {streaming.error}</> : null}
        </Row>
        {report.reasoningEffort ? (
          <li>
            <strong>Reasoning effort:</strong> {report.reasoningEffort.effort},{' '}
            {EFFORT_STATUS[report.reasoningEffort.status] ?? report.reasoningEffort.status}
          </li>
        ) : null}
        {report.routing ? (
          <Row label="Tool routing" ok={report.routing.ok} ms={report.routing.ms}>
            {report.routing.warn ? <> {report.routing.warn}</> : null}
          </Row>
        ) : null}
      </ul>
      {report.contextProbe ? <ProbeResult probe={report.contextProbe} /> : null}
      {report.warnings.length > 0 ? (
        <ul aria-label="Warnings">
          {report.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}
      {notStoredReason ? (
        <p role="alert">{NOT_STORED_MESSAGES[notStoredReason]}</p>
      ) : stored === true ? (
        <p>The result was saved.</p>
      ) : stored === false && !partial ? (
        <p>The result was not saved.</p>
      ) : null}
    </div>
  );
}
