import { useId } from 'react';
import type { ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { getJson } from '../../api/query.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { AnsonOffNotice, useModelConnected } from '../anson/AnsonOff.js';
import { runBoardCommand } from '../settings/boardCommand.js';
import { queryKeys } from '../live/queryKeys.js';

/** `GET /api/boards/:key/anson/status` (design 5.2, 16.3; `api/anson-status.ts`). */
export interface AnsonStatusView {
  mode: 'autopilot' | 'supervised';
  paused: boolean;
  canPause: boolean;
  budget: { dayTokens: number; usedTokens: number; percent: number };
}

/** The status query shared by the sidebar and the Home page. Refreshed by pause, mode and budget events. */
export function useAnsonStatus(boardKey: string | undefined): AnsonStatusView | undefined {
  const query = useQuery({
    queryKey: [...queryKeys.anson(boardKey ?? ''), 'status'] as const,
    queryFn: getJson<AnsonStatusView>(
      `/api/boards/${encodeURIComponent(boardKey ?? '')}/anson/status`,
    ),
    enabled: boardKey !== undefined,
    retry: false,
    // Other runs (schedules, other members) spend tokens without any event for this page.
    refetchInterval: 60_000,
  });
  return query.data;
}

const MODE_LABEL: Record<AnsonStatusView['mode'], string> = {
  autopilot: 'Autopilot',
  supervised: 'Supervised',
};

/** The words next to the meter: "42% of today's budget". */
export function budgetText(percent: number): string {
  return `${percent}% of today's budget`;
}

function PauseControl({ boardKey, paused }: { boardKey: string; paused: boolean }): ReactNode {
  const queryClient = useQueryClient();
  const { announce } = useAnnouncer();
  const change = useMutation({
    mutationFn: async () => runBoardCommand(boardKey, paused ? 'anson.resume' : 'anson.pause', {}),
    onSuccess: (result) => {
      if (result.ok) announce(paused ? 'Anson resumed' : 'Anson paused');
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.anson(boardKey) }),
  });
  const failed = change.isError || (change.data !== undefined && !change.data.ok);
  return (
    <>
      <button type="button" onClick={() => change.mutate()} disabled={change.isPending}>
        {paused ? 'Resume Anson' : 'Pause Anson'}
      </button>
      {failed ? (
        <p role="alert" className="anson-status-problem">
          {paused ? 'Anson could not be resumed.' : 'Anson could not be paused.'} Try again.
        </p>
      ) : null}
    </>
  );
}

/**
 * The sidebar's Anson block (design 16.3, REQ-UI-02#1, REQ-AUTO-10#1, REQ-AUTO-12#3): the mode,
 * whether Anson is paused with a Pause or Resume button (any Member), the share of today's token
 * budget used (a meter with its text), and, while no planner model is connected, the "Anson is
 * off" notice with its Connect a model link (REQ-CHAT-06). Nothing shows off a board or until the
 * board's answers are known.
 */
export function AnsonStatus({ boardKey }: { boardKey: string | undefined }): ReactNode {
  const headingId = useId();
  const connected = useModelConnected(boardKey);
  const status = useAnsonStatus(boardKey);
  if (boardKey === undefined) return null;
  const off = connected === false;
  if (status === undefined && !off) return null;
  return (
    <section className="anson-status" aria-labelledby={headingId}>
      <h2 id={headingId}>Anson</h2>
      {off ? (
        <AnsonOffNotice>
          Chat, drafting and suggestions are off; the board works as usual.{' '}
        </AnsonOffNotice>
      ) : null}
      {status ? (
        <>
          <p>Mode: {MODE_LABEL[status.mode]}</p>
          <p role="status" className={status.paused ? 'anson-paused' : undefined}>
            {status.paused ? 'Paused: Anson makes no changes and answers no messages.' : 'Active'}
          </p>
          {status.canPause ? <PauseControl boardKey={boardKey} paused={status.paused} /> : null}
          <p className="anson-budget">
            <meter
              min={0}
              max={100}
              value={status.budget.percent}
              aria-label="Share of today's token budget used"
              aria-valuetext={budgetText(status.budget.percent)}
            />
            <span>{budgetText(status.budget.percent)}</span>
          </p>
        </>
      ) : null}
    </section>
  );
}
