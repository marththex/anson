import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { getJson } from '../../api/query.js';
import { useAuth } from '../../app/auth.js';

/**
 * What every Anson surface shows while no planner model is connected (REQ-CHAT-06#1,
 * REQ-ACC-09#6): the feature is off, the board still works by hand, and a link says how to turn
 * it on. Only an admin can open Settings, Models; anyone else is told to ask one.
 */
export function AnsonOffNotice({ children }: { children?: ReactNode }): ReactNode {
  const { state } = useAuth();
  const admin = state.status === 'signed-in' && state.user.role === 'admin';
  return (
    <p className="anson-off">
      Anson is off: no model is connected. {children}
      {admin ? (
        <Link to="/settings/models">Connect a model</Link>
      ) : (
        'Ask an admin to connect a model.'
      )}
    </p>
  );
}

interface PromptsView {
  modelConnected: boolean;
}

/** Whether a model is connected, from the board's prompts answer; undefined until known (or on error). */
export function useModelConnected(boardKey: string | undefined): boolean | undefined {
  const query = useQuery({
    queryKey: ['board', boardKey ?? '', 'anson', 'prompts'] as const,
    queryFn: getJson<PromptsView>(
      `/api/boards/${encodeURIComponent(boardKey ?? '')}/anson/prompts`,
    ),
    enabled: boardKey !== undefined,
    retry: false,
  });
  return query.data?.modelConnected;
}

/** The sidebar's Anson status: shown only while Anson is off, so the board visibly says so. */
export function AnsonStatus({ boardKey }: { boardKey: string | undefined }): ReactNode {
  const connected = useModelConnected(boardKey);
  if (connected !== false) return null;
  return (
    <div className="anson-status" role="status">
      <AnsonOffNotice>
        Chat, drafting and suggestions are off; the board works as usual.{' '}
      </AnsonOffNotice>
    </div>
  );
}

/** Refreshes every board's "is a model connected" answer (after tiers or a test change it). */
export function invalidateAnsonPrompts(queryClient: QueryClient): Promise<void> {
  return queryClient.invalidateQueries({
    predicate: (query) => query.queryKey[0] === 'board' && query.queryKey[2] === 'anson',
  });
}
