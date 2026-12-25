/**
 * The `ToolResultLog` of a run (design 7.8): every tool result the model was sent, in order, as the
 * model saw it (capped, with text written by people wrapped in `<untrusted>`). The number check of
 * a final reply (design 10.11, P4) reads its numbers from here, and tests read it to see what a run
 * returned. Nothing here is logged: results can hold board text, so they stay in memory, and the log
 * must not be persisted as it is.
 *
 * Two kinds of entry are not "exactly what the model saw":
 * - A tool whose text must not be kept (`get_retro`: retro text, design 7.4) is stored as
 *   `{"redacted":"retro"}` with `redacted: true`. It holds no numbers a check could use.
 * - A result cut by the token cap is a stub `{"truncated":true,"hint":...,"head":"..."}` where
 *   `head` is the start of the real JSON as one escaped string. `values()` returns the stub, so a
 *   number check must read the numbers of `truncatedHeads()` too, or treat the entry as unverifiable.
 */

/** The tools whose results are never kept in the log, and what is kept in their place. */
export const REDACTED_TOOLS: Readonly<Record<string, string>> = {
  get_retro: '{"redacted":"retro"}',
};

/** One result of one call. */
export interface ToolResultEntry {
  /** 1-based position in the run. */
  seq: number;
  callId: string;
  name: string;
  status: 'done' | 'error';
  /** The text sent back to the model, or the placeholder of a redacted tool. */
  content: string;
  /** The result was cut (rows or tokens) before it was sent. */
  truncated: boolean;
  /** `content` is the placeholder of a tool whose results are not kept (`REDACTED_TOOLS`). */
  redacted?: true;
}

/** A run makes at most `maxSteps × MAX_CALLS_PER_STEP` calls; this bound only stops a bug. */
export const MAX_LOGGED_RESULTS = 2_000;

export class ToolResultLog {
  private readonly list: ToolResultEntry[] = [];
  private lost = 0;

  /**
   * Records one result. Past `MAX_LOGGED_RESULTS` entries are counted in `dropped`, not kept. The
   * text of a redacted tool is replaced here, whoever calls.
   */
  record(entry: Omit<ToolResultEntry, 'seq' | 'redacted'>): void {
    if (this.list.length >= MAX_LOGGED_RESULTS) {
      this.lost++;
      return;
    }
    const seq = this.list.length + 1;
    const placeholder = Object.hasOwn(REDACTED_TOOLS, entry.name)
      ? REDACTED_TOOLS[entry.name]
      : undefined;
    this.list.push(
      placeholder === undefined
        ? { ...entry, seq }
        : { ...entry, content: placeholder, seq, redacted: true },
    );
  }

  entries(): readonly ToolResultEntry[] {
    return this.list;
  }

  /** Results that were not kept because the log was full (a number check must then not pass). */
  get dropped(): number {
    return this.lost;
  }

  /**
   * The parsed JSON of every result that succeeded and is valid JSON, in order: the values a number
   * check collects its numbers from. A result that is not JSON is left out. A result cut by the token
   * cap is a stub: read the numbers of its `head` with `truncatedHeads()`.
   */
  values(): unknown[] {
    const out: unknown[] = [];
    for (const entry of this.list) {
      if (entry.status !== 'done' || entry.redacted === true) continue;
      try {
        out.push(JSON.parse(entry.content) as unknown);
      } catch {
        // Not JSON: nothing to read numbers from.
      }
    }
    return out;
  }

  /**
   * The `head` text of every successful result that the token cap cut: the start of the real JSON,
   * numbers included, which `values()` only has inside one string. A number found here is a number
   * the model saw; a number missing from every value and every head was not in any result.
   */
  truncatedHeads(): string[] {
    const out: string[] = [];
    for (const value of this.values()) {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) continue;
      const stub = value as { truncated?: unknown; head?: unknown };
      if (stub.truncated === true && typeof stub.head === 'string') out.push(stub.head);
    }
    return out;
  }
}
