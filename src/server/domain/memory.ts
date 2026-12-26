import type { MemoryKindName, MemorySource } from '../../shared/commands/memory.js';
import { MEMORY_MAX_ACTIVE } from '../../shared/commands/memory.js';
import type { Queryable } from '../commands/context.js';
import { roleAtLeast } from '../commands/permissions.js';
import type { BoardRoleName } from '../commands/types.js';
import { escapeTags } from './escape-tags.js';

/**
 * The read side of Anson memory (design 5.2, REQ-TOOL-09#4): the board's active entries, oldest
 * first. The only reader of `anson_memory` text outside the commands. The team-notes block of the
 * prompt (design 7.5, P3-21) is a data section built from this list and never part of the system
 * instructions.
 */

export interface MemoryEntryView {
  id: string;
  kind: MemoryKindName;
  text: string;
  source: MemorySource;
  /** The person who approved it (Anson's entries only); null for a person's own entry. */
  approvedBy: { id: string; displayName: string } | null;
  /** The run that proposed it (Anson's entries only). */
  sourceRunId: string | null;
  createdAt: string;
  version: number;
}

export interface MemoryList {
  items: MemoryEntryView[];
  /** The most active entries a board can hold. */
  limit: number;
}

interface MemorySqlRow {
  id: string;
  kind: MemoryKindName;
  text: string;
  source: MemorySource;
  approved_by: string | null;
  approver_name: string | null;
  source_run_id: string | null;
  created_at: Date;
  version: number;
}

/** The active entries of one board (a forgotten one is not listed), oldest first. */
export async function listMemory(db: Queryable, boardId: string): Promise<MemoryList> {
  const rows = await db.query<MemorySqlRow>(
    `SELECT m.id, m.kind, m.text, m.source, m.approved_by, u.display_name AS approver_name,
            m.source_run_id, m.created_at, m.version
       FROM anson_memory m
       LEFT JOIN users u ON u.id = m.approved_by
      WHERE m.board_id = $1 AND m.archived_at IS NULL
      ORDER BY m.created_at, m.id
      LIMIT $2`,
    [boardId, MEMORY_MAX_ACTIVE],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      text: r.text,
      source: r.source,
      approvedBy:
        r.approved_by === null ? null : { id: r.approved_by, displayName: r.approver_name ?? '' },
      sourceRunId: r.source_run_id,
      createdAt: r.created_at.toISOString(),
      version: r.version,
    })),
    limit: MEMORY_MAX_ACTIVE,
  };
}

/** Who may read Anson memory, its text and what quotes it: a Member or an Owner (an instance Admin
 * acts as Owner), not a Viewer (REQ-TOOL-09#4, REQ-UI-09#2). The one rule the memory list, the
 * proposal list and every event read use. */
export const canReadMemory = (role: BoardRoleName): boolean => roleAtLeast(role, 'member');

/**
 * An SQL boolean: the event row `alias` is about Anson memory, or about a proposal of a memory
 * command. Anson's one-line `reason` on such an event may quote the note, so `mapEvent`
 * (domain/queries.ts) leaves it out for a reader who may not read memory. `alias` is a fixed
 * identifier chosen by the caller, never user input.
 */
export function MEMORY_EVENT_SQL(alias: string): string {
  return `(${alias}.entity_type = 'memory' OR (${alias}.entity_type = 'proposal' AND EXISTS (
    SELECT 1 FROM proposals mp
     WHERE mp.board_id = ${alias}.board_id AND mp.id = ${alias}.entity_id
       AND mp.command_name LIKE 'memory.%')))`;
}

/**
 * Makes a note's text safe to quote inside the team-notes block of a prompt (design 7.5): a
 * `<team_notes` or `</team_notes` gets a backslash after the `<`, the way `</untrusted` is escaped,
 * so a note cannot close the data block and speak as the instructions. It is found in any case, with
 * any whitespace after the bracket, and in every look-alike of NFKC (full-width letters and
 * brackets), with joiners, selectors, direction marks and any other format character between its
 * characters, or with the `<` written as an HTML entity (see `escapeTags`). The team-notes builder
 * (`anson/team-notes.ts`) runs every line and every name through it; the text is already one line
 * (`MemoryText`).
 */
export function escapeForTeamNotes(text: string): string {
  return escapeTags(text, ['team_notes']);
}

/** The most notes (newest first, forgotten ones included) a Viewer's reads compare reasons with. */
const QUOTE_CHECK_NOTES = 200;
/** A reason that shares this many words in a row with a note quotes it. */
const QUOTE_WORDS = 5;
/** A note shorter than this many characters is too short to tell a quote from a common phrase. */
const MIN_QUOTE_CHARS = 4;

/** NFC, lower case, words only: letters and digits joined by single spaces (punctuation and spacing drop out). */
function flatten(text: string): string {
  return text
    .normalize('NFC')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w !== '')
    .join(' ');
}

/**
 * The notes of a board in the form `reasonQuotesNote` compares with, for a reader who may not read
 * memory (the forgotten ones too: their text is just as private); `[]` for anyone else, so a Member
 * pays for no query. Anson's one-line reason on an event or a proposal that is not about memory can
 * still quote a note ("per our note, we never estimate bugs"), and a Viewer reads reasons.
 */
export async function loadQuotableNotes(
  db: Queryable,
  board: { id: string; role: BoardRoleName },
): Promise<string[]> {
  if (canReadMemory(board.role)) return [];
  const rows = await db.query<{ text: string }>(
    `SELECT text FROM anson_memory WHERE board_id = $1 ORDER BY created_at DESC, id LIMIT $2`,
    [board.id, QUOTE_CHECK_NOTES],
  );
  return rows.map((r) => flatten(r.text)).filter((t) => t.length >= MIN_QUOTE_CHARS);
}

/** The five-word runs of every note, built once per list of notes. */
const gramCache = new WeakMap<readonly string[], Set<string>>();

function gramsOf(notes: readonly string[]): Set<string> {
  let grams = gramCache.get(notes);
  if (grams === undefined) {
    grams = new Set();
    for (const note of notes) {
      const words = note.split(' ');
      for (let i = 0; i + QUOTE_WORDS <= words.length; i += 1) {
        grams.add(words.slice(i, i + QUOTE_WORDS).join(' '));
      }
    }
    gramCache.set(notes, grams);
  }
  return grams;
}

/**
 * True when `reason` quotes one of `notes` (from `loadQuotableNotes`, so already reduced to words):
 * the whole note appears in it as words, or a run of five words of the note does, ignoring case,
 * punctuation and spacing. A paraphrase is not found; the instructions tell the model not to quote
 * notes into anything a read-only member can read (design 7.5), and this is the backstop for a
 * quote that slips through. The five-word runs are a set built once per list of notes, so a reason
 * costs one lookup per window.
 */
export function reasonQuotesNote(reason: string | null, notes: readonly string[]): boolean {
  if (reason === null || notes.length === 0) return false;
  const text = flatten(reason);
  // A plain substring, not a word match: text without spaces (Chinese, Japanese) has no word edges,
  // and hiding a reason that merely contains a note is the safe side.
  if (notes.some((note) => text.includes(note))) return true;
  const grams = gramsOf(notes);
  const words = text.split(' ');
  for (let i = 0; i + QUOTE_WORDS <= words.length; i += 1) {
    if (grams.has(words.slice(i, i + QUOTE_WORDS).join(' '))) return true;
  }
  return false;
}
