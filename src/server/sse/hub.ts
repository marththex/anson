import { PassThrough } from 'node:stream';
import type { Readable } from 'node:stream';
import type { Clock } from '../../shared/clock.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { loadBoardContext, poolQueryable } from '../commands/context.js';
import type { Pool } from '../db/pool.js';
import { redactError } from '../security/redact.js';

export const DEFAULT_PING_MS = 25_000;
export const DEFAULT_RECHECK_MS = 60_000;
/** Events replayed after `Last-Event-ID` before the server asks for a refetch (REQ-LIVE-02). */
export const REPLAY_LIMIT = 500;
/** A client that lets this many bytes pile up is cut off; it reconnects with `Last-Event-ID`. */
export const MAX_BUFFERED_BYTES = 1_048_576;
const RETRY_MS = 3000;

export interface SseHubOptions {
  pool: Pool;
  clock: Clock;
  /** Heartbeat comment interval. Default 25 s. Injectable for tests. */
  pingMs?: number;
  /** Session and membership re-check interval, the backstop for the control channel. Default 60 s. */
  recheckMs?: number;
  /** Bytes a stream may hold unread before it is cut off. Default 1 MiB. Injectable for tests. */
  maxBufferedBytes?: number;
  /** Receives a redacted one-line description of a problem (never a payload). */
  onProblem?: (message: string) => void;
}

export interface OpenStream {
  boardId: string;
  boardKey: string;
  userId: string;
  sessionId: string;
  /** From the `Last-Event-ID` header: replay the board's events with a greater id. */
  lastEventId?: number;
}

/** What a client may learn about an event: ids, counts and codes, never free text. */
export interface StreamEventData {
  id: number;
  type: string;
  entityType: string;
  entityId: string | null;
  itemId: string | null;
  entityVersion: number | null;
  actorType: string;
  actorId: string | null;
}

export interface SseHub {
  /** Registers a stream for the board and returns its body. Re-checks the session and membership
   * after registering (so a removal that committed in between is never missed), then replays. */
  open(params: OpenStream): Promise<Result<Readable>>;
  /** A parsed `anson_board` payload. */
  handleBoard(payload: unknown): void;
  /** A parsed `anson_control` payload: closes that user's streams at once. */
  handleControl(payload: unknown): void;
  /** Tells every stream to refetch (after the LISTEN connection was lost). */
  resyncAll(): void;
  /** Ends every stream and clears every timer (shutdown). */
  closeAll(): void;
  /** Number of open streams, of one board or in total. */
  streamCount(boardId?: string): number;
}

interface Frame {
  /** Event id; undefined for frames that are not stored (resync, retro). */
  id?: number;
  text: string;
}

interface Stream extends OpenStream {
  out: PassThrough;
  /** False while the replay runs: live frames wait in `buffer`. */
  live: boolean;
  buffer: Frame[];
  lastSentId: number;
  closed: boolean;
  checking: boolean;
  ping?: NodeJS.Timeout;
  recheck?: NodeJS.Timeout;
}

interface EventRow {
  id: string;
  type: string;
  entity_type: string;
  entity_id: string | null;
  item_id: string | null;
  entity_version: number | null;
  actor_type: string;
  actor_id: string | null;
}

/** Qualified by the alias `e`: `ORDER BY e.id` must sort the bigint, not the `id::text` output column. */
const EVENT_COLUMNS = `e.id::text AS id, e.type, e.entity_type, e.entity_id, e.item_id,
  e.entity_version, e.actor_type, e.actor_id`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function eventData(row: EventRow): StreamEventData {
  return {
    id: Number(row.id),
    type: row.type,
    entityType: row.entity_type,
    entityId: row.entity_id,
    itemId: row.item_id,
    entityVersion: row.entity_version,
    actorType: row.actor_type,
    actorId: row.actor_id,
  };
}

/** `id: n`, `event: board`, one `data:` line of JSON (never contains a newline). */
export function boardFrame(data: StreamEventData): Frame {
  return {
    id: data.id,
    text: `id: ${data.id}\nevent: board\ndata: ${JSON.stringify(data)}\n\n`,
  };
}

const RESYNC_FRAME: Frame = { text: 'event: resync\ndata: {}\n\n' };

function retroFrame(retroId: string): Frame {
  return { text: `event: retro\ndata: ${JSON.stringify({ retroId })}\n\n` };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * The board hub (design 4.5): `Map<boardId, Set<Stream>>`. A notification names an event; the hub
 * loads the row once and writes the same frame to every open stream of that board, so one board's
 * events never reach another board's streams.
 */
export function createSseHub(options: SseHubOptions): SseHub {
  const { pool, clock } = options;
  const pingMs = options.pingMs ?? DEFAULT_PING_MS;
  const recheckMs = options.recheckMs ?? DEFAULT_RECHECK_MS;
  const maxBuffered = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const byBoard = new Map<string, Set<Stream>>();
  /** Notifications are delivered one at a time, in arrival order. */
  let chain: Promise<void> = Promise.resolve();

  const problem = (what: string, error?: unknown): void => {
    options.onProblem?.(error === undefined ? what : `${what}: ${redactError(error)}`);
  };

  /** Ends the stream. `destroy` drops whatever is still queued (a client that stopped reading). */
  const close = (stream: Stream, destroy = false): void => {
    if (stream.closed) return;
    stream.closed = true;
    if (stream.ping !== undefined) clearInterval(stream.ping);
    if (stream.recheck !== undefined) clearInterval(stream.recheck);
    stream.buffer = [];
    const set = byBoard.get(stream.boardId);
    if (set !== undefined) {
      set.delete(stream);
      if (set.size === 0) byBoard.delete(stream.boardId);
    }
    if (stream.out.destroyed) return;
    if (destroy) stream.out.destroy();
    else stream.out.end();
  };

  const write = (stream: Stream, frame: Frame): void => {
    if (stream.closed) return;
    if (!stream.live) {
      stream.buffer.push(frame);
      return;
    }
    if (frame.id !== undefined) {
      if (frame.id <= stream.lastSentId) return;
      stream.lastSentId = frame.id;
    }
    stream.out.write(frame.text);
    if (stream.out.writableLength + stream.out.readableLength > maxBuffered) close(stream, true);
  };

  const streamsOf = (boardId: string): Stream[] => [...(byBoard.get(boardId) ?? [])];

  /** The session is live and the user may still read the board. */
  const stillAllowed = async (stream: Stream): Promise<boolean> => {
    const now = clock.now();
    const session = await pool.query<{ role: 'admin' | 'user' }>(
      `SELECT u.role
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.id = $1 AND u.id = $2
          AND s.revoked_at IS NULL AND s.expires_at > $3 AND s.idle_expires_at > $3
          AND u.is_active AND u.kind = 'human'`,
      [stream.sessionId, stream.userId, now],
    );
    const role = session.rows[0]?.role;
    if (role === undefined) return false;
    const context = await loadBoardContext(poolQueryable(pool), stream.boardKey, {
      kind: 'user',
      userId: stream.userId,
      isAdmin: role === 'admin',
    });
    return context.ok && context.value.id === stream.boardId;
  };

  const recheck = async (stream: Stream): Promise<void> => {
    if (stream.closed || stream.checking) return;
    stream.checking = true;
    try {
      const allowed = await stillAllowed(stream);
      if (!allowed) close(stream);
    } catch (e) {
      // The re-check is a backstop: a database hiccup must not cut healthy streams.
      problem('stream re-check failed', e);
    } finally {
      stream.checking = false;
    }
  };

  const loadEvent = async (boardId: string, eventId: number): Promise<EventRow | undefined> => {
    const { rows } = await pool.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.id = $1 AND e.board_id = $2`,
      [eventId, boardId],
    );
    return rows[0];
  };

  const deliver = async (boardId: string, eventId: number | undefined, retroId?: string) => {
    if (!byBoard.has(boardId)) return;
    let frame: Frame;
    if (eventId !== undefined) {
      try {
        const row = await loadEvent(boardId, eventId);
        frame = row === undefined ? RESYNC_FRAME : boardFrame(eventData(row));
      } catch (e) {
        problem('event load failed', e);
        frame = RESYNC_FRAME;
      }
    } else if (retroId !== undefined) {
      frame = retroFrame(retroId);
    } else {
      return;
    }
    for (const stream of streamsOf(boardId)) write(stream, frame);
  };

  /** The board's newest event id, 0 when it has none. */
  const newestEventId = async (boardId: string): Promise<number> => {
    const { rows } = await pool.query<{ id: string | null }>(
      'SELECT max(id)::text AS id FROM events WHERE board_id = $1',
      [boardId],
    );
    return Number(rows[0]?.id ?? 0);
  };

  /** A resync that also moves the client's last event id to `id` (the board's newest). */
  const sendResync = (stream: Stream, id: number): void => {
    stream.out.write(`id: ${id}\nevent: resync\ndata: {}\n\n`);
    stream.lastSentId = id;
  };

  /**
   * Sends what the client missed after `after`. `lastSentId` is only ever set to an id that
   * really exists on this board (or to `after` when that is not above the newest), so a stale or
   * made-up Last-Event-ID can never make the dedupe drop live frames.
   */
  const replay = async (stream: Stream, after: number): Promise<void> => {
    const { rows } = await pool.query<EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM events e WHERE e.board_id = $1 AND e.id > $2
        ORDER BY e.id LIMIT $3`,
      [stream.boardId, after, REPLAY_LIMIT + 1],
    );
    if (rows.length > REPLAY_LIMIT) {
      // Too far behind: the client refetches. The frame carries the board's newest event id, so
      // the client's next reconnect resumes from there instead of asking for a resync again.
      sendResync(stream, await newestEventId(stream.boardId));
      return;
    }
    if (rows.length === 0) {
      const newest = await newestEventId(stream.boardId);
      // Newer than anything this board has (a restored database, a made-up id): refetch, and
      // restart the client's last event id from the board's real newest one (0 when it has none).
      if (after > newest) sendResync(stream, newest);
      else stream.lastSentId = after;
      return;
    }
    stream.lastSentId = after;
    for (const row of rows) {
      const frame = boardFrame(eventData(row));
      stream.out.write(frame.text);
      stream.lastSentId = Math.max(stream.lastSentId, frame.id ?? 0);
    }
  };

  return {
    async open(params) {
      const out = new PassThrough();
      const stream: Stream = {
        ...params,
        out,
        live: false,
        buffer: [],
        lastSentId: 0,
        closed: false,
        checking: false,
      };
      // Registered before the re-check and the replay: nothing committed from now on is missed.
      let set = byBoard.get(stream.boardId);
      if (set === undefined) {
        set = new Set();
        byBoard.set(stream.boardId, set);
      }
      set.add(stream);
      out.on('close', () => close(stream));
      out.on('error', () => close(stream));
      try {
        if (!(await stillAllowed(stream))) {
          close(stream);
          return err(commandError('not_found', 'Board not found.'));
        }
        out.write(`retry: ${RETRY_MS}\n\n`);
        if (params.lastEventId !== undefined) await replay(stream, params.lastEventId);
      } catch (e) {
        close(stream);
        throw e;
      }
      if (stream.closed) return err(commandError('not_found', 'Board not found.'));
      stream.live = true;
      const waiting = stream.buffer;
      stream.buffer = [];
      for (const frame of waiting) write(stream, frame);
      stream.ping = setInterval(() => {
        if (!stream.closed) out.write(': ping\n\n');
      }, pingMs);
      stream.ping.unref();
      stream.recheck = setInterval(() => void recheck(stream), recheckMs);
      stream.recheck.unref();
      return ok(out);
    },

    handleBoard(payload) {
      const body = asRecord(payload);
      const boardId = body?.['boardId'];
      if (typeof boardId !== 'string' || !UUID.test(boardId) || !byBoard.has(boardId)) return;
      const eventId = body?.['eventId'];
      const retroId = body?.['retroId'];
      const id = typeof eventId === 'number' && Number.isSafeInteger(eventId) ? eventId : undefined;
      const retro = typeof retroId === 'string' && UUID.test(retroId) ? retroId : undefined;
      if (id === undefined && retro === undefined) return;
      chain = chain.then(() => deliver(boardId, id, retro)).catch(() => undefined);
    },

    handleControl(payload) {
      const body = asRecord(payload);
      const userId = body?.['userId'];
      if (typeof userId !== 'string') return;
      const boardId = body?.['boardId'];
      const only = typeof boardId === 'string' ? boardId : undefined;
      const boards = only === undefined ? [...byBoard.keys()] : [only];
      for (const id of boards) {
        for (const stream of streamsOf(id)) {
          if (stream.userId === userId) close(stream);
        }
      }
    },

    resyncAll() {
      for (const set of [...byBoard.values()]) {
        for (const stream of [...set]) write(stream, RESYNC_FRAME);
      }
    },

    closeAll() {
      for (const set of [...byBoard.values()]) {
        for (const stream of [...set]) close(stream);
      }
    },

    streamCount(boardId) {
      if (boardId !== undefined) return byBoard.get(boardId)?.size ?? 0;
      let total = 0;
      for (const set of byBoard.values()) total += set.size;
      return total;
    },
  };
}
