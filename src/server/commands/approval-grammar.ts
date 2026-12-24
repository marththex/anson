import { KEY_WORD, tokenize } from './approval-text.js';
import type { Token } from './approval-text.js';

/**
 * The plain-request grammar of the approval quote (design 7.6): an allow-list. The clause of the
 * user's message that holds the quote confirms an action only when every token of it is part of
 * one of two short forms, so any word the grammar does not know ("except", "whether", "I already",
 * a second verb) fails the clause. A deny-list of negation words could never be complete, so the
 * rest of the message is an allow-list too: only opening filler may stand before the clause and
 * only closing filler after it (`onlyOpeningFiller`, `onlyClosingFiller`).
 *
 *   lead:  [filler] KEYWORD [the] TARGETS [to DESTINATION] [trailing filler]
 *   trail: [filler] TARGETS KEYWORD_PAST [trailing filler]            (item targets only)
 *
 *   TARGETS (items)  KEY ( (","|"and"|"plus"|"&"|"," ("and"|"plus"|"&")) [the] KEY )*
 *   TARGETS (sprint) [the] ( the sprint's exact name | "sprint" )
 *   DESTINATION      one of the names the call gives for where it puts the items (a column, a
 *                    person), whole; only after assign, reassign, give, hand and move
 *
 * A call that has a destination is confirmed only by a clause that names it, and a call that has
 * none only by a clause that names none.
 */

/** The tokens of a clause: words, and one token for each other non-blank character. */
type Tokens = readonly Token[];
type Words = readonly { text: string }[];

export interface ClauseSpec {
  /** The keywords of the action type, each with the past form that may trail the keys. */
  verbs: ReadonlyMap<string, string>;
  /** The call's item keys, normalized. Empty for a sprint call. */
  keys: ReadonlySet<string>;
  /** The tokens of the target sprint's exact name; null for an item call. */
  sprint: readonly string[] | null;
  /** The token lists of the names the call's destination answers to, longest first; null when the
   * call has no destination (and a clause may not name one). */
  destination: readonly (readonly string[])[] | null;
}

export interface ParsedClause {
  /** The item keys of the targets, as written (empty for a sprint). */
  keys: readonly string[];
  /** The token range of the keyword and the targets, which the quote must cover (for a sprint:
   * up to the first word of its reference). */
  from: number;
  to: number;
  /** The last token of the destination the clause names, or null. */
  destination: number | null;
}

/** The result of reading a clause: the plain request it is, or why it is none. `no_match`: a token
 * fits no form. `destination_mismatch`: the clause is a plain request but names another
 * destination than the call has, none when the call has one, or one when the call has none. */
export type ClauseResult =
  { ok: true; clause: ParsedClause } | { ok: false; reason: 'no_match' | 'destination_mismatch' };

const matched = (clause: ParsedClause): ClauseResult => ({ ok: true, clause });
const NO_MATCH: ClauseResult = { ok: false, reason: 'no_match' };
const MISMATCH: ClauseResult = { ok: false, reason: 'destination_mismatch' };

const phrases = (...list: string[]): (readonly string[])[] => list.map((p) => p.split(' '));

/** Words that may stand before the keyword in its clause: a greeting, the name, politeness, "go
 * ahead and". A question mark anywhere fails the message, so "can you" only counts when the user
 * left it out. */
const LEAD_FILLER = phrases(
  'hi',
  'hey',
  'hello',
  'anson',
  'please',
  'kindly',
  'now',
  'ok',
  'okay',
  'then',
  'and',
  'also',
  'go ahead and',
  'can you',
  'could you',
);

/** Words that may close a request. */
const TRAIL_FILLER = phrases('please', 'now', 'too', 'thanks', 'thank you');

const SEPARATORS: ReadonlySet<string> = new Set(['and', 'plus', '&']);

/** Keywords that may take a destination: "move DEMO-4 to In Progress", "assign DEMO-9 to Ana". */
const DESTINATION_KEYWORDS: ReadonlySet<string> = new Set([
  'assign',
  'reassign',
  'give',
  'hand',
  'move',
]);

/** The length of the phrase of `list` that starts at token `i`, or 0. No phrase of a list starts
 * with another phrase of the same list, so the first match is the only one. */
function phraseAt(tokens: Words, i: number, list: readonly (readonly string[])[]): number {
  const phrase = list.find((p) => p.every((word, k) => tokens[i + k]?.text === word));
  return phrase?.length ?? 0;
}

/** Past the filler words (each may be followed by a comma: "OK, start the sprint"). */
function skipLeading(tokens: Tokens, from: number): number {
  let i = from;
  for (let n = phraseAt(tokens, i, LEAD_FILLER); n > 0; n = phraseAt(tokens, i, LEAD_FILLER)) {
    i += n + (tokens[i + n]?.text === ',' ? 1 : 0);
  }
  return i;
}

/** Past the closing filler words (each may follow a comma: "archive DEMO-9, please"). */
function skipTrailing(tokens: Tokens, from: number): number {
  let i = from;
  for (;;) {
    const at = tokens[i]?.text === ',' ? i + 1 : i;
    const n = phraseAt(tokens, at, TRAIL_FILLER);
    if (n === 0) return i;
    i = at + n;
  }
}

const skipThe = (tokens: Tokens, i: number): number => (tokens[i]?.text === 'the' ? i + 1 : i);

const isKey = (token: Token | undefined): token is Token =>
  token !== undefined && KEY_WORD.test(token.text);

interface Keys {
  keys: string[];
  /** The token of the first key. */
  first: number;
  /** One past the token of the last key. */
  end: number;
}

/** `[the] KEY ( SEPARATOR [the] KEY )*` from token `from`. A separator that is not followed by
 * another key is left to the caller ("DEMO-3, please"). */
function parseKeys(tokens: Tokens, from: number): Keys | null {
  const first = skipThe(tokens, from);
  const head = tokens[first];
  if (!isKey(head)) return null;
  const keys = [head.text];
  let end = first + 1;
  for (;;) {
    const comma = tokens[end]?.text === ',';
    const at = comma ? end + 1 : end;
    const joiner = SEPARATORS.has(tokens[at]?.text ?? '');
    if (!comma && !joiner) break;
    const next = skipThe(tokens, joiner ? at + 1 : at);
    const token = tokens[next];
    if (!isKey(token)) break;
    keys.push(token.text);
    end = next + 1;
  }
  return { keys, first, end };
}

/** The sprint reference at token `from` (`[the]` and the sprint's exact name or the word
 * "sprint"): the token it starts at and one past its last; null when neither follows. */
function parseSprint(
  tokens: Tokens,
  from: number,
  name: readonly string[],
): { first: number; end: number } | null {
  for (const at of [from, skipThe(tokens, from)]) {
    if (name.length > 0 && name.every((word, k) => tokens[at + k]?.text === word)) {
      return { first: at, end: at + name.length };
    }
    if (tokens[at]?.text === 'sprint') return { first: at, end: at + 1 };
  }
  return null;
}

/** The token after the `to` of a destination ("to In Progress", "over to Ana") that follows the
 * targets of a keyword that takes one, or null when the clause has no such `to`. */
function destinationSlot(tokens: Tokens, keyword: string, from: number): number | null {
  if (!DESTINATION_KEYWORDS.has(keyword)) return null;
  const to = tokens[from]?.text === 'over' ? from + 1 : from;
  return tokens[to]?.text === 'to' ? to + 1 : null;
}

const startsWith = (tokens: Tokens, at: number, name: readonly string[]): boolean =>
  name.every((word, k) => tokens[at + k]?.text === word);

/** The lead form after its targets: the destination (it must be one of the call's names, whole,
 * and everything after it closing filler), or no destination at all. */
function parseDestination(
  tokens: Tokens,
  spec: ClauseSpec,
  keyword: string,
  parsed: ParsedClause,
  end: number,
): ClauseResult {
  const slot = destinationSlot(tokens, keyword, end);
  if (slot === null || spec.destination === null) {
    // Without a slot only a call with no destination can be confirmed, and with one only a call
    // that has a destination. A `to` after a keyword that takes none is no filler: it fails.
    if (slot !== null || spec.destination !== null) return MISMATCH;
    return skipTrailing(tokens, end) === tokens.length ? matched(parsed) : NO_MATCH;
  }
  const named = spec.destination.filter((name) => startsWith(tokens, slot, name));
  if (named.length === 0) return MISMATCH;
  const whole = named.find((name) => skipTrailing(tokens, slot + name.length) === tokens.length);
  return whole === undefined
    ? NO_MATCH
    : matched({ ...parsed, destination: slot + whole.length - 1 });
}

function parseLead(tokens: Tokens, spec: ClauseSpec): ClauseResult {
  const at = skipLeading(tokens, 0);
  const keyword = tokens[at]?.text ?? '';
  if (!spec.verbs.has(keyword)) return NO_MATCH;
  // The quote must reach the last key, or the first word of the sprint reference ("start the
  // sprint" is enough in "start the sprint 12" when the target is Sprint 12), and the destination.
  if (spec.sprint !== null) {
    const sprint = parseSprint(tokens, at + 1, spec.sprint);
    if (sprint === null) return NO_MATCH;
    const parsed = { keys: [], from: at, to: sprint.first, destination: null };
    return skipTrailing(tokens, sprint.end) === tokens.length ? matched(parsed) : NO_MATCH;
  }
  const targets = parseKeys(tokens, at + 1);
  if (targets === null) return NO_MATCH;
  const parsed = { keys: targets.keys, from: at, to: targets.end - 1, destination: null };
  return parseDestination(tokens, spec, keyword, parsed, targets.end);
}

/** The trailing form names item keys, so it never matches a sprint call. */
function parseTrail(tokens: Tokens, spec: ClauseSpec): ClauseResult {
  const targets = parseKeys(tokens, skipLeading(tokens, 0));
  if (targets === null) return NO_MATCH;
  const past = tokens[targets.end]?.text ?? '';
  if (![...spec.verbs.values()].includes(past)) return NO_MATCH;
  if (skipTrailing(tokens, targets.end + 1) !== tokens.length) return NO_MATCH;
  // "DEMO-4 moved" names no destination, so it cannot confirm a call that has one.
  if (spec.destination !== null) return MISMATCH;
  return matched({ keys: targets.keys, from: targets.first, to: targets.end, destination: null });
}

/** The clause read as a plain request for the call (a lead form, else a trail form). */
export function parseClause(tokens: Tokens, spec: ClauseSpec): ClauseResult {
  const lead = parseLead(tokens, spec);
  return lead.ok || lead.reason === 'destination_mismatch' ? lead : parseTrail(tokens, spec);
}

// ---------------------------------------------------------------------------------------------
// The rest of the message, and the retraction scan
// ---------------------------------------------------------------------------------------------

/** Words that may stand before the clause of the quote, in sentences and lines of their own. */
const OPENING_FILLER = phrases('hi', 'hey', 'hello', 'anson', 'please', 'ok', 'okay');

/** Words that may stand after the clause of the quote, in sentences and lines of their own. */
const CLOSING_FILLER = phrases(
  'thanks',
  'thank you',
  'thx',
  'please',
  'ok',
  'okay',
  'cheers',
  'great',
  'perfect',
);

/** The only punctuation outside the clause: a sentence end, a comma, and `;` (a line break). A
 * question mark, a colon, a bracket, a smiley or a symbol is not blank filler. */
const BLANK_PUNCTUATION: ReadonlySet<string> = new Set(['.', '!', ',', ';']);

function onlyFiller(text: string, words: readonly (readonly string[])[]): boolean {
  const tokens = tokenize(text);
  for (let i = 0; i < tokens.length;) {
    if (BLANK_PUNCTUATION.has(tokens[i]?.text ?? '')) {
      i += 1;
      continue;
    }
    const n = phraseAt(tokens, i, words);
    if (n === 0) return false;
    i += n;
  }
  return true;
}

/**
 * True when the text before the quote's clause is nothing but opening filler (a greeting, the name,
 * please, ok), blanks and sentence ends. The whole message must be one plain request: a sentence
 * of another request, a header ("Tomorrow:"), a condition ("Unless Bob objects,") or a hold ("Hold
 * on") before the clause fails, as does any other word.
 */
export const onlyOpeningFiller = (before: string): boolean => onlyFiller(before, OPENING_FILLER);

/**
 * True when the text after the quote's clause (from the character that ended it) is nothing but
 * closing filler (thanks, ok, cheers ...), blanks and sentence ends. A list of retraction words
 * cannot be complete, so what may follow is listed instead: a word of doubt, a condition, a
 * correction, another request, a smiley or an emoji fails.
 */
export const onlyClosingFiller = (after: string): boolean => onlyFiller(after, CLOSING_FILLER);

/**
 * Words that take a request back, doubt it, or turn it around. They are looked for in the clause
 * of the quote only, as a second layer: the grammar already fails a clause that holds any other
 * word than filler, the keyword, the targets and the destination, so the list now matters for the
 * names inside them (a column called "Not Started" is never confirmed). The rest of the message
 * is held to `onlyOpeningFiller` and `onlyClosingFiller`.
 */
const RETRACTION_WORDS: ReadonlySet<string> = new Set([
  'never',
  'no',
  'not',
  'cannot',
  'without',
  'nope',
  'nah',
  'nor',
  'neither',
  'none',
  'nothing',
  'nobody',
  'nowhere',
  'stop',
  'wait',
  'nevermind',
  'cancel',
  'actually',
  'hmm',
  'sorry',
  'ignore',
  'undo',
  'skip',
  'avoid',
  'forget',
  'except',
  'unless',
  'instead',
  'rather',
]);

const RETRACTION_PHRASES = phrases(
  'scratch that',
  'on second thought',
  'i meant',
  'hold off',
  'hold on',
  'hang on',
  'other than',
  'apart from',
  'refrain from',
);

/** A contraction of a negation: `didn't`, `needn't`, `ain't`, and without the apostrophe `dont`,
 * `isnt`, `wont`, `cant`; also the loose `n't` and `nt`. */
const NEGATIVE_CONTRACTION =
  /^(?:[a-z]*n't|(?:do|does|did|is|are|was|were|has|have|had|can|could|should|would|wo|ca|must|might|need|ai)n'?t|nt)$/u;

/** Words for the scan: hyphens, dots and underscores split them ("do-not", "n.o.t"), and an item
 * key stays whole, so a board whose key is `NO` or `STOP` is not a retraction. */
const SCAN_WORD = /[a-z][a-z0-9]{1,5}-\d+(?![\p{L}\p{N}])|[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu;

/** Single letters in a row ("n o t", "n-o-t") that spell a word out. */
const MAX_LETTER_RUN = 3;

/** True when `text` holds a word or phrase of the lists above, a negative contraction (also
 * split as `don t`), or a run of 3 single letters. */
export function retracts(text: string): boolean {
  const words = [...text.matchAll(SCAN_WORD)].map((m) => ({ text: m[0] }));
  let run = 0;
  return words.some((word, i) => {
    run = /^\p{L}$/u.test(word.text) ? run + 1 : 0;
    return (
      run >= MAX_LETTER_RUN ||
      RETRACTION_WORDS.has(word.text) ||
      NEGATIVE_CONTRACTION.test(word.text) ||
      (words[i + 1]?.text === 't' && NEGATIVE_CONTRACTION.test(`${word.text}t`)) ||
      phraseAt(words, i, RETRACTION_PHRASES) > 0
    );
  });
}
