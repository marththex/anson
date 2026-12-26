import { useId, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { POINTS_SCALE, PRIORITIES } from '../../../shared/index.js';
import type { CommandError, Result } from '../../../shared/index.js';
import { useMounted } from '../backlog/useMounted.js';
import { fieldName, showValue } from '../item/History.js';
import { formatWhen } from '../item/itemApi.js';
import { acceptProposal, countText, problemText, rejectProposal } from './panelApi.js';
import type { AcceptValue, ConflictField, PanelProposal } from './panelApi.js';

/** The change keys a person can edit before accepting, and how. */
const EDITABLE: ReadonlySet<string> = new Set([
  'title',
  'description',
  'points',
  'priority',
  'criteria',
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** What the diff shows for a value: ids are not text a person can read, so they are named by kind. */
function valueText(field: string, value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (/Id$/.test(field) && typeof value === 'string') return 'selected';
  return showValue(value);
}

/** The stored input's value of one change key (for the edit form). */
function storedValue(proposal: PanelProposal, key: string): unknown {
  const source = isRecord(proposal.input.changes) ? proposal.input.changes : proposal.input;
  return source[key];
}

interface CriterionLike {
  id?: string;
  text: string;
  done?: boolean;
}

const asCriteria = (v: unknown): CriterionLike[] =>
  Array.isArray(v)
    ? v.filter(isRecord).map((c) => ({
        ...(typeof c.id === 'string' ? { id: c.id } : {}),
        text: typeof c.text === 'string' ? c.text : '',
        ...(typeof c.done === 'boolean' ? { done: c.done } : {}),
      }))
    : [];

/** The text of the edit control for a key. */
function editText(proposal: PanelProposal, key: string): string {
  const value = storedValue(proposal, key);
  if (key === 'criteria')
    return asCriteria(value)
      .map((c) => c.text)
      .join('\n');
  if (value === null || value === undefined) return '';
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

/** The value an edit sends for a key, or undefined when the text is the stored one. */
function editedValue(proposal: PanelProposal, key: string, text: string): unknown {
  if (text === editText(proposal, key)) return undefined;
  if (key === 'points') return text === '' ? null : Number(text);
  if (key === 'criteria') {
    const old = asCriteria(storedValue(proposal, key));
    return text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .map((line, i) => {
        const same = old[i];
        return same !== undefined && same.text === line ? same : { text: line };
      });
  }
  return text;
}

function who(by: ConflictField['changedBy']): string {
  if (by.type === 'anson') return 'Anson';
  if (by.type === 'system') return 'the system';
  return by.name ?? 'someone';
}

/** The sentence after an accept: what was applied and what was left because it had changed. */
export function acceptedText(value: AcceptValue | undefined): string {
  const applied = (value?.applied ?? []).map(fieldName);
  const dropped = (value?.dropped ?? []).map(fieldName);
  const parts = ['Accepted.'];
  if (applied.length > 0) parts.push(`Applied: ${applied.join(', ')}.`);
  if (dropped.length > 0) {
    parts.push(`Left as they are now, because they changed since: ${dropped.join(', ')}.`);
  }
  return parts.join(' ');
}

export interface CardResult {
  /** The line shown on the card, for example why a batch left it pending. */
  text: string;
}

export interface ProposalCardProps {
  boardKey: string;
  proposal: PanelProposal;
  /** False for a Viewer: the card is read only. */
  canAct: boolean;
  /** A batch checkbox is shown when this is set. */
  selected?: boolean;
  onSelect?: (selected: boolean) => void;
  /** The outcome of the last batch for this proposal, when it stayed pending. */
  result?: CardResult | undefined;
  /** The proposal was accepted or rejected (the lists are read again by the caller). */
  onDecided: (message: string) => void;
}

type Mode = 'idle' | 'fields' | 'edit' | 'reject';

/** One proposal in "Needs you": summary, reason, the field-by-field diff and the decisions. */
export function ProposalCard({
  boardKey,
  proposal,
  canAct,
  selected,
  onSelect,
  result,
  onDecided,
}: ProposalCardProps): ReactNode {
  const id = useId();
  const mounted = useMounted();
  const [mode, setMode] = useState<Mode>('idle');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [overwriteAsked, setOverwriteAsked] = useState(false);
  const [reason, setReason] = useState('');
  const [chosen, setChosen] = useState<ReadonlySet<string>>(
    () => new Set(proposal.preview.map((l) => l.field)),
  );
  const [edits, setEdits] = useState<Record<string, string>>({});

  const selectable = proposal.preview.filter((l) => proposal.changeKeys.includes(l.field));
  const editable = proposal.changeKeys.filter((k) => EDITABLE.has(k));
  const groupOf = (field: string) => proposal.keyGroups.find((g) => g.keys.includes(field));
  const conflict = proposal.conflict !== null && proposal.conflict.fields.length > 0;
  const overwriteOffered = canAct && !proposal.stale && (conflict || overwriteAsked);
  const named = `: ${proposal.summary}`;

  const settle = async (
    action: () => Promise<Result<unknown, CommandError>>,
    success: (value: unknown) => string,
  ): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    let outcome: Result<unknown, CommandError>;
    try {
      outcome = await action();
    } finally {
      if (mounted.current) setBusy(false);
    }
    if (!mounted.current) return;
    if (outcome.ok) {
      onDecided(success((outcome.value as { value?: unknown } | undefined)?.value));
      return;
    }
    if (outcome.error.code === 'version_conflict' && proposal.conflict === null) {
      // No field-level conflict is known (a sprint or comment, or an item that changed after the
      // list was read): offer the overwrite.
      setOverwriteAsked(true);
    }
    setProblem(problemText(outcome.error));
  };

  const accept = (extra: {
    fields?: string[];
    edits?: Record<string, unknown>;
    overwrite?: boolean;
  }) =>
    settle(
      () => acceptProposal(boardKey, { proposalId: proposal.id, ...extra }),
      (value) => acceptedText(value as AcceptValue | undefined),
    );

  const toggleField = (field: string, on: boolean): void => {
    const group = groupOf(field);
    if (group?.required === true) return;
    const next = new Set(chosen);
    for (const key of group?.keys ?? [field]) {
      if (on) next.add(key);
      else next.delete(key);
    }
    setChosen(next);
  };

  const chosenKeys = (): string[] => {
    // Keys of a required group go with every partial accept.
    const keys = new Set(chosen);
    for (const g of proposal.keyGroups) if (g.required) g.keys.forEach((k) => keys.add(k));
    return [...keys].filter((k) => proposal.changeKeys.includes(k));
  };

  const submitEdits = (): void => {
    const sent: Record<string, unknown> = {};
    for (const [key, text] of Object.entries(edits)) {
      const value = editedValue(proposal, key, text);
      if (value !== undefined) sent[key] = value;
    }
    if (Object.keys(sent).length === 0) {
      setProblem('Change a field first, or use Accept.');
      return;
    }
    void accept({ edits: sent });
  };

  const body = (
    <>
      {proposal.reason !== '' ? <p className="proposal-reason">Why: {proposal.reason}</p> : null}
      {proposal.stale ? (
        <p className="proposal-stale">
          {proposal.itemKey ?? 'The item'} was archived after this was proposed, so it can only be
          rejected.
        </p>
      ) : null}
      {proposal.childCount !== null ? (
        <p className="proposal-children">
          {proposal.childCount === 0
            ? 'It also archives its child items; there are none right now.'
            : `It also archives its ${countText(proposal.childCount, 'child item', 'child items')} (counted now).`}
        </p>
      ) : null}
      {proposal.preview.length > 0 ? (
        <ul className="proposal-diff" aria-label={`Changes${named}`}>
          {proposal.preview.map((line) => {
            const pick = mode === 'fields' && selectable.some((s) => s.field === line.field);
            const required = groupOf(line.field)?.required === true;
            const text = (
              <>
                <span className="history-field">{fieldName(line.field)}</span>:{' '}
                {line.from === null || line.from === undefined ? null : (
                  <>
                    <del>{valueText(line.field, line.from)}</del> to{' '}
                  </>
                )}
                <ins>{valueText(line.field, line.to)}</ins>
              </>
            );
            return (
              <li key={line.field}>
                {pick ? (
                  <label>
                    <input
                      type="checkbox"
                      checked={required || chosen.has(line.field)}
                      disabled={required || busy}
                      onChange={(e) => toggleField(line.field, e.currentTarget.checked)}
                    />{' '}
                    {text}
                  </label>
                ) : (
                  text
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {proposal.conflict !== null && conflict ? (
        <section className="proposal-conflict" aria-labelledby={`${id}-conflict`}>
          <h4 id={`${id}-conflict`}>Changed since</h4>
          <p>
            This changed after Anson drafted it. Accept applies the other changes and keeps these as
            they are now. Overwrite applies everything.
          </p>
          <ul>
            {proposal.conflict.fields.map((f) => (
              <li key={f.field}>
                <span className="history-field">{fieldName(f.field)}</span>: now{' '}
                <ins>{valueText(f.field, f.current)}</ins>, Anson would set{' '}
                <del>{valueText(f.field, f.proposed)}</del>. Changed by {who(f.changedBy)}{' '}
                <time dateTime={f.changedAt}>{formatWhen(f.changedAt)}</time>.
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {overwriteAsked && !conflict ? (
        <section className="proposal-conflict" aria-labelledby={`${id}-conflict`}>
          <h4 id={`${id}-conflict`}>Changed since</h4>
          <p>
            This changed after Anson drafted it. Overwrite applies Anson&apos;s version over what is
            there now.
          </p>
        </section>
      ) : null}
    </>
  );

  const actions = !canAct ? null : (
    <div className="proposal-actions">
      {mode === 'reject' ? (
        <>
          <label htmlFor={`${id}-reason`}>Reason for rejecting (optional)</label>
          <textarea
            id={`${id}-reason`}
            value={reason}
            maxLength={300}
            rows={2}
            onChange={(e) => setReason(e.currentTarget.value)}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void settle(
                () => rejectProposal(boardKey, proposal.id, reason),
                () => 'Rejected.',
              )
            }
          >
            Confirm reject
          </button>
          <button type="button" disabled={busy} onClick={() => setMode('idle')}>
            Cancel
          </button>
        </>
      ) : mode === 'edit' ? (
        <>
          {editable.map((key) => (
            <EditControl
              key={key}
              id={`${id}-edit-${key}`}
              field={key}
              value={edits[key] ?? editText(proposal, key)}
              onChange={(text) => setEdits((e) => ({ ...e, [key]: text }))}
            />
          ))}
          <button type="button" disabled={busy} onClick={submitEdits}>
            Accept with edits
          </button>
          <button type="button" disabled={busy} onClick={() => setMode('idle')}>
            Cancel
          </button>
        </>
      ) : mode === 'fields' ? (
        <>
          <button
            type="button"
            disabled={busy || chosenKeys().length === 0}
            onClick={() => void accept({ fields: chosenKeys() })}
          >
            Accept selected fields
          </button>
          <button type="button" disabled={busy} onClick={() => setMode('idle')}>
            Cancel
          </button>
        </>
      ) : (
        <>
          {!proposal.stale ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Accept${named}`}
              onClick={() => void accept({})}
            >
              Accept
            </button>
          ) : null}
          {!proposal.stale && selectable.length > 1 ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Choose fields${named}`}
              onClick={() => setMode('fields')}
            >
              Choose fields
            </button>
          ) : null}
          {!proposal.stale && editable.length > 0 ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Edit${named}`}
              onClick={() => setMode('edit')}
            >
              Edit
            </button>
          ) : null}
          {overwriteOffered ? (
            <button
              type="button"
              disabled={busy}
              aria-label={`Overwrite${named}`}
              onClick={() => void accept({ overwrite: true })}
            >
              Overwrite
            </button>
          ) : null}
          <button
            type="button"
            disabled={busy}
            aria-label={`Reject${named}`}
            onClick={() => setMode('reject')}
          >
            Reject
          </button>
        </>
      )}
    </div>
  );

  return (
    <li className="proposal-card" aria-labelledby={`${id}-title`}>
      <div className="proposal-head">
        {canAct && onSelect !== undefined ? (
          <input
            type="checkbox"
            aria-label={`Select${named}`}
            checked={selected === true}
            onChange={(e) => onSelect(e.currentTarget.checked)}
          />
        ) : null}
        <h3 id={`${id}-title`}>{proposal.summary}</h3>
      </div>
      <p className="proposal-meta">
        {proposal.itemKey !== null && proposal.itemId !== null ? (
          <>
            <Link
              to={`/b/${encodeURIComponent(boardKey)}/items/${encodeURIComponent(proposal.itemKey)}`}
            >
              {proposal.itemKey}
            </Link>{' '}
          </>
        ) : null}
        <span>Proposed by {proposal.proposedBy === 'anson' ? 'Anson' : 'the system'}</span>{' '}
        <time dateTime={proposal.createdAt}>{formatWhen(proposal.createdAt)}</time>
      </p>
      {body}
      {result !== undefined ? <p className="proposal-result">{result.text}</p> : null}
      {problem !== undefined ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
      {actions}
    </li>
  );
}

function EditControl({
  id,
  field,
  value,
  onChange,
}: {
  id: string;
  field: string;
  value: string;
  onChange: (text: string) => void;
}): ReactNode {
  const label = `Edit ${fieldName(field)}`;
  if (field === 'points') {
    return (
      <div>
        <label htmlFor={id}>{label}</label>
        <select id={id} value={value} onChange={(e) => onChange(e.currentTarget.value)}>
          <option value="">No estimate</option>
          {POINTS_SCALE.map((p) => (
            <option key={p} value={String(p)}>
              {p}
            </option>
          ))}
        </select>
      </div>
    );
  }
  if (field === 'priority') {
    return (
      <div>
        <label htmlFor={id}>{label}</label>
        <select id={id} value={value} onChange={(e) => onChange(e.currentTarget.value)}>
          {PRIORITIES.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
      </div>
    );
  }
  const multiline = field === 'description' || field === 'criteria';
  return (
    <div>
      <label htmlFor={id}>{field === 'criteria' ? `${label} (one per line)` : label}</label>
      {multiline ? (
        <textarea
          id={id}
          value={value}
          rows={field === 'criteria' ? 4 : 5}
          onChange={(e) => onChange(e.currentTarget.value)}
        />
      ) : (
        <input
          id={id}
          type="text"
          value={value}
          onChange={(e) => onChange(e.currentTarget.value)}
        />
      )}
    </div>
  );
}
