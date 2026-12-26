import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { getJson } from '../../api/query.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { AnsonOffNotice, useAnsonPrompts } from '../anson/AnsonOff.js';
import type { SuggestedPrompt } from '../anson/AnsonOff.js';
import { queryKeys } from '../live/queryKeys.js';
import { readAskAnson } from '../palette/events.js';
import { useAnsonStatus } from './AnsonStatus.js';
import { ChatComposer } from './ChatComposer.js';
import { buildEntries } from './chatEntries.js';
import { ChatLog } from './ChatLog.js';
import type { ConversationSummary, ConversationThread } from './chatTypes.js';
import { useRunStream } from './useRunStream.js';
import type { RunEnd } from './useRunStream.js';

const NEW_THREAD = 'new';

function threadTitle(thread: ConversationSummary): string {
  const date = new Date(thread.updatedAt);
  const when = Number.isNaN(date.getTime()) ? '' : ` (${date.toLocaleDateString()})`;
  return `${thread.title === '' ? 'Untitled thread' : thread.title}${when}`;
}

/**
 * Home's center (design 16.3; REQ-CHAT-01, 02, 05, 06, 07): the person's threads, the chat log,
 * suggested prompts and the input. Each thread is its own context on the server, so a new thread
 * starts empty while every thread stays readable here. The stored thread is the source of truth:
 * the stream only shows the run while it is in flight, then the thread is read again.
 */
export function ChatPane({ boardKey }: { boardKey: string }): ReactNode {
  const base = `/api/boards/${encodeURIComponent(boardKey)}/anson`;
  const queryClient = useQueryClient();
  const { announce, alert } = useAnnouncer();
  const threadSelectId = useId();
  const [selected, setSelected] = useState<string | undefined>();
  const [draft, setDraft] = useState('');
  const [localProblem, setLocalProblem] = useState<string | undefined>();
  const opening = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const listKey = [...queryKeys.anson(boardKey), 'conversations'] as const;
  const threadKey = (id: string) => [...queryKeys.anson(boardKey), 'thread', id] as const;

  const list = useQuery({
    queryKey: listKey,
    queryFn: getJson<{ items: ConversationSummary[] }>(`${base}/conversations`),
    retry: false,
  });
  const threads = useMemo(
    () =>
      (list.data?.items ?? [])
        .filter((thread) => thread.kind === 'chat')
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [list.data],
  );
  const activeId = selected === NEW_THREAD ? undefined : (selected ?? threads[0]?.id);

  const thread = useQuery({
    queryKey: threadKey(activeId ?? ''),
    queryFn: getJson<ConversationThread>(`${base}/conversations/${activeId ?? ''}`),
    enabled: activeId !== undefined,
    retry: false,
  });

  const promptsView = useAnsonPrompts(boardKey);
  const status = useAnsonStatus(boardKey);
  const off = promptsView?.modelConnected === false;
  const paused = status?.paused ?? promptsView?.paused ?? false;

  const stream = useRunStream({
    base,
    onEnd: async (end: RunEnd, conversationId: string) => {
      const key = threadKey(conversationId);
      await queryClient.refetchQueries({ queryKey: key, exact: true });
      const stored = queryClient.getQueryState(key)?.status === 'success';
      // Titles, order and the budget meter moved with the run.
      void queryClient.invalidateQueries({ queryKey: listKey });
      void queryClient.invalidateQueries({ queryKey: [...queryKeys.anson(boardKey), 'status'] });
      if (end.status === 'succeeded') announce('Anson answered');
      else if (end.status !== 'cancelled') alert(end.notice ?? 'Anson could not answer.');
      return stored;
    },
  });
  const { detach } = stream;

  const live = stream.live?.conversationId === activeId ? stream.live : undefined;
  const entries = useMemo(
    () => buildEntries(thread.data?.messages ?? [], live),
    [thread.data, live],
  );

  const sendText = async (raw: string): Promise<void> => {
    const text = raw.trim();
    // Wait for the thread list: with threads on file, a send belongs to the newest one.
    if (text === '' || off || stream.running || opening.current) return;
    if (list.isPending && selected === undefined) return;
    opening.current = true;
    setLocalProblem(undefined);
    setDraft('');
    try {
      let id = activeId;
      if (id === undefined) {
        const made = await api.post<{ conversation: ConversationSummary }>(`${base}/conversations`);
        if (!mounted.current) return;
        if (!made.ok) {
          setLocalProblem('A new thread could not be started. Try again.');
          setDraft(text);
          return;
        }
        id = made.value.conversation.id;
        setSelected(id);
        void queryClient.invalidateQueries({ queryKey: listKey });
      }
      const started = await stream.send(id, text);
      if (!started && mounted.current) setDraft((current) => (current === '' ? text : current));
    } finally {
      opening.current = false;
    }
  };

  // ⌘K "Ask Anson" leaves the text in the location state. Take it at once and clear the state (so
  // Back or a reload never resends it), then send it when the threads and the model status are
  // known and no run is going. A draft already in the composer is kept.
  const location = useLocation();
  const navigate = useNavigate();
  const queued = readAskAnson(location.state);
  const pendingAsk = useRef<{ text: string; id: number } | undefined>(undefined);
  const handled = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (queued !== undefined && handled.current !== queued.id) {
      pendingAsk.current = queued;
      void navigate(location.pathname + location.search, { replace: true, state: null });
    }
    const take = pendingAsk.current;
    if (take === undefined || list.isPending || promptsView === undefined || stream.running) return;
    pendingAsk.current = undefined;
    handled.current = take.id;
    // With no model (the palette does not offer it then) the request is dropped.
    if (off) return;
    const keep = draft;
    queueMicrotask(() => {
      void sendText(take.text);
      if (keep !== '') setDraft(keep);
    });
    // sendText closes over the latest render; the id guards make this run once per request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued?.id, list.isPending, promptsView, stream.running]);

  const chooseThread = (id: string): void => {
    detach();
    setLocalProblem(undefined);
    setSelected(id);
  };

  const problem = stream.problem ?? localProblem;
  const promptList: SuggestedPrompt[] = promptsView?.prompts.slice(0, 4) ?? [];

  return (
    <div className="chat-pane">
      <div className="chat-threads">
        <label htmlFor={threadSelectId}>Thread</label>
        <select
          id={threadSelectId}
          value={activeId ?? ''}
          disabled={threads.length === 0 && activeId === undefined}
          onChange={(event) => chooseThread(event.target.value)}
        >
          {activeId === undefined ? <option value="">New thread</option> : null}
          {threads.map((item) => (
            <option key={item.id} value={item.id}>
              {threadTitle(item)}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => {
            detach();
            setLocalProblem(undefined);
            setSelected(NEW_THREAD);
          }}
          disabled={activeId === undefined}
        >
          New thread
        </button>
      </div>

      {off ? (
        <AnsonOffNotice>Chat, suggested prompts and voice input are off. </AnsonOffNotice>
      ) : null}
      {paused && !off ? (
        <p className="chat-banner" role="status">
          Anson is paused on this board. Messages get no answer and make no changes until a Member
          resumes it in the sidebar.
        </p>
      ) : null}
      {list.isError ? (
        <p role="alert">
          Your threads could not be loaded.{' '}
          <button type="button" onClick={() => void list.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {thread.isError ? (
        <p role="alert">
          This thread could not be loaded.{' '}
          <button type="button" onClick={() => void thread.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {thread.isPending && activeId !== undefined && !thread.isError ? (
        <p role="status">Loading the conversation</p>
      ) : null}

      <ChatLog
        entries={entries}
        empty={
          <p>
            {activeId === undefined
              ? 'This thread is new: Anson starts with no earlier context. Say what you need.'
              : 'No messages yet.'}
          </p>
        }
      />
      {stream.running ? (
        <p role="status" className="chat-working">
          Anson is working
        </p>
      ) : null}
      {problem ? (
        <p role="alert" className="chat-problem">
          {problem}
        </p>
      ) : null}

      <ChatComposer
        draft={draft}
        onDraft={setDraft}
        onSend={() => void sendText(draft)}
        onStop={() => void stream.stop()}
        stoppable={stream.live?.runId !== undefined}
        running={stream.running}
        off={off}
        prompts={promptList}
        inputRef={inputRef}
        waiting={list.isPending && selected === undefined}
        promptsDisabled={paused || stream.running}
        onPrompt={(prompt) => {
          setDraft(prompt.text);
          void sendText(prompt.text);
        }}
      />
    </div>
  );
}
