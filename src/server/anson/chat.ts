/**
 * The chat service (design 5.2, 7.1, 7.9; REQ-CHAT-01, -02, -06, -07, REQ-AUTO-10): personal
 * threads, the streamed message endpoint, cancel, and the replies that need no model.
 *
 * - **Privacy.** A person reads and writes only their own threads: another person's thread (and
 *   an Admin's, who is not its owner) is `not_found`, never `forbidden`. The board channel
 *   (`kind 'board'`) is readable by every member and writable by nobody here.
 * - **One run per thread.** A message is stored verbatim as the person typed it (pasted text counts
 *   as theirs, design 7.6), then a planner run answers it. The run is started with the thread's id
 *   and the stored row's id as its trigger ref: the loop builds `Actor.requestMessage` from that row
 *   alone (`requestMessageFromStoredUserMessage`), so no tool result, comment or item text can reach
 *   it. There is no way to start a request run without a thread (`chatTask` needs one).
 * - **The run belongs to the server.** Its events go to a buffer that the HTTP stream drains; a
 *   client that goes away detaches and the run goes on. The person's cancel (`cancelRun`), the
 *   overall wall-clock limit of one message (`messageTimeoutMs`, independent of provider heartbeats
 *   and of the per-call limit) and shutdown all end it through the run's abort signal. A stop keeps
 *   the text streamed so far (`run.ts` stores it as a `partial` assistant message) and a timeout
 *   adds a notice that says so. The final `done` event waits for that notice, never for the model's
 *   connection (`model-call.ts` acts on its own `done` at once).
 * - **Local replies.** A paused board and a missing planner model are answered with a notice and no
 *   model call; the notice of a missing model carries a link to Settings.
 * - **Provider errors.** The notices a run stores hold fixed words and counts only. An Admin also
 *   gets the redacted provider message and body prefix as a live notice (they may name the host and
 *   port); nobody else does, and nothing of it is stored or logged above `debug`.
 *
 * Nothing here logs a message, a prompt or a reply.
 */
import { commandError } from '../../shared/errors.js';
import type { CommandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Clock } from '../../shared/clock.js';
import { poolQueryable } from '../commands/context.js';
import type { Queryable } from '../commands/context.js';
import type { AnsonServices } from '../commands/anson-actor.js';
import type { Pool } from '../db/pool.js';
import {
  insertConversation,
  insertWizardConversation,
  setTitleIfEmpty,
} from '../db/conversations.js';
import type { Calibration } from '../providers/estimate.js';
import { formatDuration } from '../providers/errors.js';
import type { ModelError } from '../providers/errors.js';
import type { ModelClient } from '../providers/model-client.js';
import { redact } from '../security/redact.js';
import { createContextBuilder } from './context.js';
import { runTask, sharedCalibration } from './run.js';
import type { RunEvent, RunLogger, RunStatus } from './run-types.js';
import type { RunDeps } from './run-types.js';
import { appendMessage, closeRun, loadConversation } from './runs-repo.js';
import { describeError } from './safe-error.js';
import type { RunErrorInfo } from './safe-error.js';
import { loadRuleState } from './rules/load.js';
import { suggestedPrompts } from './suggested-prompts.js';
import type { SuggestedPrompt } from './suggested-prompts.js';
import { chatTask } from './tasks/chat.js';
import { countQuestions, interviewTask } from './tasks/interview.js';
import { poolTierResolver } from './tiers.js';
import type { TierResolver } from './tiers.js';
import {
  createAnsonToolAccess,
  createAnsonToolRegistry,
  createSubtaskHandlers,
} from './tools/index.js';
import { cutUnits } from './text-cut.js';

/** Longest message a person may send, in UTF-16 units. */
export const MAX_MESSAGE_LENGTH = 8_000;

/** Overall wall-clock limit of one streamed message (all its steps), 10 minutes. */
export const MESSAGE_TIMEOUT_MS = 600_000;

/** How long a cancel waits for the run to wind down before it answers. */
const CANCEL_WAIT_MS = 5_000;

/** Events kept for a client that has not attached yet (the answer never waits for it). */
const MAX_BUFFERED_EVENTS = 10_000;

const SETTINGS_MODELS = '/settings/models';

export const PAUSED_TEXT =
  'Anson is paused on this board, so no model was called. Resume Anson from the sidebar to chat.';
export const NO_MODEL_TEXT =
  'No model is connected yet, so Anson cannot answer. Connect one in Settings → Models.';
const START_FAILED_TEXT = 'The model provider could not be reached, so Anson did not start.';
const INTERNAL_TEXT = 'Anson hit an unexpected error and stopped.';

/** What the client receives: the run's events plus the few only a chat has (design 7.1). */
export type ChatStreamEvent =
  | Exclude<RunEvent, { type: 'notice' | 'message' | 'done' }>
  | { type: 'notice'; text: string; link?: string; admin?: true }
  | { type: 'message'; id: string; role?: 'user' }
  | { type: 'done'; status: RunStatus; local?: true }
  | { type: 'card'; chart: unknown }
  | { type: 'retract'; reason: 'number_check' };

/** The signed-in person a request is for. */
export interface ChatUser {
  userId: string;
  /** An instance Admin (sees the provider's own error text). */
  isAdmin: boolean;
}

/** The board a request is for, as `loadBoardContext` found it. */
export interface ChatBoard {
  id: string;
  key: string;
  archived: boolean;
  ansonPaused: boolean;
}

export interface ChatDeps {
  pool: Pool;
  clock: Clock;
  client: Pick<ModelClient, 'complete' | 'stream'>;
  /** Default: the tier tables read through the pool. */
  tiers?: TierResolver;
  /** Default: the process-wide instance (`sharedCalibration`). */
  calibration?: Calibration;
  /**
   * Which threads this service answers: personal `chat` threads (the default) or the `wizard`
   * conversation of the project interview (`wizard.ts`). A service never answers the other kind.
   */
  thread?: 'chat' | 'wizard';
  /** Overall limit of one message; default `MESSAGE_TIMEOUT_MS`. */
  messageTimeoutMs?: number;
  /** Limit of one model call; default the loop's own. */
  callTimeoutMs?: number;
  anson?: AnsonServices;
  logger?: RunLogger;
  logError?: (info: RunErrorInfo) => void;
}

export interface ConversationSummary {
  id: string;
  kind: 'chat' | 'wizard' | 'board';
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** One stored row, shaped for the client. Reasoning items are never sent. */
export interface ThreadMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  source: string;
  createdAt: string;
  runId: string | null;
  text?: string;
  /** The run stopped before this answer was finished. */
  partial?: true;
  link?: { href: string; label: string };
  toolCalls?: { callId: string; name: string; arguments: unknown }[];
  /** A tool line: a short sentence, with the stored result as its details. */
  tool?: { callId: string; name: string; status: string; line: string; detail: string };
}

export interface ConversationThread {
  conversation: ConversationSummary;
  messages: ThreadMessage[];
}

export interface PromptsAnswer {
  prompts: SuggestedPrompt[];
  /** A usable planner model is connected. */
  modelConnected: boolean;
  paused: boolean;
}

/** A started message: attach a sink to read its events; `finished` settles when the run is over. */
export interface ChatStream {
  /** Replays what happened so far, then forwards new events. Returns the detach function. */
  attach(sink: (event: ChatStreamEvent) => void): () => void;
  /** Never rejects. */
  finished: Promise<void>;
}

export interface ChatService {
  listConversations(
    board: ChatBoard,
    user: ChatUser,
    kind?: 'board',
  ): Promise<ConversationSummary[]>;
  createConversation(
    board: ChatBoard,
    user: ChatUser,
  ): Promise<Result<ConversationSummary, CommandError>>;
  getConversation(
    board: ChatBoard,
    user: ChatUser,
    conversationId: string,
  ): Promise<Result<ConversationThread, CommandError>>;
  sendMessage(
    board: ChatBoard,
    user: ChatUser,
    conversationId: string,
    input: { text: string; source: 'text' | 'voice' | 'cmdk' },
  ): Promise<Result<ChatStream, CommandError>>;
  cancelRun(
    board: ChatBoard,
    user: ChatUser,
    runId: string,
  ): Promise<Result<{ runId: string; status: string }, CommandError>>;
  prompts(board: ChatBoard): Promise<PromptsAnswer>;
  /** Stops every run in flight and waits for them to close their rows. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// The event buffer between a run and its (possibly absent) client.
// ---------------------------------------------------------------------------------------------

class Channel {
  private buffer: ChatStreamEvent[] = [];
  private sink: ((event: ChatStreamEvent) => void) | undefined;
  private detached = false;

  push(event: ChatStreamEvent): void {
    if (this.sink !== undefined) {
      try {
        this.sink(event);
      } catch {
        // A client that cannot take an event does not stop the run.
      }
    } else if (!this.detached && this.buffer.length < MAX_BUFFERED_EVENTS) {
      this.buffer.push(event);
    }
  }

  attach = (sink: (event: ChatStreamEvent) => void): (() => void) => {
    const pending = this.buffer;
    this.buffer = [];
    this.sink = sink;
    for (const event of pending) this.push(event);
    return () => {
      if (this.sink === sink) {
        this.sink = undefined;
        this.detached = true;
      }
    };
  };
}

interface LiveRun {
  controller: AbortController;
  userId: string;
  runId: string | undefined;
  timedOut: boolean;
  finished: Promise<void>;
}

// ---------------------------------------------------------------------------------------------
// Reading threads.
// ---------------------------------------------------------------------------------------------

interface ConversationRow {
  id: string;
  kind: ConversationSummary['kind'];
  title: string;
  user_id: string | null;
  archived: boolean;
  created_at: Date;
  updated_at: Date;
}

const summaryOf = (row: ConversationRow): ConversationSummary => ({
  id: row.id,
  kind: row.kind,
  title: row.title,
  createdAt: row.created_at.toISOString(),
  updatedAt: row.updated_at.toISOString(),
});

const CONVERSATION_COLUMNS = `c.id, c.kind, c.title, c.user_id, c.archived_at IS NOT NULL AS archived,
       c.created_at,
       COALESCE((SELECT max(m.created_at) FROM anson_messages m
                  WHERE m.board_id = c.board_id AND m.conversation_id = c.id), c.created_at) AS updated_at`;

/** The most rows of a thread one read returns (a thread holds one row per step and per tool call). */
const MAX_THREAD_ROWS = 5_000;
/** The longest stored tool result shown in a tool line's details. */
const MAX_DETAIL_UNITS = 4_000;

const TOOL_VERBS: Readonly<Record<string, string>> = {
  get: 'Checked',
  list: 'Listed',
  search: 'Searched',
  find: 'Searched',
  read: 'Read',
  check: 'Checked',
  draft: 'Drafted',
  extract: 'Extracted',
  write: 'Wrote',
  request: 'Asked for',
};

/** "get_burndown" becomes "Checked burndown"; a failed call says so. */
export function toolLine(name: string, status: string): string {
  const [verb, ...rest] = name.split('_');
  const noun = rest.join(' ');
  const line =
    verb !== undefined && Object.hasOwn(TOOL_VERBS, verb) && noun !== ''
      ? `${TOOL_VERBS[verb]} ${noun}`
      : `Used ${name.replaceAll('_', ' ')}`;
  return status === 'error' ? `${line} (failed)` : line;
}

interface MessageRow {
  id: string;
  seq: number;
  role: ThreadMessage['role'];
  source: string;
  content: unknown;
  run_id: string | null;
  created_at: Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Shapes one stored row for the client; reasoning items and unknown parts are left out. */
export function threadMessageOf(row: MessageRow): ThreadMessage {
  const message: ThreadMessage = {
    id: row.id,
    seq: row.seq,
    role: row.role,
    source: row.source,
    createdAt: row.created_at.toISOString(),
    runId: row.run_id,
  };
  const parts = Array.isArray(row.content) ? (row.content as unknown[]) : [row.content];
  const texts: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      texts.push(part.text);
      if (part.partial === true) message.partial = true;
    } else if (
      part.type === 'link' &&
      typeof part.href === 'string' &&
      typeof part.label === 'string'
    ) {
      message.link = { href: part.href, label: part.label };
    } else if (
      part.type === 'tool_call' &&
      typeof part.id === 'string' &&
      typeof part.name === 'string'
    ) {
      (message.toolCalls ??= []).push({
        callId: part.id,
        name: part.name,
        arguments: part.arguments,
      });
    } else if (
      part.type === 'tool_result' &&
      typeof part.callId === 'string' &&
      typeof part.content === 'string'
    ) {
      const name = typeof part.name === 'string' ? part.name : 'tool';
      const status = typeof part.status === 'string' ? part.status : 'done';
      message.tool = {
        callId: part.callId,
        name,
        status,
        line: toolLine(name, status),
        detail: cutUnits(part.content, MAX_DETAIL_UNITS),
      };
    }
  }
  if (texts.length > 0) message.text = texts.join('\n');
  return message;
}

const EMPTY_ROW = {
  id: '',
  seq: 0,
  role: 'assistant' as const,
  source: 'text',
  run_id: null,
  created_at: new Date(0),
};

/** A person's thread, or the board channel, as the person may see it; undefined otherwise. */
async function visibleConversation(
  db: Queryable,
  board: ChatBoard,
  user: ChatUser,
  conversationId: string,
): Promise<ConversationRow | undefined> {
  const rows = await db.query<ConversationRow>(
    `SELECT ${CONVERSATION_COLUMNS}
       FROM anson_conversations c WHERE c.board_id = $1 AND c.id = $2`,
    [board.id, conversationId],
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  // The board channel is for every member; any other thread only for its own person.
  return row.kind === 'board' || row.user_id === user.userId ? row : undefined;
}

const notFound = (what: string): CommandError => commandError('not_found', `${what} not found.`);

/**
 * The questions Anson asked in a thread so far: those of its stored replies (`countQuestions`). The
 * count comes from the stored text, so a client can neither lower it nor raise it.
 */
export async function questionsAsked(
  db: Queryable,
  boardId: string,
  userId: string,
): Promise<number> {
  // Every interview of the person on this board, archived ones too: a new thread gets no new cap.
  const rows = await db.query<{ content: unknown }>(
    `SELECT m.content FROM anson_messages m
       JOIN anson_conversations c ON c.board_id = m.board_id AND c.id = m.conversation_id
      WHERE m.board_id = $1 AND c.user_id = $2 AND c.kind = 'wizard' AND m.role = 'assistant'`,
    [boardId, userId],
  );
  let total = 0;
  for (const row of rows)
    total += countQuestions(threadMessageOf({ ...EMPTY_ROW, content: row.content }).text ?? '');
  return total;
}

function raceTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([promise.then(() => undefined), timeout]).finally(() => {
    clearTimeout(timer);
  });
}

// ---------------------------------------------------------------------------------------------
// The service.
// ---------------------------------------------------------------------------------------------

export function createChatService(deps: ChatDeps): ChatService {
  const { pool, clock } = deps;
  const threadKind = deps.thread ?? 'chat';
  const db = poolQueryable(pool);
  const tiers = deps.tiers ?? poolTierResolver(pool);
  const calibration = deps.calibration ?? sharedCalibration;
  const messageTimeoutMs = deps.messageTimeoutMs ?? MESSAGE_TIMEOUT_MS;
  // One registry for every chat run. The three sub-task tools that call a model need the loop's
  // client, tiers and calibration (without them they answer `not_available`).
  const registry = createAnsonToolRegistry(
    createSubtaskHandlers({
      client: deps.client,
      tiers,
      calibration,
      ...(deps.callTimeoutMs === undefined ? {} : { callTimeoutMs: deps.callTimeoutMs }),
      ...(deps.logger === undefined ? {} : { logger: deps.logger }),
      ...(deps.logError === undefined ? {} : { logError: deps.logError }),
    }),
  );
  const context = createContextBuilder({ pool, clock, calibration });
  /** Threads with a message in flight: a thread answers one message at a time. */
  const busy = new Set<string>();
  const live = new Map<string, LiveRun>();
  const starting = new Set<LiveRun>();
  let closing = false;

  const logError = (e: unknown): void => {
    try {
      deps.logError?.(describeError(e, ''));
    } catch {
      // A failing logger must not change what the person sees.
    }
  };

  /** Stores a notice in the thread; a failure is reported, never thrown (the notice is also sent). */
  async function storeNotice(
    board: ChatBoard,
    conversationId: string,
    text: string,
    link?: { href: string; label: string },
    runId: string | null = null,
  ): Promise<void> {
    const saved = await appendMessage(pool, {
      boardId: board.id,
      conversationId,
      role: 'notice',
      source: 'system',
      content: [
        { type: 'text', text },
        ...(link === undefined ? [] : [{ type: 'link' as const, ...link }]),
      ],
      runId,
      now: clock.now(),
    });
    if (!saved.ok) logError(new Error('A notice was not stored.'));
  }

  async function localReply(
    board: ChatBoard,
    conversationId: string,
    channel: Channel,
    kind: 'paused' | 'no_model',
  ): Promise<void> {
    const paused = kind === 'paused';
    const text = paused ? PAUSED_TEXT : NO_MODEL_TEXT;
    const link = paused ? undefined : { href: SETTINGS_MODELS, label: 'Settings → Models' };
    await storeNotice(board, conversationId, text, link);
    channel.push({ type: 'notice', text, ...(link === undefined ? {} : { link: link.href }) });
    channel.push({ type: 'done', status: paused ? 'paused' : 'failed', local: true });
  }

  /** The answer of one message: a local reply, or a run that streams to `channel`. */
  async function answer(
    board: ChatBoard,
    user: ChatUser,
    conversationId: string,
    messageId: string,
    channel: Channel,
    entry: LiveRun,
  ): Promise<void> {
    if (board.ansonPaused) return localReply(board, conversationId, channel, 'paused');
    if ((await tiers('planner')) === undefined) {
      return localReply(board, conversationId, channel, 'no_model');
    }
    let heldDone: RunStatus | undefined;
    const emit = (event: RunEvent): void => {
      if (event.type === 'run') {
        entry.runId = event.runId;
        live.set(event.runId, entry);
      }
      // `done` waits for the notice a timeout adds below, so the notice never follows it.
      if (event.type === 'done') heldDone = event.status;
      else channel.push(event);
    };
    const runDeps: RunDeps = {
      pool,
      clock,
      client: deps.client,
      tiers,
      tools: registry,
      // Built by task name, so `request_tools`, the auto-grant and the keyword pre-grants work.
      toolAccess: ({ task, requestText }) =>
        createAnsonToolAccess({
          task: task.name,
          ...(requestText === undefined ? {} : { requestText }),
        }),
      context,
      calibration,
      signal: entry.controller.signal,
      emit,
      ...(deps.callTimeoutMs === undefined ? {} : { callTimeoutMs: deps.callTimeoutMs }),
      ...(deps.anson === undefined ? {} : { anson: deps.anson }),
      ...(deps.logger === undefined ? {} : { logger: deps.logger }),
      ...(deps.logError === undefined ? {} : { logError: deps.logError }),
      ...(user.isAdmin
        ? {
            onModelError: (error: ModelError) => {
              channel.push({ type: 'notice', admin: true, text: adminDetail(error) });
            },
          }
        : {}),
    };
    const task =
      threadKind === 'wizard'
        ? interviewTask({
            boardKey: board.key,
            conversationId,
            messageId,
            asked: await questionsAsked(db, board.id, user.userId),
          })
        : chatTask({ boardKey: board.key, conversationId, messageId });
    const outcome = await runTask(task, runDeps);
    if (!outcome.ok) {
      // The run did not start (the board or thread changed, or the planner tier vanished).
      const text = outcome.error.code === 'provider_error' ? START_FAILED_TEXT : INTERNAL_TEXT;
      await storeNotice(board, conversationId, text);
      channel.push({ type: 'notice', text });
      channel.push({ type: 'done', status: 'failed' });
      return;
    }
    if (entry.timedOut && outcome.value.status === 'cancelled') {
      const text = `Anson took longer than ${formatDuration(messageTimeoutMs)} to answer, so it stopped. What it had already written is kept above.`;
      await storeNotice(board, conversationId, text, undefined, outcome.value.runId);
      channel.push({ type: 'notice', text });
    }
    channel.push({ type: 'done', status: heldDone ?? outcome.value.status });
  }

  return {
    async listConversations(board, user, kind) {
      if (kind === 'board') {
        const rows = await db.query<ConversationRow>(
          `SELECT ${CONVERSATION_COLUMNS} FROM anson_conversations c
            WHERE c.board_id = $1 AND c.kind = 'board' AND c.archived_at IS NULL`,
          [board.id],
        );
        return rows.map(summaryOf);
      }
      const rows = await db.query<ConversationRow>(
        `SELECT ${CONVERSATION_COLUMNS} FROM anson_conversations c
          WHERE c.board_id = $1 AND c.user_id = $2 AND c.kind = 'chat' AND c.archived_at IS NULL
          ORDER BY c.created_at DESC, c.id DESC LIMIT 100`,
        [board.id, user.userId],
      );
      return rows.map(summaryOf);
    },

    async createConversation(board, user) {
      if (board.archived) return err(commandError('invalid_state', 'This board is archived.'));
      if (threadKind === 'wizard') {
        // One live interview per person and board (a unique index): asking again, even at the
        // same moment, returns the one that is there.
        const live = await insertWizardConversation(pool, {
          boardId: board.id,
          userId: user.userId,
        });
        if (!live.ok) return live;
        const rows = await db.query<ConversationRow>(
          `SELECT ${CONVERSATION_COLUMNS} FROM anson_conversations c
            WHERE c.board_id = $1 AND c.id = $2`,
          [board.id, live.value.id],
        );
        const row = rows[0];
        return row === undefined
          ? err(commandError('internal', 'The conversation was not stored.'))
          : ok(summaryOf(row));
      }
      const made = await insertConversation(pool, {
        boardId: board.id,
        userId: user.userId,
        kind: threadKind,
      });
      if (!made.ok) return made;
      const now = made.value.createdAt.toISOString();
      return ok({ id: made.value.id, kind: threadKind, title: '', createdAt: now, updatedAt: now });
    },

    async getConversation(board, user, conversationId) {
      const row = await visibleConversation(db, board, user, conversationId);
      if (row === undefined) return err(notFound('Conversation'));
      const rows = await db.query<MessageRow>(
        `SELECT id, seq, role, source, content, run_id, created_at FROM anson_messages
          WHERE board_id = $1 AND conversation_id = $2 ORDER BY seq LIMIT $3`,
        [board.id, row.id, MAX_THREAD_ROWS],
      );
      return ok({ conversation: summaryOf(row), messages: rows.map(threadMessageOf) });
    },

    async sendMessage(board, user, conversationId, input) {
      if (closing) return err(commandError('invalid_state', 'Anson is shutting down.'));
      const conversation = await loadConversation(db, board.id, conversationId);
      // Ownership first: a non-owner always gets 404, busy or not.
      if (
        conversation === undefined ||
        (conversation.kind !== 'board' && conversation.userId !== user.userId)
      ) {
        return err(notFound('Conversation'));
      }
      if (conversation.kind === 'board') {
        return err(commandError('forbidden', 'The board channel is read-only.'));
      }
      // The two kinds never share a service: a chat message cannot start the interview's run (which
      // only proposes) and an interview message cannot start a chat run.
      if (conversation.kind !== threadKind) return err(notFound('Conversation'));
      // No await between this check and the add: two sends to one thread cannot both pass.
      const busyKey = `${board.id}:${conversationId}`;
      if (busy.has(busyKey)) {
        return err(
          commandError(
            'invalid_state',
            'Anson is still answering in this conversation. Wait for it to finish or stop it.',
          ),
        );
      }
      busy.add(busyKey);
      let handedOff = false;
      try {
        if (conversation.archived || board.archived) {
          return err(commandError('invalid_state', 'This conversation is archived.'));
        }
        // Stored as typed: pasted text is the person's own text (design 7.6).
        const stored = await appendMessage(pool, {
          boardId: board.id,
          conversationId,
          role: 'user',
          source: input.source,
          content: [{ type: 'text', text: input.text }],
          runId: null,
          now: clock.now(),
        });
        if (!stored.ok) return stored;
        await setTitleIfEmpty(pool, board.id, conversationId, titleOf(input.text));
        const channel = new Channel();
        channel.push({ type: 'message', id: stored.value.id, role: 'user' });
        const entry: LiveRun = {
          controller: new AbortController(),
          userId: user.userId,
          runId: undefined,
          timedOut: false,
          finished: Promise.resolve(),
        };
        // close() may have run during the awaits above: it either sees this entry or we refuse.
        if (closing) return err(commandError('invalid_state', 'Anson is shutting down.'));
        const timer = setTimeout(() => {
          entry.timedOut = true;
          entry.controller.abort();
        }, messageTimeoutMs);
        starting.add(entry);
        entry.finished = answer(board, user, conversationId, stored.value.id, channel, entry)
          .catch((e: unknown) => {
            // A bug: the person is told in words, the log gets a name and a code only.
            logError(e);
            channel.push({ type: 'notice', text: INTERNAL_TEXT });
            channel.push({ type: 'done', status: 'failed' });
          })
          .finally(() => {
            clearTimeout(timer);
            starting.delete(entry);
            if (entry.runId !== undefined) live.delete(entry.runId);
            busy.delete(busyKey);
          });
        handedOff = true;
        return ok({ attach: channel.attach, finished: entry.finished });
      } finally {
        if (!handedOff) busy.delete(busyKey);
      }
    },

    async cancelRun(board, user, runId) {
      const rows = await db.query<{ status: string; user_id: string | null; kind: string }>(
        `SELECT r.status, c.user_id, c.kind
           FROM anson_runs r
           LEFT JOIN anson_conversations c ON c.board_id = r.board_id AND c.id = r.conversation_id
          WHERE r.board_id = $1 AND r.id = $2`,
        [board.id, runId],
      );
      const row = rows[0];
      // Only the owner of the thread may stop its run; anyone else learns nothing about it.
      // A run of the other kind (a chat run on the wizard route, or the reverse) is nobody's here.
      if (row === undefined || row.user_id !== user.userId || row.kind !== threadKind) {
        return err(notFound('Run'));
      }
      if (row.status !== 'running') return ok({ runId, status: row.status });
      const entry = live.get(runId);
      if (entry === undefined) {
        // No process holds this run (a restart left it): close its row so the person is released.
        await closeRun(pool, {
          boardId: board.id,
          runId,
          status: 'cancelled',
          errorCode: 'shutdown',
          now: clock.now(),
        });
      } else {
        entry.controller.abort();
        await raceTimeout(entry.finished, CANCEL_WAIT_MS);
      }
      const after = await db.query<{ status: string }>(
        'SELECT status FROM anson_runs WHERE board_id = $1 AND id = $2',
        [board.id, runId],
      );
      return ok({ runId, status: after[0]?.status ?? 'cancelled' });
    },

    async prompts(board) {
      const state = await loadRuleState(pool, board.id);
      return {
        prompts: state === null ? [] : suggestedPrompts(state, clock.now()),
        modelConnected: (await tiers('planner')) !== undefined,
        paused: board.ansonPaused,
      };
    },

    async close() {
      closing = true;
      const runs = [...new Set([...live.values(), ...starting])];
      for (const run of runs) run.controller.abort();
      await Promise.allSettled(runs.map((run) => run.finished));
    },
  };
}

/** The first line of the first message, cut to a title. */
function titleOf(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0] ?? '';
  return cutUnits(line, 80);
}

/** What an Admin sees of a provider failure: code, message and body prefix, both redacted. */
function adminDetail(error: ModelError): string {
  const body = error.bodyPrefix === undefined ? '' : ` Response: ${redact(error.bodyPrefix)}`;
  return `Provider detail (only Admins see this): ${error.code}: ${redact(error.message)}${body}`;
}
