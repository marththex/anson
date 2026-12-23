import pg from 'pg';
import { registerUrlPassword } from '../db/pool.js';
import { BOARD_CHANNEL, CONTROL_CHANNEL } from '../commands/events.js';
import { redactError } from '../security/redact.js';

export interface BridgeOptions {
  /** The runtime (`anson_app`) connection URL. */
  url: string;
  /** A notification on `anson_board` (payload already parsed from JSON). */
  onBoard: (payload: unknown) => void;
  /** A notification on `anson_control`. */
  onControl: (payload: unknown) => void;
  /** Called after every connection that follows a loss (and after a first connect that needed
   * retries): notifications may have been missed, so every stream must resync. */
  onResync: () => void;
  /** First retry delay. Default 250 ms; doubles up to `maxBackoffMs`. */
  initialBackoffMs?: number;
  /** Longest retry delay. Default 10 s. */
  maxBackoffMs?: number;
  /** The backoff goes back to its first value only after a connection has stayed up this long
   * (default 5 s), so a server that accepts and drops at once is not retried every 250 ms. */
  stableAfterMs?: number;
  /** Receives a redacted one-line description of a connection problem (never a payload). */
  onProblem?: (message: string) => void;
}

export interface Bridge {
  /** Connects and LISTENs. Resolves after the first attempt: a failed attempt is retried in the
   * background, so a database that is briefly away never stops the server from starting. */
  start(): Promise<void>;
  /** Stops reconnecting and closes the connection. Safe to call twice. */
  stop(): Promise<void>;
  /** True while the LISTEN connection is up. */
  isConnected(): boolean;
}

const DEFAULT_INITIAL_BACKOFF_MS = 250;
const DEFAULT_MAX_BACKOFF_MS = 10_000;
const CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_STABLE_MS = 5000;
/** Names the LISTEN connection in `pg_stat_activity` (and lets a test find it). */
export const BRIDGE_APPLICATION_NAME = 'anson-sse-bridge';

function parsePayload(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/** Ends a client we no longer need without waiting: `end()` on a connection that failed or was
 * destroyed mid-connect can stay pending forever. */
function closeQuietly(c: pg.Client): void {
  c.end().catch(() => undefined);
}

/**
 * The one dedicated LISTEN connection (design 4.5): a plain `pg.Client` as `anson_app`, never a
 * pooled one, listening on `anson_board` and `anson_control`. When it drops it reconnects with
 * exponential backoff, and each reconnect calls `onResync`, because notifications sent while it
 * was away are gone (the streams tell their clients to refetch).
 */
export function createBridge(options: BridgeOptions): Bridge {
  registerUrlPassword(options.url);
  const initialBackoff = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
  const maxBackoff = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  let client: pg.Client | undefined;
  let timer: NodeJS.Timeout | undefined;
  let backoff = initialBackoff;
  let stopped = false;
  let started = false;
  /** Something may have been missed: the next successful connect must resync. */
  let gap = false;
  let connecting: Promise<void> | undefined;
  /** The client being connected right now, so `stop()` can abort it. */
  let pending: pg.Client | undefined;
  let stableTimer: NodeJS.Timeout | undefined;
  const stableAfter = options.stableAfterMs ?? DEFAULT_STABLE_MS;

  const problem = (what: string, error?: unknown): void => {
    options.onProblem?.(error === undefined ? what : `${what}: ${redactError(error)}`);
  };

  const scheduleReconnect = (): void => {
    if (stopped || timer !== undefined) return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, maxBackoff);
    timer = setTimeout(() => {
      timer = undefined;
      void connect();
    }, delay);
  };

  const lost = (lostClient: pg.Client, error?: unknown): void => {
    if (client !== lostClient) return; // already handled
    client = undefined;
    if (stableTimer !== undefined) clearTimeout(stableTimer);
    stableTimer = undefined;
    gap = true;
    lostClient.removeAllListeners();
    // A late error on a dead client must not crash the process.
    lostClient.on('error', () => undefined);
    lostClient.end().catch(() => undefined);
    if (stopped) return;
    problem('LISTEN connection lost', error);
    scheduleReconnect();
  };

  const attempt = async (): Promise<void> => {
    if (stopped) return;
    const next = new pg.Client({
      connectionString: options.url,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      keepAlive: true,
      application_name: BRIDGE_APPLICATION_NAME,
    });
    next.on('error', (e: unknown) => lost(next, e));
    next.on('end', () => lost(next));
    next.on('notification', (message) => {
      const payload = parsePayload(message.payload);
      if (payload === undefined) return;
      try {
        if (message.channel === BOARD_CHANNEL) options.onBoard(payload);
        else if (message.channel === CONTROL_CHANNEL) options.onControl(payload);
      } catch (e) {
        problem('notification handler failed', e);
      }
    });
    pending = next;
    try {
      await next.connect();
      await next.query(`LISTEN ${BOARD_CHANNEL}`);
      await next.query(`LISTEN ${CONTROL_CHANNEL}`);
    } catch (e) {
      pending = undefined;
      if (stopped) {
        next.removeAllListeners();
        next.on('error', () => undefined);
        closeQuietly(next);
        return;
      }
      next.removeAllListeners();
      next.on('error', () => undefined);
      closeQuietly(next);
      gap = gap || started;
      problem('LISTEN connect failed', e);
      scheduleReconnect();
      return;
    }
    pending = undefined;
    if (stopped) {
      next.removeAllListeners();
      next.on('error', () => undefined);
      closeQuietly(next);
      return;
    }
    client = next;
    stableTimer = setTimeout(() => {
      stableTimer = undefined;
      backoff = initialBackoff;
    }, stableAfter);
    stableTimer.unref();
    if (gap) {
      gap = false;
      try {
        options.onResync();
      } catch (e) {
        problem('resync handler failed', e);
      }
    }
  };

  const connect = (): Promise<void> => {
    connecting ??= attempt().finally(() => {
      connecting = undefined;
    });
    return connecting;
  };

  return {
    async start() {
      if (started) return;
      started = true;
      // The very first failure is a gap too: streams opened before the first connect missed
      // whatever was sent meanwhile. `gap` is set by the failed attempt (`started` is true).
      await connect();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (stableTimer !== undefined) clearTimeout(stableTimer);
      stableTimer = undefined;
      // Abort a connect that is still waiting (an unreachable database) instead of awaiting it.
      if (pending !== undefined) {
        pending.on('error', () => undefined);
        // `end()` does not interrupt a connect in progress; closing its socket does.
        const socket = (pending as unknown as { connection?: { stream?: { destroy(): void } } })
          .connection?.stream;
        socket?.destroy();
      }
      await connecting?.catch(() => undefined);
      const current = client;
      client = undefined;
      if (current !== undefined) {
        current.removeAllListeners();
        current.on('error', () => undefined);
        await current.end().catch(() => undefined);
      }
    },
    isConnected: () => client !== undefined,
  };
}
