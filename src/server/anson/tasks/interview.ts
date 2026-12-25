/**
 * The interview task (design 7.4, 8.2; REQ-DRAFT-05, REQ-ACC-09): wizard step 5, "Tell Anson about
 * the project". A planner run answers one stored message of a `wizard` conversation. Over the whole
 * conversation Anson asks at most `MAX_INTERVIEW_QUESTIONS` questions about the product, the users
 * and the goals, then drafts epics, stories and working agreements with `create_item` and
 * `remember`, all of them proposals.
 *
 * Two rules are enforced in code, not by the prompt:
 *
 * - **Proposals only.** The loop sets `Actor.forceProposal` for a run of this task (it reads the
 *   task name, `run.ts`), and the autonomy resolver then proposes whatever the mode and the matrix
 *   say. No tool argument, request field or caller-built `TaskSpec` of another name can set it.
 * - **At most 8 questions.** A *question* is a question mark (`countQuestions`:
 *   a `?` or `？`, or a run of them, that is not inside a URL and is not the start of a query
 *   string (`?name=`, `?&`, `?=`); a fullwidth mark always counts; a run counts once). `TaskSpec.questionCap` carries the number already
 *   asked in the conversation (counted from the stored replies by the wizard service) and the loop
 *   counts the run's own replies: a reply with more questions than are left is sent back once with
 *   the instruction to draft instead, and if it still has too many it is cut after the last
 *   question that fits (`cutQuestions`). The text the loop stores never has more.
 */
import type { TaskSpec } from '../run-types.js';
import { TASK_TOOLS } from '../tools/groups.js';

export const INTERVIEW_TASK_NAME = 'interview';

/** The most questions Anson asks over one interview (REQ-DRAFT-05#1). */
export const MAX_INTERVIEW_QUESTIONS = 8;

/** Said when a reply was cut to nothing (fixed words). */
export const INTERVIEW_ENOUGH_TEXT =
  'That is enough questions for now. Tell Anson to go ahead and it will propose epics, stories and working agreements from what you said.';

export interface InterviewTaskInput {
  boardKey: string;
  conversationId: string;
  /** The stored user message that this run answers. */
  messageId: string;
  /** The questions Anson asked in earlier replies of this conversation. */
  asked: number;
}

export function interviewTask(input: InterviewTaskInput): TaskSpec {
  return {
    name: INTERVIEW_TASK_NAME,
    boardKey: input.boardKey,
    tier: 'planner',
    trigger: { type: 'request', ref: input.messageId },
    conversationId: input.conversationId,
    tools: TASK_TOOLS.interview,
    // The reply arrives whole: a reply over the cap is re-asked or cut, so deltas would show text
    // that is then taken back.
    stream: false,
    questionCap: { max: MAX_INTERVIEW_QUESTIONS, asked: input.asked },
  };
}

const isMark = (c: string): boolean => c === '?' || c === '？';
const WORD = /[\p{L}\p{N}_]/u;
const SPACE = /\s/u;

/** An ASCII `?` at `at - 1` that starts a query string: `&` or `=` right after, or `name=`. */
function looksLikeQuery(text: string, at: number): boolean {
  const first = text.charAt(at);
  if (first === '&' || first === '=') return true;
  let k = at;
  while (k < text.length && WORD.test(text.charAt(k))) k += 1;
  return k > at && text.charAt(k) === '=';
}

interface Scan {
  /** Where each counted question's run of marks starts. */
  questions: number[];
  /** Indices of the characters that end a sentence outside a URL. */
  ends: number[];
}

/**
 * One linear pass. A run of marks is one question unless it sits in a URL (the word holds `://` before it)
 * or is an ASCII-only run that starts a query string (`a.com/x?y=1`, `?&`, `?=`); a fullwidth mark
 * always counts, and so does `?` before a letter (`ready?Yes`, CJK text has no spaces).
 * A `.` ends a sentence only before a space or the end. Marks that are no question end no sentence.
 */
function scan(text: string): Scan {
  const out: Scan = { questions: [], ends: [] };
  let inUrl = false;
  let i = 0;
  while (i < text.length) {
    const c = text.charAt(i);
    if (SPACE.test(c)) {
      inUrl = false;
      if (c === '\n') out.ends.push(i);
      i += 1;
    } else if (isMark(c)) {
      let j = i;
      let fullwidth = false;
      while (j < text.length && isMark(text.charAt(j))) {
        if (text.charAt(j) === '？') fullwidth = true;
        j += 1;
      }
      if (!inUrl && (fullwidth || !looksLikeQuery(text, j))) {
        out.questions.push(i);
        for (let k = i; k < j; k++) out.ends.push(k);
      }
      i = j;
    } else {
      if (c === ':' && text.startsWith('//', i + 1)) inUrl = true;
      else if (!inUrl && (c === '!' || c === '！' || c === '。')) out.ends.push(i);
      else if (!inUrl && c === '.' && (i + 1 === text.length || SPACE.test(text.charAt(i + 1)))) {
        out.ends.push(i);
      }
      i += 1;
    }
  }
  return out;
}

/** The number of questions in a text (see the file header for what counts). Linear in its length. */
export function countQuestions(text: string): number {
  return scan(text).questions.length;
}

/**
 * The text up to and including the `allowed`-th question, or cut before the sentence of the first
 * question over the limit; the text itself when it has no more than `allowed` questions. The tail
 * after the cut is dropped. The kept part is the original text, character for character.
 */
export function cutQuestions(text: string, allowed: number): string {
  const { questions, ends } = scan(text);
  const over = questions[Math.max(0, allowed)];
  if (over === undefined) return text;
  let start = 0;
  for (const e of ends) {
    if (e >= over) break;
    start = e + 1;
  }
  return text.slice(0, start).trimEnd();
}

/** The loop's instruction after a reply that asked too many questions. */
export function overCapInstruction(left: number): string {
  return left > 0
    ? `You may ask at most ${left} more question${left === 1 ? '' : 's'} in total. Ask fewer, or stop asking and draft with the tools now.`
    : 'You have asked all your questions. Do not ask any more. Draft the epics, stories and working agreements with create_item and remember now.';
}

/** The loop's note at the start of a run: where the interview stands. */
export function questionNote(left: number, max: number): string {
  return left > 0
    ? `Interview status: you may ask at most ${left} more of your ${max} questions in total. Count every question you ask.`
    : `Interview status: all ${max} questions are used. Ask nothing more; draft now.`;
}
