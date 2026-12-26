import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../api/client.js';
import { readSseFrames } from '../../api/sse.js';
import type { SseFrame } from '../../api/sse.js';
import type { CommandError } from '../../../shared/index.js';
import { RUN_STATUSES } from './chatTypes.js';
import type { RunStatus } from './chatTypes.js';
import { rateLimitedText, safePath } from './shared.js';

/** A tool line of the run in flight, by call id. */
export interface LiveTool {
  callId: string;
  summary: string;
  status: 'started' | 'done' | 'error';
}

export interface LiveNotice {
  text: string;
  /** A same-site path (already checked) and its label. */
  link?: { href: string; label: string };
}

/** What the run in flight has shown so far. Nothing here is stored: the stored thread wins. */
export interface LiveRun {
  conversationId: string;
  /** What the person sent, shown until the stored thread holds it. */
  userText: string;
  userMessageId?: string;
  runId?: string;
  /** Streamed answer text. Provisional: a `retract` frame empties it (REQ-CHAT-01#2). */
  text: string;
  /** A `retract` arrived and the regenerated text has not started yet. */
  correcting: boolean;
  tools: LiveTool[];
  notices: LiveNotice[];
  /** Proposals the run made so far. */
  proposals: number;
  /** `running` while frames arrive, `settling` while the stored thread is being read. */
  phase: 'running' | 'settling';
}

/** How a stream ended. `lost` means it ended without a `done` frame (cut connection, restart). */
export interface RunEnd {
  status: RunStatus | 'lost';
  /** The run ended with a notice from the server. */
  noticed: boolean;
  /** The first notice's text (shown in the log; announced as an alert for a failed run). */
  notice?: string;
}

export interface UseRunStreamOptions {
  /** `/api/boards/KEY/anson` (the conversations and runs live below it). */
  base: string;
  /**
   * Called when the stream has ended, to read the stored thread. Resolve true when the stored
   * thread is now on screen (the live text is then dropped), false to keep the live text.
   */
  onEnd: (end: RunEnd, conversationId: string) => Promise<boolean>;
}

export interface RunStream {
  live: LiveRun | undefined;
  /** Frames are arriving: the input must not send, Stop is offered. */
  running: boolean;
  /** A problem to show (a refused send, a lost connection). Cleared by the next send. */
  problem: string | undefined;
  /**
   * Sends one message on a thread and starts reading the run. Resolves when the stream has opened
   * (true) or was refused (false, with `problem` set); the run is then read in the background.
   */
  send: (
    conversationId: string,
    text: string,
    source?: 'text' | 'voice' | 'cmdk',
  ) => Promise<boolean>;
  /** Asks the server to stop the run. The stream then ends with `done` (cancelled). */
  stop: () => Promise<void>;
  /** Stops reading and forgets the run (a thread switch). The run itself carries on server-side. */
  detach: () => void;
}

const LOST_TEXT =
  'The connection to Anson was lost before it finished. Its saved answer may still appear.';

const SILENT_STOP = {
  failed: 'Anson could not finish this answer. Try again in a moment.',
  budget_exceeded:
    'Anson stopped because the token budget is used up. An Owner can raise it in the board settings; otherwise it resets tomorrow.',
  paused: 'Anson is paused, so it did not answer. Resume it in the sidebar.',
} as const;

function sendProblem(error: CommandError): string {
  switch (error.code) {
    case 'rate_limited':
      return rateLimitedText(error);
    case 'invalid_state':
      return 'Anson is still answering in this thread. Wait for it or stop it, then send again.';
    case 'validation_failed':
      return 'That message cannot be sent. Check its length and characters.';
    case 'forbidden':
      return 'This thread is read only.';
    case 'not_found':
      return 'This thread is gone. Start a new thread.';
    case 'unauthenticated':
      return 'Your session has ended. Sign in again.';
    default:
      return 'The message could not be sent. Try again.';
  }
}

/** Applies one frame to the live run. Unknown frames and bad fields change nothing. */
export function applyFrame(run: LiveRun, frame: SseFrame): LiveRun {
  const data = (typeof frame.data === 'object' && frame.data !== null ? frame.data : {}) as Record<
    string,
    unknown
  >;
  switch (frame.event) {
    case 'message':
      return typeof data.id === 'string' && data.role === 'user'
        ? { ...run, userMessageId: data.id }
        : run;
    case 'run':
      return typeof data.runId === 'string' ? { ...run, runId: data.runId } : run;
    case 'delta':
      return typeof data.text === 'string'
        ? { ...run, text: run.text + data.text, correcting: false }
        : run;
    case 'retract':
      // The text so far is wrong (number check): drop it; the regenerated text follows.
      return { ...run, text: '', correcting: true };
    case 'tool': {
      if (typeof data.callId !== 'string' || typeof data.summary !== 'string') return run;
      const callId = data.callId;
      const status =
        data.status === 'done' || data.status === 'error' ? data.status : ('started' as const);
      const next: LiveTool = { callId, summary: data.summary, status };
      const known = run.tools.some((tool) => tool.callId === callId);
      return {
        ...run,
        tools: known
          ? run.tools.map((tool) => (tool.callId === callId ? next : tool))
          : [...run.tools, next],
      };
    }
    case 'proposal':
      return { ...run, proposals: run.proposals + 1 };
    case 'notice': {
      if (typeof data.text !== 'string') return run;
      const href = typeof data.link === 'string' ? safePath(data.link) : undefined;
      const notice: LiveNotice = {
        text: data.text,
        ...(href === undefined
          ? {}
          : { link: { href, label: href === '/settings/models' ? 'Connect a model' : 'Open' } }),
      };
      return { ...run, notices: [...run.notices, notice] };
    }
    default:
      // `card` (charts) arrive with the reports task; nothing else is expected.
      return run;
  }
}

/**
 * Reads one Anson chat run (design 7.1, REQ-CHAT-01, REQ-CHAT-07): POSTs the message, folds the
 * frames into `live` and tells the page when it ended. The page's thread query is the source of
 * truth afterwards. Every frame is applied only while its run is still the current one: a newer
 * send, `detach()` (thread switch) and unmount abort the read and make a late frame a no-op.
 * A stream that ends without `done` is a lost connection, never an endless spinner.
 */
export function useRunStream(options: UseRunStreamOptions): RunStream {
  const [live, setLive] = useState<LiveRun | undefined>();
  const [problem, setProblem] = useState<string | undefined>();
  const active = useRef<{ controller: AbortController; token: number } | null>(null);
  const counter = useRef(0);
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  useEffect(
    () => () => {
      active.current?.controller.abort();
      active.current = null;
    },
    [],
  );

  const detach = useCallback(() => {
    active.current?.controller.abort();
    active.current = null;
    counter.current += 1;
    setLive(undefined);
    setProblem(undefined);
  }, []);

  const send = useCallback(
    async (conversationId: string, text: string, source: 'text' | 'voice' | 'cmdk' = 'text') => {
      active.current?.controller.abort();
      const controller = new AbortController();
      counter.current += 1;
      const token = counter.current;
      active.current = { controller, token };
      const current = (): boolean => active.current?.token === token && !controller.signal.aborted;
      setProblem(undefined);
      let started;
      try {
        started = await api.openStream(
          `${latest.current.base}/conversations/${conversationId}/messages`,
          { text, source },
          controller.signal,
        );
      } catch {
        return false; // aborted: a newer send, a thread switch or unmount owns the state now
      }
      if (!current()) return false;
      if (!started.ok) {
        active.current = null;
        setProblem(sendProblem(started.error));
        return false;
      }
      const response = started.value;
      let run: LiveRun = {
        conversationId,
        userText: text,
        text: '',
        correcting: false,
        tools: [],
        notices: [],
        proposals: 0,
        phase: 'running',
      };
      setLive(run);

      const read = async (): Promise<void> => {
        let status: RunStatus | undefined;
        let lost = false;
        try {
          for await (const frame of readSseFrames(response, controller.signal)) {
            if (!current()) return;
            if (frame.event === 'done') {
              const value = (frame.data as { status?: unknown } | null)?.status;
              status = RUN_STATUSES.includes(value as string) ? (value as RunStatus) : 'failed';
              break;
            }
            run = applyFrame(run, frame);
            setLive(run);
          }
        } catch {
          lost = true;
        }
        if (!current()) return;
        const end: RunEnd = {
          status: status ?? 'lost',
          noticed: run.notices.length > 0,
          ...(run.notices[0] ? { notice: run.notices[0].text } : {}),
        };
        if (status === undefined || lost) {
          setProblem(LOST_TEXT);
        } else if (!end.noticed && status in SILENT_STOP) {
          // The server always says why a run stopped; if the notice is missing, say it here.
          setProblem(SILENT_STOP[status as keyof typeof SILENT_STOP]);
        }
        run = { ...run, phase: 'settling' };
        setLive(run);
        let stored = false;
        try {
          stored = await latest.current.onEnd(end, conversationId);
        } catch {
          stored = false;
        }
        if (!current()) return;
        if (stored) setLive(undefined);
        else {
          setProblem(
            (existing) => existing ?? 'The saved answer could not be loaded. Reload the page.',
          );
          setLive({ ...run, phase: 'settling' });
        }
        active.current = null;
      };
      read().catch(() => undefined);
      return true;
    },
    [],
  );

  const stop = useCallback(async () => {
    const runId = live?.runId;
    if (runId === undefined) return;
    const result = await api.post(`${latest.current.base}/runs/${runId}/cancel`);
    if (!result.ok && result.error.code !== 'not_found') {
      setProblem('Could not stop Anson. Try again.');
    }
  }, [live?.runId]);

  return { live, running: live?.phase === 'running', problem, send, stop, detach };
}
