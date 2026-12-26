import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { ApiQueryError, getJson } from '../../api/query.js';
import { runBoardCommand } from '../settings/boardCommand.js';
import { queryKeys } from '../live/queryKeys.js';
import type { CommandError, Result } from '../../../shared/index.js';

/** The page size of the proposals and activity reads in the panel. */
export const PANEL_PAGE = 20;

/** A batch decides at most this many proposals (design 4.3). */
export const BATCH_MAX = 50;

// ---------------------------------------------------------------------------------------------
// Shapes of the reads (design 5.2, 8.3)
// ---------------------------------------------------------------------------------------------

export interface PreviewLine {
  field: string;
  from: unknown;
  to: unknown;
}

export interface ChangedBy {
  type: 'user' | 'anson' | 'system';
  id: string | null;
  name: string | null;
  approvedBy: string | null;
}

export interface ConflictField {
  field: string;
  proposed: unknown;
  current: unknown;
  changedBy: ChangedBy;
  changedAt: string;
  eventId: number;
}

export interface ProposalConflict {
  baseVersion: number;
  currentVersion: number;
  fields: ConflictField[];
}

export interface PanelProposal {
  id: string;
  proposedBy: 'anson' | 'system';
  commandName: string;
  input: Record<string, unknown>;
  itemId: string | null;
  itemKey: string | null;
  status: string;
  summary: string;
  reason: string;
  preview: PreviewLine[];
  createdAt: string;
  conflict: ProposalConflict | null;
  stale: boolean;
  childCount: number | null;
  changeKeys: string[];
  keyGroups: { keys: string[]; required: boolean }[];
}

export interface ProposalPage {
  items: PanelProposal[];
  nextCursor: string | null;
}

export interface RunEvent {
  id: number;
  occurredAt: string;
  type: string;
  itemKey: string | null;
  reason: string | null;
  approvedBy: string | null;
  undoable: boolean;
  undone: boolean;
  undoOf: number | null;
  changedFields: string[];
}

export interface ActivityRun {
  runId: string;
  startedAt: string;
  lastEventAt: string;
  task: string | null;
  status: string | null;
  trigger: { type: string; ref: string | null } | null;
  eventCount: number;
  undoableCount: number;
  undoneCount: number;
  undoable: boolean;
  undone: boolean;
  events: RunEvent[];
  eventsTruncated: boolean;
}

export interface ActivityPage {
  items: ActivityRun[];
  nextCursor: string | null;
}

export interface Suggestion {
  id: string;
  actionType: string;
  stats: { window?: unknown; approved?: unknown; rate?: unknown };
  status: 'open' | 'accepted' | 'dismissed';
}

export interface NoticeRow {
  id: string;
  summary?: string;
}

export interface BatchResult {
  proposalId: string;
  status: 'accepted' | 'rejected' | 'conflict' | 'failure';
  error?: { code: string; message: string };
}

const base = (boardKey: string): string => `/api/boards/${encodeURIComponent(boardKey)}`;

// ---------------------------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------------------------

const panelKey = (boardKey: string, ...rest: string[]) =>
  [...queryKeys.panel(boardKey), ...rest] as const;

async function readPage<T>(url: string, signal: AbortSignal): Promise<T> {
  const result = await api.get<T>(url, signal);
  if (!result.ok) throw new ApiQueryError(result.error.code, result.error.message);
  return result.value;
}

/** Pending proposals, oldest first, a keyset page at a time. */
export function usePendingProposals(boardKey: string) {
  return useInfiniteQuery({
    queryKey: panelKey(boardKey, 'proposals'),
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ status: 'pending', limit: String(PANEL_PAGE) });
      if (pageParam !== '') params.set('cursor', pageParam);
      return readPage<ProposalPage>(`${base(boardKey)}/proposals?${params.toString()}`, signal);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}

/** Anson's runs with their changes, newest first. A run still going is read again every 5 s: its
 * end is not a board event. */
export function useActivity(boardKey: string) {
  return useInfiniteQuery({
    queryKey: panelKey(boardKey, 'activity'),
    initialPageParam: '',
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ limit: '10' });
      if (pageParam !== '') params.set('cursor', pageParam);
      return readPage<ActivityPage>(`${base(boardKey)}/activity?${params.toString()}`, signal);
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    refetchInterval: (query) =>
      query.state.data?.pages.some((p) => p.items.some((r) => r.status === 'running'))
        ? 5000
        : false,
  });
}

/** The Owner's open earned-autonomy suggestions. */
export function useOpenSuggestions(boardKey: string, enabled: boolean) {
  return useQuery({
    queryKey: panelKey(boardKey, 'suggestions'),
    queryFn: getJson<{ items: Suggestion[] }>(`${base(boardKey)}/suggestions?status=open&limit=20`),
    enabled,
    // Creating or settling a suggestion sends no live event, so it is read again on focus.
    staleTime: 0,
  });
}

/** Notices (a placeholder list until Phase 4). */
export function useNotices(boardKey: string) {
  return useQuery({
    queryKey: panelKey(boardKey, 'notices'),
    queryFn: getJson<{ items: NoticeRow[] }>(`${base(boardKey)}/notices`),
  });
}

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------

export interface AcceptValue {
  applied?: string[];
  dropped?: string[];
}

export function acceptProposal(
  boardKey: string,
  input: {
    proposalId: string;
    fields?: string[];
    edits?: Record<string, unknown>;
    overwrite?: boolean;
  },
) {
  return runBoardCommand<AcceptValue>(boardKey, 'proposal.accept', input);
}

export function rejectProposal(boardKey: string, proposalId: string, reason: string) {
  return runBoardCommand(boardKey, 'proposal.reject', {
    proposalId,
    ...(reason.trim() === '' ? {} : { reason: reason.trim() }),
  });
}

export async function decideBatch(
  boardKey: string,
  kind: 'accept' | 'reject',
  proposalIds: string[],
  reason: string,
): Promise<Result<BatchResult[], CommandError>> {
  const input =
    kind === 'reject' && reason.trim() !== ''
      ? { proposalIds, reason: reason.trim() }
      : { proposalIds };
  const result = await api.post<{ results: BatchResult[] }>(
    `${base(boardKey)}/proposals/${kind}-batch`,
    { input },
  );
  return result.ok ? { ok: true, value: result.value.results } : result;
}

export interface UndoRunValue {
  undoneEventIds: number[];
  skipped: { eventId: number; fields: string[] }[];
  skippedEvents: { eventId: number; type: string; reason: string }[];
}

export const undoEvent = (boardKey: string, eventId: number) =>
  runBoardCommand(boardKey, 'undo.event', { eventId });

export const undoRun = (boardKey: string, runId: string) =>
  runBoardCommand<UndoRunValue>(boardKey, 'undo.run', { runId });

export const decideSuggestion = (boardKey: string, suggestionId: string, accept: boolean) =>
  runBoardCommand(boardKey, 'suggestion.decide', { suggestionId, accept });

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

/** Plain words for a failed command, for the places that name no field. */
export function problemText(error: CommandError): string {
  const fields = (error.fields ?? []).map((f) => f.message).filter((m) => m !== '');
  switch (error.code) {
    case 'forbidden':
      return 'You can read this board but not change it.';
    case 'not_found':
      return 'That no longer exists. The panel was refreshed.';
    case 'invalid_state':
      return error.message || 'That is not possible any more.';
    case 'rate_limited':
      return 'Too many requests. Try again in a moment.';
    case 'unauthenticated':
      return 'Your session has ended. Sign in again.';
    default:
      return fields.length > 0 ? fields.join(' ') : error.message;
  }
}

/** Why one proposal of a batch was not decided, in a sentence. */
export function batchProblem(result: BatchResult): string {
  switch (result.error?.code) {
    case 'version_conflict':
      return 'It changed since it was proposed. Open it to review the changes and overwrite.';
    case 'invalid_state':
      return 'It can no longer be applied (for example the item was archived). Reject it.';
    case 'forbidden':
      return 'You can read this board but not change it.';
    case 'not_found':
      return 'It no longer exists.';
    default:
      return result.error?.message || 'It could not be applied.';
  }
}

/** The reasons `undo.run` leaves an event of the run alone, in plain words. */
export function skippedReason(reason: string): string {
  switch (reason) {
    case 'not_undoable':
      return 'cannot be undone (it was not a change to the board)';
    case 'already_undone':
      return 'was already undone';
    case 'via_parent':
      return 'was undone together with its parent item';
    default:
      return 'was left as it is';
  }
}

/** "move_to_active" to "move to active". */
export function plainName(text: string): string {
  return text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[._]/g, ' ')
    .toLowerCase();
}

export const countText = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;
