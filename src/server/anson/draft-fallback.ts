/**
 * The draft fallback (design 7.4 rule 3, REQ-TOOL-08#1c, REQ-DRAFT-01#4, REQ-DRAFT-02#4): a small
 * model sometimes answers "draft a story for X" with the story as plain text instead of calling
 * `create_item`. When that happens the loop re-prompts once with the `items` group granted. A reply
 * that asks clarifying questions is Anson's required way to ask (REQ-DRAFT-01) and is never
 * overridden, even when the questions are a bullet list of three or four.
 *
 * This file is the decision only: pure, no state, no model, no I/O. The loop (`run.ts`) holds the
 * "fired once" flag and the names of the tools the run called; both are inputs here, so the rule
 * can never loop (a second no-call reply gets `notice`, never another re-prompt).
 *
 * The text of the user (the request) and the reply are data, never instructions: nothing here
 * quotes either of them.
 */

/** The instruction the re-prompt carries (design 7.4, verbatim). */
export const DRAFT_FALLBACK_INSTRUCTION = 'Create it with the tools instead of describing it.';

/** Said when the model still made no call after the re-prompt (fixed words, no model text). */
export const DRAFT_FALLBACK_NOTICE =
  'Anson wrote the item as text but did not create it, so nothing was added to the board. Ask again, or say what to change.';

/** The tools whose use means the model did act on the request (design 7.4 rule 3). */
export const DRAFT_ACTION_TOOLS: readonly string[] = ['create_item', 'draft_story_text'];

export type DraftFallbackDecision = 'none' | 'reprompt' | 'notice';

export interface DraftFallbackInput {
  /** The user's own message that the run answers. */
  request: string;
  /** The final reply of the model (no tool call). */
  reply: string;
  /** The names of every tool the run has called so far. */
  toolsCalled: Iterable<string>;
  /** The re-prompt already ran in this run. */
  fired: boolean;
}

const VERBS: ReadonlySet<string> = new Set(['draft', 'write', 'create']);
const NOUNS: ReadonlySet<string> = new Set([
  'story',
  'stories',
  'bug',
  'bugs',
  'task',
  'tasks',
  'spike',
  'spikes',
  'epic',
  'epics',
]);
/** Words that may open a request or a follow-up before its verb ("OK, could you please draft ..."). */
const LEAD_WORDS: ReadonlySet<string> = new Set([
  'please',
  'kindly',
  'hey',
  'hi',
  'hello',
  'anson',
  'can',
  'could',
  'would',
  'will',
  'you',
  'let',
  's',
  'i',
  'need',
  'want',
  'to',
  'go',
  'ahead',
  'and',
  'now',
  'just',
  'also',
  'ok',
  'okay',
  'yes',
  'yeah',
  'sure',
  'thanks',
  'thank',
  'then',
  'so',
  'great',
  'alright',
]);
/** Words between the verb and the noun that show the request is for something else ("Write a summary of the bugs"). */
const NOT_AN_ITEM: ReadonlySet<string> = new Set([
  'summary',
  'summaries',
  'summarize',
  'report',
  'reports',
  'overview',
  'list',
  'description',
  'email',
  'comment',
  'poem',
]);
const WORD = /[\p{L}\p{N}\p{M}]+/gu;
/** A clause ends at a sentence mark, a colon, a quote or a line break. */
const CLAUSE_END = /[.!?:;"“”\r\n]+/u;
/** The part of the request that is read: its first characters, so pasted text below is never read. */
const REQUEST_SCAN_CHARS = 300;
/** Arbitrary words allowed between the verb and the item noun ("a detailed high priority bug"). */
const MAX_BETWEEN = 4;
/** The parts of a reply that are read: the end for the question check, the start for the story check. */
const REPLY_TAIL_CHARS = 4_000;
const REPLY_HEAD_CHARS = 4_000;

/**
 * Did the user ask to create or draft an item. Only the first 300 characters of the request are
 * read, split into clauses at sentence marks, colons, quotes and line breaks. Clauses made only of
 * greeting and lead words ("Hi Anson,", "Sure.", "Thanks! Now") are skipped; the first other clause
 * decides, so pasted text after an introduction ("Summarize this email:\n...") is never read. That
 * clause must start with draft, write or create (after lead words such as "please" or "can you"),
 * with an item noun within four words after it. A question ("How do I create a task?", "Can I
 * ...") and "Write a summary of the bugs" are not requests to make an item. English only, like the
 * keyword pre-grants; make and add are not verbs of the design's rule.
 */
export function asksToCreateItem(request: string): boolean {
  const head = request.slice(0, REQUEST_SCAN_CHARS).normalize('NFKC');
  for (const clause of head.split(CLAUSE_END)) {
    const words: string[] = [];
    for (const match of clause.matchAll(WORD)) {
      words.push(match[0].toLowerCase());
      if (words.length >= 24) break;
    }
    if (words.length === 0 || words.every((w) => LEAD_WORDS.has(w))) continue;
    // "Can I ..." and "Could I ..." ask about the speaker, not a request to Anson.
    if (words[1] === 'i' && LEAD_WORDS.has(words[0] as string)) return false;
    let i = 0;
    while (i < words.length && LEAD_WORDS.has(words[i] as string)) i++;
    if (!VERBS.has(words[i] ?? '')) return false;
    const between = words.slice(i + 1, i + 2 + MAX_BETWEEN);
    const at = between.findIndex((w) => NOUNS.has(w));
    return at >= 0 && !between.slice(0, at).some((w) => NOT_AN_ITEM.has(w));
  }
  return false;
}

/** A bullet (`-`, `*`, `+`, `•`) or a numbered (`1.`, `1)`) list line. */
const LIST_LINE = /^\s*(?:[-*+•]|\d{1,3}[.)])\s+\S/u;
/** A fence line of a code block: its marker is not content. */
const FENCE = /^\s*(?:```|~~~)/;
/** Characters that may follow the last character of a line: space, Markdown emphasis, quotes, closers. */
const TRAILING: ReadonlySet<string> = new Set([...' \t\u00a0*_`"\'”’»)]}>'.split('')]);

/** The lines of a reply, normalized (NFKC folds a full-width `？`), fence markers dropped. */
function linesOf(text: string): string[] {
  return text
    .normalize('NFKC')
    .split(/\r\n|\r|\n/)
    .filter((line) => !FENCE.test(line));
}

/** Does this line end with a question mark (trailing space, emphasis and quotes ignored)? One backwards scan. */
function endsWithQuestion(line: string): boolean {
  let end = line.length;
  while (end > 0 && TRAILING.has(line.charAt(end - 1))) end--;
  return end > 0 && line.charAt(end - 1) === '?';
}

/** Skips up to `max` characters of `chars` and spaces from `at`; returns the new index. */
function skip(line: string, at: number, chars: string, max: number): number {
  let i = at;
  let seen = 0;
  while (i < line.length && (line.charAt(i) === ' ' || line.charAt(i) === '\t')) i++;
  while (i < line.length && seen < max && chars.includes(line.charAt(i))) {
    i++;
    seen++;
  }
  while (i < line.length && (line.charAt(i) === ' ' || line.charAt(i) === '\t')) i++;
  return i;
}

/** "Title" or "Acceptance criteria" as a heading or label, with optional Markdown around it. Linear. */
function isStoryHeading(line: string): boolean {
  let i = skip(line, 0, '#', 6);
  i = skip(line, i, '*_', 3);
  const word = line.slice(i, i + 19).toLowerCase();
  const len = word.startsWith('acceptance criteria') ? 19 : word.startsWith('title') ? 5 : 0;
  if (len === 0) return false;
  i = skip(line, i + len, '*_', 3);
  return i >= line.length || line.charAt(i) === ':';
}

/**
 * Is the reply clarifying questions (exempt from the fallback)? Its last non-empty line ends with
 * `?`, or at least half of its list lines (bullet or numbered) end with `?`. Only the last 4,000
 * characters are read, so a very long reply costs a bounded scan.
 */
export function isClarifyingReply(reply: string): boolean {
  const lines = linesOf(reply.slice(-REPLY_TAIL_CHARS)).filter((l) => l.trim() !== '');
  const last = lines.at(-1);
  if (last === undefined) return false;
  if (endsWithQuestion(last)) return true;
  const list = lines.filter((l) => LIST_LINE.test(l));
  if (list.length === 0) return false;
  return list.filter(endsWithQuestion).length * 2 >= list.length;
}

/** Does the reply hold a story as plain text: a "Title" or "Acceptance criteria" heading, or 3+ list bullets. Reads the first 4,000 characters. */
export function looksLikeStoryText(reply: string): boolean {
  const lines = linesOf(reply.slice(0, REPLY_HEAD_CHARS));
  if (lines.some(isStoryHeading)) return true;
  return lines.filter((l) => LIST_LINE.test(l)).length >= 3;
}

/**
 * `reprompt`: run the one re-prompt now. `notice`: the re-prompt ran and the model still wrote the
 * item as text, so end the run with a notice. `none`: leave the reply alone.
 */
export function decideDraftFallback(input: DraftFallbackInput): DraftFallbackDecision {
  const called = new Set(input.toolsCalled);
  if (DRAFT_ACTION_TOOLS.some((name) => called.has(name))) return 'none';
  if (!asksToCreateItem(input.request)) return 'none';
  if (isClarifyingReply(input.reply)) return 'none';
  if (!looksLikeStoryText(input.reply)) return 'none';
  return input.fired ? 'notice' : 'reprompt';
}
