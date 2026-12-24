/**
 * Text handling of the approval quote check (design 7.6): one normalisation for the quote and the
 * user's message, a word tokenizer, and a whole-word search. Pure functions, no I/O.
 */

export interface Token {
  text: string;
  /** Offsets in the string that was tokenized. */
  start: number;
  end: number;
}

const NEWLINES = /[\r\n\u0085\u2028\u2029]+/gu;

/** A quote may not hold a sentence end or a line break (design 7.6 rule 1). NFKC runs first, so
 * full-width forms and the ellipsis character (which NFKC turns into "...") count too. */
const QUOTE_FORBIDDEN = /[.?!;。\r\n\u0085\u2028\u2029]/u;

/** The characters that end a clause of the user's message (line breaks become `;` first). */
export const CLAUSE_ENDS: readonly string[] = ['.', '?', '!', ';', '。'];

/** Format characters (zero-width spaces and joiners, the soft hyphen, direction marks, the byte
 * order mark): invisible, and they would split a word, so they are removed. */
const FORMAT_CHARS = /\p{Cf}/gu;

/** What NFKC leaves behind that draws nothing or overlays a letter: combining marks (`\p{Mn}`,
 * which holds the variation selectors, the combining grapheme joiner and overlays, after NFKC has
 * composed real accents) and the braille blank. */
const INVISIBLE_MARKS = /\p{Mn}|\u2800/gu;

/** Characters people type or paste as an apostrophe. */
const APOSTROPHES =
  /[\u2018\u2019\u201b\u2032\u2035\u00b4`\u02b9\u02bb\u02bc\u02bd\u02c8\u1fbd\u1fbf\u1ffe]/gu;

/**
 * Text as the check compares it: format characters removed, Unicode NFKC (full-width forms and
 * ligatures become the plain ones), the remaining invisible marks removed, lower case, and the
 * apostrophe lookalikes made `'` (before NFKC too, which would turn U+00B4 into a space and an
 * accent). Whitespace is not touched yet.
 */
export function fold(text: string): string {
  return text
    .replace(FORMAT_CHARS, '')
    .replace(APOSTROPHES, "'")
    .normalize('NFKC')
    .replace(FORMAT_CHARS, '')
    .replace(INVISIBLE_MARKS, '')
    .toLowerCase()
    .replace(APOSTROPHES, "'");
}

const collapse = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/** True when the folded quote holds a sentence end or a line break (it is not one clause). */
export function spansClauses(quote: string): boolean {
  return QUOTE_FORBIDDEN.test(fold(quote));
}

/** The quote, normalized: `fold`, runs of whitespace become one space, the ends are trimmed. */
export function normalizeQuote(quote: string): string {
  return collapse(fold(quote));
}

/** The user's message, normalized like the quote, except that each line break becomes a clause
 * end (` ; `) first, so a clause never runs over a line. */
export function normalizeRequestText(text: string): string {
  return collapse(fold(text).replace(NEWLINES, ' ; '));
}

/** A word is letters and digits, joined by single hyphens or apostrophes (`demo-9`, `don't`); any
 * other character that is not a blank is a token of its own (`,`, `&`, `:`, `"`). */
const TOKEN = /[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*|[^\s\p{L}\p{N}]/gu;

export function tokenize(text: string): Token[] {
  return [...text.matchAll(TOKEN)].map((m) => ({
    text: m[0],
    start: m.index,
    end: m.index + m[0].length,
  }));
}

/** An item key as a word, as `BOARD_KEY_PATTERN` makes them: `demo-9`. */
export const KEY_WORD = /^[a-z][a-z0-9]{1,5}-\d+$/u;

const WORD_CHAR = /[\p{L}\p{N}_'-]/u;

/** The offset where `needle` first occurs in `haystack` as whole words ("archive demo-9" is not in
 * "unarchive demo-9" or "re-archive demo-9"), or -1. Only the first is examined: a message that
 * holds the quote twice is not one plain request. */
export function firstWholeWord(haystack: string, needle: string): number {
  if (needle === '') return -1;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : (haystack[at - 1] ?? '');
    const after = haystack[at + needle.length] ?? '';
    if ((before === '' || !WORD_CHAR.test(before)) && (after === '' || !WORD_CHAR.test(after))) {
      return at;
    }
  }
  return -1;
}

/** Where the clause that holds offset `at` begins (just after the last clause end before it). */
export function clauseStart(text: string, at: number): number {
  return Math.max(...CLAUSE_ENDS.map((c) => (at === 0 ? -1 : text.lastIndexOf(c, at - 1)))) + 1;
}

/** Where the clause that continues at `from` ends: the offset of its end character, or the text
 * length. */
export function clauseEnd(text: string, from: number): number {
  const ends = CLAUSE_ENDS.map((c) => text.indexOf(c, from)).filter((i) => i !== -1);
  return ends.length === 0 ? text.length : Math.min(...ends);
}
