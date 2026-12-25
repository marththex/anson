/**
 * Pre-grants of tool groups from the user's message (design 7.4, REQ-TOOL-08#1b): a small model
 * does not always call `request_tools`, so the words that name an action grant its group before the
 * first call. Deterministic, no model, no state, whole words only (so "remembering" is not
 * "remember"), case-insensitive, with Unicode-aware word boundaries. The message is the only input
 * and the result only adds tools to the run; the autonomy matrix and the command layer decide what
 * any tool may do.
 *
 *   items    an item key (`[A-Z][A-Z0-9]+-\d+`, upper case as the board writes it), move, assign, rank,
 *            archive, comment, link, estimate, points, draft, write, create, add, story, stories,
 *            task, bug, spike, epic, "break down" (and the plurals of the nouns)
 *   sprints  "sprint" together with start, complete, plan, close or create
 *   retro    retro, retrospective
 *   helpers  report, pin, remember, forget, note
 *
 * Every pattern is linear in the length of the message: one pass over the words, and an item key
 * regex that can only start where a word starts (a look-behind), so a long run of capitals does not
 * make it quadratic.
 */
import type { ChatGroup } from './tools/groups.js';

/** A word is a run of letters, digits and combining marks (any script). */
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

/** The longest keyword: anything longer is skipped without lower-casing it. */
const MAX_WORD = 16;

const ITEM_WORDS: ReadonlySet<string> = new Set([
  'move',
  'assign',
  'rank',
  'archive',
  'comment',
  'comments',
  'link',
  'links',
  'estimate',
  'estimates',
  'points',
  'draft',
  'write',
  'create',
  'add',
  'story',
  'stories',
  'task',
  'tasks',
  'bug',
  'bugs',
  'spike',
  'spikes',
  'epic',
  'epics',
]);
const SPRINT_NOUNS: ReadonlySet<string> = new Set(['sprint', 'sprints']);
const SPRINT_VERBS: ReadonlySet<string> = new Set(['start', 'complete', 'plan', 'close', 'create']);
const RETRO_WORDS: ReadonlySet<string> = new Set([
  'retro',
  'retros',
  'retrospective',
  'retrospectives',
]);
const HELPER_WORDS: ReadonlySet<string> = new Set([
  'report',
  'reports',
  'pin',
  'remember',
  'forget',
  'note',
  'notes',
]);

/**
 * An item key that starts at the start of a word and ends at the end of one. The look-behind makes
 * a start inside a run of letters fail at once, so the scan is linear.
 */
const ITEM_KEY = /(?<![\p{L}\p{N}\p{M}_])[A-Z][A-Z0-9]+-\d+(?![\p{L}\p{N}\p{M}_])/u;

/** The groups a message pre-grants, in the order of `CHAT_GROUPS`. Never `read` or `metrics`. */
export function pregrantGroups(message: string): ChatGroup[] {
  // NFKC folds full-width letters and compatibility forms ("ｍｏｖｅ", "ﬁle") before matching.
  const text = message.normalize('NFKC');
  let items = ITEM_KEY.test(text);
  let sprintNoun = false;
  let sprintVerb = false;
  let retro = false;
  let helpers = false;
  let previous = '';
  for (const match of text.matchAll(WORD)) {
    const raw = match[0];
    if (raw.length > MAX_WORD) {
      previous = '';
      continue;
    }
    const word = raw.toLowerCase();
    if (ITEM_WORDS.has(word) || (previous === 'break' && word === 'down')) items = true;
    if (SPRINT_NOUNS.has(word)) sprintNoun = true;
    if (SPRINT_VERBS.has(word)) sprintVerb = true;
    if (RETRO_WORDS.has(word)) retro = true;
    if (HELPER_WORDS.has(word)) helpers = true;
    previous = word;
    if (items && sprintNoun && sprintVerb && retro && helpers) break;
  }
  const out: ChatGroup[] = [];
  if (items) out.push('items');
  if (sprintNoun && sprintVerb) out.push('sprints');
  if (retro) out.push('retro');
  if (helpers) out.push('helpers');
  return out;
}
