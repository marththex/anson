import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client.js';
import { readSseFrames } from '../../api/sse.js';
import { useAnnouncer } from '../../components/Announcer.js';
import type { CommandError } from '../../../shared/index.js';
import { AnsonOffNotice } from '../anson/AnsonOff.js';
import { StepHeading } from './WizardSteps.js';

/** `GET .../anson/wizard` (design 5.2; `anson/wizard.ts`). */
interface InterviewStatus {
  available: boolean;
  paused: boolean;
  conversationId: string | null;
  questions: { asked: number; left: number; max: number };
}

interface ThreadRow {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  runId: string | null;
  text?: string;
  partial?: true;
  link?: { href: string; label: string };
  tool?: { line: string };
}

interface ProposalRow {
  id: string;
  summary: string;
  runId: string | null;
}

type Load = 'loading' | 'error' | 'forbidden' | 'unavailable' | 'ready';

/** A same-site path from the server; anything else is not made a link. */
function safePath(href: string): string | undefined {
  return href.startsWith('/') && !href.startsWith('//') && !href.includes('\\') ? href : undefined;
}

function sendProblem(error: CommandError): string {
  switch (error.code) {
    case 'rate_limited':
      return error.retryAfterMs !== undefined
        ? `You are sending messages too fast. Try again in ${Math.max(1, Math.ceil(error.retryAfterMs / 1000))} seconds.`
        : 'You are sending messages too fast. Try again in a moment.';
    case 'invalid_state':
      return 'Anson cannot take this message right now. If it is still answering, wait for it or stop it.';
    case 'forbidden':
      return 'Only a board Owner can tell Anson about the project.';
    case 'not_found':
      return 'This interview is gone. Reload the page to start again.';
    case 'validation_failed':
      return 'That message cannot be sent. Check its length and characters.';
    default:
      return 'The message could not be sent. Try again.';
  }
}

interface Notice {
  text: string;
  href?: string | undefined;
  label?: string | undefined;
}

/**
 * Wizard step 5, "Tell Anson about the project" (REQ-DRAFT-05, REQ-ACC-09#3). A small interview
 * chat: Anson asks at most 8 questions, then drafts epics, stories and working agreements, which
 * arrive only as proposals (listed here, decided in Needs you). Replies arrive whole after the
 * `message` frame. The stream is aborted when the step goes away; the run itself carries on.
 */
export function StepInterview({
  boardKey,
  finishing,
  onFinish,
  onSkip,
}: {
  boardKey: string;
  finishing: boolean;
  onFinish: () => void;
  onSkip: () => void;
}): ReactNode {
  const base = `/api/boards/${encodeURIComponent(boardKey)}/anson/wizard`;
  const labelId = useId();
  const { announce } = useAnnouncer();
  const [attempt, setAttempt] = useState(0);
  const [load, setLoad] = useState<Load>('loading');
  const [status, setStatus] = useState<InterviewStatus | undefined>();
  const [conversationId, setConversationId] = useState<string | undefined>();
  const [rows, setRows] = useState<ThreadRow[]>([]);
  const [proposals, setProposals] = useState<ProposalRow[]>([]);
  const [draft, setDraft] = useState('');
  const [running, setRunning] = useState(false);
  const [runId, setRunId] = useState<string | undefined>();
  const [line, setLine] = useState<string | undefined>();
  const [notices, setNotices] = useState<Notice[]>([]);
  const [problem, setProblem] = useState<string | undefined>();
  const stream = useRef<AbortController | null>(null);
  const localId = useRef(0);

  // Leaving the step stops reading the stream (the run itself carries on, design 7.1).
  useEffect(
    () => () => {
      stream.current?.abort();
    },
    [],
  );

  const readThread = async (id: string, signal: AbortSignal): Promise<ThreadRow[] | undefined> => {
    const thread = await api.get<{ messages: ThreadRow[] }>(`${base}/conversations/${id}`, signal);
    return thread.ok ? thread.value.messages : undefined;
  };

  const readProposals = async (signal: AbortSignal): Promise<ProposalRow[] | undefined> => {
    const list = await api.get<{ items: ProposalRow[] }>(
      `/api/boards/${encodeURIComponent(boardKey)}/proposals?status=pending&limit=200`,
      signal,
    );
    return list.ok ? list.value.items : undefined;
  };

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const run = async (): Promise<void> => {
      const found = await api.get<InterviewStatus>(base, signal);
      if (signal.aborted) return;
      if (!found.ok) {
        setLoad(found.error.code === 'forbidden' ? 'forbidden' : 'error');
        return;
      }
      setStatus(found.value);
      if (!found.value.available) {
        setLoad('unavailable');
        return;
      }
      const made = await api.post<{ conversation: { id: string } }>(
        `${base}/conversation`,
        undefined,
        signal,
      );
      if (signal.aborted) return;
      if (!made.ok) {
        setLoad(made.error.code === 'forbidden' ? 'forbidden' : 'error');
        return;
      }
      const id = made.value.conversation.id;
      const [thread, pending] = await Promise.all([readThread(id, signal), readProposals(signal)]);
      if (signal.aborted) return;
      if (thread === undefined) {
        setLoad('error');
        return;
      }
      setConversationId(id);
      setRows(thread);
      setProposals(pending ?? []);
      setLoad('ready');
    };
    run().catch(() => {
      if (!signal.aborted) setLoad('error');
    });
    return () => controller.abort();
    // `base` follows `boardKey`; the readers only close over it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base, attempt]);

  const send = async (): Promise<void> => {
    const text = draft.trim();
    if (text === '' || running || conversationId === undefined) return;
    stream.current?.abort();
    const controller = new AbortController();
    stream.current = controller;
    const { signal } = controller;
    setRunning(true);
    setRunId(undefined);
    setLine(undefined);
    setNotices([]);
    setProblem(undefined);
    setDraft('');
    try {
      const started = await api.openStream(
        `${base}/conversations/${conversationId}/messages`,
        { text },
        signal,
      );
      if (signal.aborted) return;
      if (!started.ok) {
        setDraft(text); // nothing was sent: keep what the person typed
        setProblem(sendProblem(started.error));
        setRunning(false);
        return;
      }
      localId.current += 1;
      setRows((current) => [
        ...current,
        { id: `local-${localId.current}`, role: 'user', runId: null, text },
      ]);
      for await (const frame of readSseFrames(started.value, signal)) {
        if (signal.aborted) return;
        const data = (frame.data ?? {}) as Record<string, unknown>;
        if (frame.event === 'run' && typeof data.runId === 'string') setRunId(data.runId);
        else if (frame.event === 'tool' && typeof data.summary === 'string') setLine(data.summary);
        else if (frame.event === 'notice' && typeof data.text === 'string') {
          const text = data.text;
          const link = typeof data.link === 'string' ? safePath(data.link) : undefined;
          setNotices((current) => [
            ...current,
            { text, href: link, label: link === '/settings/models' ? 'Connect a model' : 'Open' },
          ]);
        }
      }
      if (signal.aborted) return;
      // Replies arrive whole: read the stored thread, the question count and the proposals.
      const [thread, found, pending] = await Promise.all([
        readThread(conversationId, signal),
        api.get<InterviewStatus>(base, signal),
        readProposals(signal),
      ]);
      if (signal.aborted) return;
      if (thread !== undefined) setRows(thread);
      if (found.ok) setStatus(found.value);
      if (pending !== undefined) setProposals(pending);
      announce('Anson answered');
    } catch {
      if (!signal.aborted)
        setProblem('The connection to Anson was lost. Reload the page to see the answer.');
    } finally {
      if (!signal.aborted) {
        setRunning(false);
        setRunId(undefined);
        setLine(undefined);
      }
    }
  };

  const stop = async (): Promise<void> => {
    if (runId === undefined) return;
    const result = await api.post(`${base}/runs/${runId}/cancel`);
    if (!result.ok && result.error.code !== 'not_found') {
      setProblem('Could not stop Anson. Try again.');
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  if (load !== 'ready') {
    return (
      <div>
        <StepHeading focusOnMount>Tell Anson about the project</StepHeading>
        {load === 'loading' ? <p role="status">Loading</p> : null}
        {load === 'error' ? (
          <p role="alert">
            The interview could not be loaded.{' '}
            <button
              type="button"
              onClick={() => {
                setLoad('loading');
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </button>
          </p>
        ) : null}
        {load === 'forbidden' ? (
          <p role="alert">Only a board Owner can tell Anson about the project.</p>
        ) : null}
        {load === 'unavailable' ? (
          <AnsonOffNotice>The interview needs a model. </AnsonOffNotice>
        ) : null}
        {load !== 'loading' ? (
          <p>
            <button type="button" onClick={onSkip} disabled={finishing}>
              Skip for now
            </button>
          </p>
        ) : null}
      </div>
    );
  }

  const runIds = new Set(rows.flatMap((row) => (row.runId === null ? [] : [row.runId])));
  const mine = proposals.filter((p) => p.runId !== null && runIds.has(p.runId));
  const questions = status?.questions;
  const paused = status?.paused === true;
  const visible = rows.filter((row) => row.role !== 'tool' || row.tool !== undefined);

  return (
    <div>
      <StepHeading focusOnMount>Tell Anson about the project</StepHeading>
      <p>
        Answer a few questions about the product, who it is for and the goals. Anson asks at most{' '}
        {questions?.max ?? 8} and then drafts epics, stories and working agreements. Everything it
        drafts here is a proposal: nothing is added to the board until you accept it.
      </p>
      {questions ? (
        <p role="status">
          Anson has asked {questions.asked} of {questions.max} questions ({questions.left} left).
        </p>
      ) : null}
      {paused ? (
        <p role="alert">
          Anson is paused on this board, so it will not answer. Resume it later, or skip this step.
        </p>
      ) : null}

      <div role="log" aria-live="off" aria-label="Conversation with Anson" className="chat-log">
        {visible.length === 0 ? <p>No messages yet. Say what you are building.</p> : null}
        <ul>
          {visible.map((row) => (
            <li key={row.id}>
              <strong>
                {row.role === 'user' ? 'You' : row.role === 'assistant' ? 'Anson' : 'Note'}:
              </strong>{' '}
              {row.role === 'tool' ? row.tool?.line : row.text}
              {row.partial ? ' (stopped early)' : ''}
              {row.link && safePath(row.link.href) ? (
                <>
                  {' '}
                  <Link to={row.link.href}>{row.link.label}</Link>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      </div>
      {running ? (
        <p role="status">{line ? `Anson is working: ${line}` : 'Anson is working'}</p>
      ) : null}
      {notices.map((notice, index) => (
        <p key={index} role="status">
          {notice.text}
          {notice.href ? (
            <>
              {' '}
              <Link to={notice.href}>{notice.label}</Link>
            </>
          ) : null}
        </p>
      ))}
      {problem ? <p role="alert">{problem}</p> : null}

      <p>
        <label htmlFor={labelId}>Your answer</label>
      </p>
      <textarea
        id={labelId}
        rows={4}
        maxLength={8000}
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        aria-describedby={`${labelId}-hint`}
      />
      <p id={`${labelId}-hint`}>Enter sends. Shift and Enter start a new line.</p>
      <p>
        <button
          type="button"
          onClick={() => void send()}
          disabled={running || paused || draft.trim() === ''}
        >
          Send
        </button>{' '}
        {running ? (
          <button type="button" onClick={() => void stop()} disabled={runId === undefined}>
            Stop
          </button>
        ) : null}
      </p>

      <h2>Proposed by Anson</h2>
      {mine.length === 0 ? (
        <p>Nothing proposed yet.</p>
      ) : (
        <>
          <ul aria-label="Proposals from this interview">
            {mine.map((proposal) => (
              <li key={proposal.id}>{proposal.summary}</li>
            ))}
          </ul>
          <p>
            {mine.length} {mine.length === 1 ? 'proposal waits' : 'proposals wait'} for you. Review
            and accept them in <Link to={`/b/${encodeURIComponent(boardKey)}`}>Needs you</Link> on
            the Home page; nothing changes until you do.
          </p>
        </>
      )}

      <p>
        <button
          type="button"
          onClick={rows.length === 0 ? onSkip : onFinish}
          disabled={finishing || running}
        >
          {rows.length === 0 ? 'Skip and finish' : 'Finish setup'}
        </button>
      </p>
    </div>
  );
}
