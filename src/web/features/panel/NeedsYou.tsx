import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useAnnouncer } from '../../components/Announcer.js';
import { useMounted } from '../backlog/useMounted.js';
import { queryKeys } from '../live/queryKeys.js';
import { ProposalCard } from './ProposalCard.js';
import type { CardResult } from './ProposalCard.js';
import {
  BATCH_MAX,
  batchProblem,
  countText,
  decideBatch,
  decideSuggestion,
  plainName,
  problemText,
  useNotices,
  useOpenSuggestions,
  usePendingProposals,
} from './panelApi.js';
import type { BatchResult, PanelProposal, Suggestion } from './panelApi.js';

/** Reads everything a decision can change again: the panel, the lists and the item histories. */
export function refreshAfterChange(client: QueryClient, boardKey: string): void {
  const k = queryKeys;
  for (const queryKey of [
    k.panel(boardKey),
    k.items(boardKey),
    k.itemDetails(boardKey),
    k.history(boardKey),
    k.sprints(boardKey),
    k.wip(boardKey),
  ]) {
    void client.invalidateQueries({ queryKey });
  }
}

interface BatchLine {
  proposalId: string;
  summary: string;
  status: BatchResult['status'];
  text: string;
}

const STATUS_WORDS: Record<BatchResult['status'], string> = {
  accepted: 'Accepted',
  rejected: 'Rejected',
  conflict: 'Not accepted',
  failure: 'Not done',
};

function SuggestionCard({
  suggestion,
  boardKey,
  onDone,
}: {
  suggestion: Suggestion;
  boardKey: string;
  onDone: (message: string) => void;
}): ReactNode {
  const mounted = useMounted();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const action = plainName(suggestion.actionType);
  const approved = Number(suggestion.stats.approved);
  const window = Number(suggestion.stats.window);
  const decide = async (accept: boolean): Promise<void> => {
    setBusy(true);
    setProblem(undefined);
    const result = await decideSuggestion(boardKey, suggestion.id, accept);
    if (!mounted.current) return;
    setBusy(false);
    if (result.ok) {
      onDone(
        accept
          ? `Anson may now ${action} on its own.`
          : `Dismissed. Anson will not suggest this again for 30 days.`,
      );
    } else setProblem(problemText(result.error));
  };
  return (
    <li className="proposal-card suggestion-card">
      <h3>Let Anson {action} on its own?</h3>
      <p>
        {Number.isFinite(approved) && Number.isFinite(window)
          ? `You approved ${approved} of Anson's last ${window} proposals to ${action}.`
          : `You have approved almost every proposal to ${action}.`}{' '}
        Anson would then do this without asking, and you can undo it from What Anson did.
      </p>
      {problem !== undefined ? (
        <p className="form-error" role="alert">
          {problem}
        </p>
      ) : null}
      <div className="proposal-actions">
        <button
          type="button"
          disabled={busy}
          aria-label={`Accept suggestion: ${action}`}
          onClick={() => void decide(true)}
        >
          Accept
        </button>
        <button
          type="button"
          disabled={busy}
          aria-label={`Dismiss suggestion: ${action}`}
          onClick={() => void decide(false)}
        >
          Dismiss
        </button>
      </div>
    </li>
  );
}

export interface NeedsYouProps {
  boardKey: string;
  /** Anyone but a Viewer may decide proposals. */
  canAct: boolean;
  /** Only an Owner sees the earned-autonomy suggestions. */
  isOwner: boolean;
}

/**
 * "Needs you" (design 16.3, 8.3): pending proposals as cards with a batch bar, the Owner's
 * autonomy suggestions and the notices. New proposals are announced by count only.
 */
export function NeedsYou({ boardKey, canAct, isOwner }: NeedsYouProps): ReactNode {
  const id = useId();
  const client = useQueryClient();
  const mounted = useMounted();
  const { announce } = useAnnouncer();
  const proposals = usePendingProposals(boardKey);
  const suggestions = useOpenSuggestions(boardKey, isOwner);
  const notices = useNotices(boardKey);
  const heading = useRef<HTMLHeadingElement>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [rejectReason, setRejectReason] = useState('');
  const [message, setMessage] = useState('');
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProblemText, setBatchProblemText] = useState<string | undefined>(undefined);
  const [batchLines, setBatchLines] = useState<BatchLine[]>([]);
  const [cardResults, setCardResults] = useState<Record<string, CardResult>>({});

  const items: PanelProposal[] = useMemo(
    () => (proposals.data?.pages ?? []).flatMap((p) => p.items),
    [proposals.data],
  );
  const chosen = items.filter((p) => selected.has(p.id)).map((p) => p.id);

  // Say so, by count only, when proposals arrive that this list had not shown.
  const seen = useRef<Set<string> | undefined>(undefined);
  const quiet = useRef(false);
  /** The previous snapshot showed the whole tail: only then is an unseen id a new proposal. */
  const wasComplete = useRef(false);
  useEffect(() => {
    if (proposals.data === undefined) return;
    if (proposals.isFetchingNextPage) {
      quiet.current = true;
      return;
    }
    const ids = items.map((p) => p.id);
    if (seen.current === undefined) {
      seen.current = new Set(ids);
      wasComplete.current = !proposals.hasNextPage;
      return;
    }
    const known = seen.current;
    const fresh = ids.filter((pid) => !known.has(pid));
    for (const pid of ids) known.add(pid);
    const silent = quiet.current || !wasComplete.current;
    quiet.current = false;
    wasComplete.current = !proposals.hasNextPage;
    // With more pages unloaded, an unseen id may just have slid into the first page.
    if (fresh.length > 0 && !silent) {
      announce(`${countText(fresh.length, 'new proposal needs', 'new proposals need')} you`);
    }
  }, [proposals.data, proposals.isFetchingNextPage, proposals.hasNextPage, items, announce]);

  // Suggestions are created and settled with no live event: read them again on focus.
  useEffect(() => {
    if (!isOwner) return undefined;
    const onFocus = (): void => {
      void client.invalidateQueries({ queryKey: [...queryKeys.panel(boardKey), 'suggestions'] });
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [client, boardKey, isOwner]);

  const decided = useCallback(
    (text: string): void => {
      setMessage(text);
      setSelected(new Set());
      // Anything the decision settled may have created or closed a suggestion.
      refreshAfterChange(client, boardKey);
      heading.current?.focus();
    },
    [client, boardKey],
  );

  const toggle = (pid: string, on: boolean): void => {
    const next = new Set(selected);
    if (on) next.add(pid);
    else next.delete(pid);
    setSelected(next);
  };

  const allSelected = items.length > 0 && chosen.length === Math.min(items.length, BATCH_MAX);
  const selectAll = (on: boolean): void =>
    setSelected(on ? new Set(items.slice(0, BATCH_MAX).map((p) => p.id)) : new Set());

  const runBatch = async (kind: 'accept' | 'reject'): Promise<void> => {
    const ids = chosen.slice(0, BATCH_MAX);
    if (ids.length === 0) return;
    const named = new Map(items.map((p) => [p.id, p.summary]));
    setBatchBusy(true);
    setBatchProblemText(undefined);
    const result = await decideBatch(boardKey, kind, ids, rejectReason);
    if (!mounted.current) return;
    setBatchBusy(false);
    refreshAfterChange(client, boardKey);
    if (!result.ok) {
      setBatchProblemText(problemText(result.error));
      return;
    }
    const lines = result.value.map((r): BatchLine => ({
      proposalId: r.proposalId,
      summary: named.get(r.proposalId) ?? 'A proposal',
      status: r.status,
      text: r.status === 'accepted' || r.status === 'rejected' ? '' : batchProblem(r),
    }));
    setBatchLines(lines);
    setCardResults(
      Object.fromEntries(
        lines
          .filter((l) => l.status === 'conflict' || l.status === 'failure')
          .map((l) => [l.proposalId, { text: `${STATUS_WORDS[l.status]}: ${l.text}` }]),
      ),
    );
    const count = (s: BatchResult['status']): number => lines.filter((l) => l.status === s).length;
    const done = count(kind === 'accept' ? 'accepted' : 'rejected');
    const left = lines.length - done;
    setMessage(
      `${kind === 'accept' ? 'Accepted' : 'Rejected'} ${done} of ${lines.length}.` +
        (left > 0 ? ` ${left} could not be ${kind === 'accept' ? 'accepted' : 'rejected'}.` : ''),
    );
    setSelected(
      new Set(
        lines
          .filter((l) => l.status === 'conflict' || l.status === 'failure')
          .map((l) => l.proposalId),
      ),
    );
    heading.current?.focus();
  };

  const openSuggestions = (suggestions.data?.items ?? []).filter((s) => s.status === 'open');
  const notice = notices.data?.items ?? [];
  const empty =
    proposals.data !== undefined &&
    items.length === 0 &&
    openSuggestions.length === 0 &&
    notice.length === 0;

  return (
    <section aria-labelledby={`${id}-h`} className="panel-section">
      <h2 id={`${id}-h`} ref={heading} tabIndex={-1}>
        Needs you{items.length > 0 ? ` (${items.length}${proposals.hasNextPage ? '+' : ''})` : ''}
      </h2>
      <p role="status" className="panel-message">
        {message}
      </p>
      {proposals.isPending ? <p role="status">Loading what needs you</p> : null}
      {proposals.isError ? (
        <p role="alert">
          Proposals could not be loaded.{' '}
          <button type="button" onClick={() => void proposals.refetch()}>
            Retry
          </button>
        </p>
      ) : null}
      {empty ? <p>Nothing needs you right now.</p> : null}

      {notice.length > 0 ? (
        <ul className="panel-notices" aria-label="Notices">
          {notice.map((n) => (
            <li key={n.id}>{n.summary ?? 'A notice'}</li>
          ))}
        </ul>
      ) : null}

      {isOwner && openSuggestions.length > 0 ? (
        <ul className="panel-cards" aria-label="Suggestions">
          {openSuggestions.map((s) => (
            <SuggestionCard key={s.id} suggestion={s} boardKey={boardKey} onDone={decided} />
          ))}
        </ul>
      ) : null}

      {canAct && items.length > 1 ? (
        <div className="batch-bar" role="group" aria-label="Decide several proposals">
          <label>
            <input
              type="checkbox"
              checked={allSelected}
              onChange={(e) => selectAll(e.currentTarget.checked)}
            />{' '}
            Select all{items.length > BATCH_MAX ? ` (first ${BATCH_MAX})` : ''}
          </label>
          <label htmlFor={`${id}-reason`}>Reason for rejecting (optional)</label>
          <input
            id={`${id}-reason`}
            type="text"
            value={rejectReason}
            maxLength={300}
            onChange={(e) => setRejectReason(e.currentTarget.value)}
          />
          <button
            type="button"
            disabled={batchBusy || chosen.length === 0}
            onClick={() => void runBatch('accept')}
          >
            Accept selected ({chosen.length})
          </button>
          <button
            type="button"
            disabled={batchBusy || chosen.length === 0}
            onClick={() => void runBatch('reject')}
          >
            Reject selected ({chosen.length})
          </button>
        </div>
      ) : null}
      {batchProblemText !== undefined ? (
        <p className="form-error" role="alert">
          {batchProblemText}
        </p>
      ) : null}
      {batchLines.length > 0 ? (
        <div className="batch-results">
          <h3>Last batch</h3>
          <ul>
            {batchLines.map((l) => (
              <li key={l.proposalId}>
                {l.summary}: {STATUS_WORDS[l.status]}
                {l.text !== '' ? `. ${l.text}` : ''}
              </li>
            ))}
          </ul>
          <button type="button" onClick={() => setBatchLines([])}>
            Dismiss results
          </button>
        </div>
      ) : null}

      {items.length > 0 ? (
        <ul className="panel-cards" aria-label="Proposals">
          {items.map((p) => (
            <ProposalCard
              key={p.id}
              boardKey={boardKey}
              proposal={p}
              canAct={canAct}
              {...(items.length > 1
                ? { selected: selected.has(p.id), onSelect: (on: boolean) => toggle(p.id, on) }
                : {})}
              result={cardResults[p.id]}
              onDecided={decided}
            />
          ))}
        </ul>
      ) : null}
      {proposals.hasNextPage ? (
        <button
          type="button"
          aria-disabled={proposals.isFetchingNextPage}
          onClick={() => {
            if (!proposals.isFetchingNextPage) void proposals.fetchNextPage();
          }}
        >
          {proposals.isFetchingNextPage ? 'Loading more proposals' : 'Show more proposals'}
        </button>
      ) : null}
    </section>
  );
}
