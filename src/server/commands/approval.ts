import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { Tx } from '../db/tx.js';
import type { ApprovalCall, ApprovedTypesCheck } from './anson-actor.js';
import { onlyClosingFiller, onlyOpeningFiller, parseClause, retracts } from './approval-grammar.js';
import type { ClauseSpec } from './approval-grammar.js';
import {
  KEY_WORD,
  clauseEnd,
  clauseStart,
  firstWholeWord,
  fold,
  normalizeQuote,
  normalizeRequestText,
  spansClauses,
  tokenize,
} from './approval-text.js';
import { loadBoardContext } from './context.js';
import { isUserRequestMessage } from './request-message.js';
import type { ApprovalKeyword } from './types.js';

/**
 * The approval quote (design 7.6, REQ-CHAT-09): a deterministic check that lets an ask-first
 * action of Anson apply in Autopilot because the user asked for exactly that in chat. Nothing
 * here calls a model. Anything that fails the check only means a normal proposal; the check
 * never throws and never returns an error. A false "confirmed" is an autonomy bypass and a false
 * "not confirmed" costs one click, so every doubt fails.
 *
 * Provenance: `requestText` is the user's own message (`Actor.requestMessage.text`, set by the
 * agent loop, never by the model and never from tool results or board content). The quote is the
 * model's claim about that text. A quote that is not found word for word in the message, for
 * example text from a comment, fails rule 1.
 */

// ---------------------------------------------------------------------------------------------
// Keywords
// ---------------------------------------------------------------------------------------------

/** Each keyword with the past form that may trail the keys ("DEMO-9 archived"). */
const PAST: Readonly<Record<ApprovalKeyword, string>> = {
  archive: 'archived',
  remove: 'removed',
  close: 'closed',
  assign: 'assigned',
  reassign: 'reassigned',
  give: 'given',
  hand: 'handed',
  start: 'started',
  commit: 'committed',
  begin: 'begun',
  add: 'added',
  drop: 'dropped',
  move: 'moved',
  include: 'included',
  estimate: 'estimated',
  resize: 'resized',
  complete: 'completed',
};

const verbsOf = (...keywords: ApprovalKeyword[]): ReadonlyMap<string, string> =>
  new Map(keywords.map((k) => [k, PAST[k]]));

/**
 * The keywords per action type (design 7.6 rule 3). A type with no entry has no quote path:
 * `draft_story`, `create_task` and `remember` never (a quote cannot upgrade a warm-up ask or write
 * memory), and `update_style_guide` has none because Anson cannot activate a style guide.
 * `complete_sprint` is the one addition: rule 4 gives "complete sprint" as a positive case.
 */
export const ACTION_KEYWORDS: Readonly<
  Partial<Record<AutonomyActionType, ReadonlyMap<string, string>>>
> = {
  archive_item: verbsOf('archive', 'remove', 'close'),
  assign: verbsOf('assign', 'reassign', 'give', 'hand'),
  reassign_in_progress: verbsOf('assign', 'reassign', 'give', 'hand'),
  commit_sprint: verbsOf('start', 'commit', 'begin'),
  change_scope_active: verbsOf('add', 'remove', 'drop', 'move', 'include', 'estimate', 'resize'),
  complete_sprint: verbsOf('complete'),
};

/** Action types no quote ever confirms, whatever the keyword. */
const NEVER_BY_QUOTE: ReadonlySet<AutonomyActionType> = new Set([
  'draft_story',
  'create_task',
  'remember',
  'update_style_guide',
]);

const MIN_QUOTE_LENGTH = 4;
const MAX_QUOTE_LENGTH = 120;
/** A longer message is not examined (the raw text is not even normalized): the check stays cheap
 * inside the board lock, and a message that long is no plain request. */
const MAX_MESSAGE_LENGTH = 4000;
const MAX_RAW_LENGTH = 8000;

// ---------------------------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------------------------

export interface ConfirmationInput {
  /** The model's `confirmsUserRequest` argument. */
  quote: string | null | undefined;
  /** The user's own latest message. */
  requestText: string;
  /** The keys of the items the call changes. Empty for a sprint call. */
  targetKeys: readonly string[];
  /** The one action type being checked. */
  actionType: AutonomyActionType;
  /** The exact name of the sprint a sprint call acts on, else null. */
  targetSprintName: string | null;
  /** The keywords that mean the command of the call (`ApprovalTarget.keywords`); a keyword of the
   * action type that is not among them does not count. Absent: all of the type's keywords. */
  targetKeywords?: readonly ApprovalKeyword[] | null;
  /** Where the call puts the items (a column, a person), else null. The quote must name one of
   * `names`, whole; a name that is also one of `others` is ambiguous and does not count. */
  targetDestination?: { names: readonly string[]; others: readonly string[] } | null;
}

export type ConfirmationFailure =
  | 'missing_quote'
  | 'multi_clause'
  | 'quote_length'
  | 'message_length'
  | 'not_in_message'
  | 'no_quote_path'
  | 'bad_target'
  | 'key_mismatch'
  | 'destination_mismatch'
  | 'no_keyword'
  | 'question'
  | 'not_sole_request'
  | 'retracted'
  | 'not_a_request';

export type ConfirmationResult =
  { confirmed: true } | { confirmed: false; reason: ConfirmationFailure };

const no = (reason: ConfirmationFailure): ConfirmationResult => ({ confirmed: false, reason });

/**
 * Why the message is not one plain request for the call, or null when it is, for the quote found
 * at `at` (`length` characters). In order: the text before the clause of the quote is more than
 * opening filler, or the text after it more than closing filler (`not_sole_request`); the clause
 * holds a negation or a hedge (`retracts`); every token of the clause fits the grammar; its keys
 * and destination are the call's; and the quote covers the keyword, all the targets and the
 * destination.
 */
function messageFailure(
  text: string,
  spec: ClauseSpec,
  at: number,
  length: number,
): ConfirmationFailure | null {
  const start = clauseStart(text, at);
  const end = clauseEnd(text, at + length);
  if (!onlyOpeningFiller(text.slice(0, start)) || !onlyClosingFiller(text.slice(end))) {
    return 'not_sole_request';
  }
  const clause = text.slice(start, end);
  if (retracts(clause)) return 'retracted';
  const tokens = tokenize(clause);
  const result = parseClause(tokens, spec);
  if (!result.ok) {
    if (result.reason === 'destination_mismatch') return result.reason;
    const pasts = new Set(spec.verbs.values());
    const named = tokens.some((t) => spec.verbs.has(t.text) || pasts.has(t.text));
    return named ? 'not_a_request' : 'no_keyword';
  }
  const parsed = result.clause;
  if (new Set(parsed.keys).size !== spec.keys.size || parsed.keys.some((k) => !spec.keys.has(k))) {
    return 'key_mismatch';
  }
  const first = tokens[parsed.from];
  const last = tokens[parsed.to];
  const covered =
    first !== undefined &&
    last !== undefined &&
    at - start <= first.start &&
    at - start + length >= last.end;
  if (!covered) return 'no_keyword';
  // The quote must also name the destination, when the call has one.
  const destination = parsed.destination === null ? undefined : tokens[parsed.destination];
  if (
    parsed.destination !== null &&
    (destination === undefined || at - start + length < destination.end)
  ) {
    return 'destination_mismatch';
  }
  return null;
}

/** The token lists of the destination names that are not ambiguous, longest first. */
function destinationTokens(
  destination: ConfirmationInput['targetDestination'],
): (readonly string[])[] | null {
  if (destination === undefined || destination === null) return null;
  const listOf = (name: string): string =>
    tokenize(normalizeQuote(name))
      .map((t) => t.text)
      .join(' ');
  const others = new Set(destination.others.map(listOf));
  const names = new Set(destination.names.map(listOf));
  return [...names]
    .filter((name) => name !== '' && !others.has(name))
    .map((name) => name.split(' '))
    .sort((a, b) => b.length - a.length);
}

/**
 * The approval quote check for one action type of one call (design 7.6). Returns
 * `{confirmed: true}` or the first rule that failed (a code, never the text).
 *
 * The four rules:
 * 1. One clause: no `.`, `?`, `!`, `;` or line break; 4 to 120 characters after normalization;
 *    found, as whole words, in the normalized message.
 * 2. The item keys in the quote equal the call's key set exactly (a sprint call has no keys).
 * 3. A keyword of the action type, and of the command (`ApprovalTarget.keywords`), stands directly
 *    before the keys, or directly after them.
 * 4. A sprint action names the sprint's exact name or the word "sprint" after the keyword.
 *
 * Added, always failing closed: the whole message must be one plain request. Its clause that
 * holds the quote is a short request (`approval-grammar.ts`: only filler, one keyword, the targets
 * and an optional destination, nothing else) with no negation or hedge in it; before it stands
 * nothing but opening filler (a greeting, "please") and after it nothing but closing filler
 * ("thanks"), as two allow-lists, so another sentence, a header, a condition or a hold anywhere
 * fails; no `?` may stand anywhere; and the message may not be longer than 4000 characters (8000
 * before normalization). The quote is looked for once: a message that holds it twice is not one
 * plain request.
 */
export function checkConfirmation(input: ConfirmationInput): ConfirmationResult {
  const { quote, requestText, targetKeys, actionType, targetSprintName } = input;
  if (typeof quote !== 'string' || typeof requestText !== 'string') return no('missing_quote');
  if (quote.trim() === '') return no('missing_quote');

  // Rule 1.
  if (spansClauses(quote)) return no('multi_clause');
  const q = normalizeQuote(quote);
  if (q.length < MIN_QUOTE_LENGTH || q.length > MAX_QUOTE_LENGTH) return no('quote_length');
  if (requestText.length > MAX_RAW_LENGTH) return no('message_length');
  const text = normalizeRequestText(requestText);
  if (text.length > MAX_MESSAGE_LENGTH) return no('message_length');
  const at = firstWholeWord(text, q);
  if (at === -1) return no('not_in_message');
  // A question is no instruction, wherever it stands.
  if (text.includes('?')) return no('question');

  const typeVerbs = ACTION_KEYWORDS[actionType];
  if (typeVerbs === undefined) return no('no_quote_path');
  // Only the keywords that mean this command count: "move DEMO-4" does not approve a change of
  // points, whatever the action type's own list says.
  const allowed = input.targetKeywords == null ? null : new Set<string>(input.targetKeywords);
  const verbs =
    allowed === null ? typeVerbs : new Map([...typeVerbs].filter(([word]) => allowed.has(word)));
  if (verbs.size === 0) return no('no_quote_path');
  const sprintName = targetSprintName === null ? null : normalizeQuote(targetSprintName);
  if (sprintName !== null ? targetKeys.length > 0 : targetKeys.length === 0)
    return no('bad_target');

  // Rule 2.
  const keys = new Set(targetKeys.map((k) => fold(k)));
  const quoted = new Set(
    tokenize(q)
      .filter((t) => KEY_WORD.test(t.text))
      .map((t) => t.text),
  );
  if (quoted.size !== keys.size || [...keys].some((k) => !quoted.has(k))) return no('key_mismatch');

  // Rules 3 and 4, and the plain-request grammar, on the clause of the quote.
  const spec: ClauseSpec = {
    verbs,
    keys,
    sprint: sprintName === null ? null : tokenize(sprintName).map((t) => t.text),
    destination: destinationTokens(input.targetDestination),
  };
  const failure = messageFailure(text, spec, at, q.length);
  return failure === null ? { confirmed: true } : no(failure);
}

// ---------------------------------------------------------------------------------------------
// The production check behind the pipeline's seam (design 8.2)
// ---------------------------------------------------------------------------------------------

const SAVEPOINT = 'approval_requester';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The requester is an active human who is a Member or Owner of this board. Membership is read by
 * `loadBoardContext` (the only reader), with `isAdmin` false so an instance Admin who is not a
 * member does not count, and a Viewer does not either.
 */
async function requesterMayApprove(tx: Tx, call: ApprovalCall, userId: string): Promise<boolean> {
  if (!UUID.test(userId)) return false;
  // The reads run under a savepoint: a database error rolls back to it and the call falls back to
  // a proposal, instead of leaving the whole transaction aborted so that the proposal fails too.
  await tx.query(`SAVEPOINT ${SAVEPOINT}`);
  try {
    const rows = await tx.query<{ is_active: boolean; kind: string }>(
      'SELECT is_active, kind FROM users WHERE id = $1',
      [userId],
    );
    const user = rows[0];
    let may = false;
    if (user !== undefined && user.is_active && user.kind === 'human') {
      const board = await loadBoardContext(tx, call.ctx.boardKey, {
        kind: 'user',
        userId,
        isAdmin: false,
      });
      may =
        board.ok &&
        board.value.id === call.ctx.board.id &&
        (board.value.membershipRole === 'member' || board.value.membershipRole === 'owner');
    }
    await tx.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return may;
  } catch {
    await tx.query(`ROLLBACK TO SAVEPOINT ${SAVEPOINT}`);
    await tx.query(`RELEASE SAVEPOINT ${SAVEPOINT}`);
    return false;
  }
}

/**
 * The production `ApprovedTypesCheck` (design 7.6, 8.2): the action types of the call that the
 * user's own words confirmed. An empty set (a proposal) comes back for anything short of a full
 * pass, and for any exception.
 *
 * - Needs a `request` trigger, the actor's `requestMessage` (made by the constructor, and the
 *   message the trigger names: `requestMessage.id` is the trigger's `ref`) and its
 *   `confirmsUserRequest` quote.
 * - Never confirms a create call, `draft_story`, `create_task`, `remember` or
 *   `update_style_guide`, so a quote cannot upgrade a warm-up ask or write memory.
 * - The command names its targets (`approvalTarget`); a command with none cannot be approved.
 * - Each action type is checked on its own keywords (`checkConfirmation`). A call with two asking
 *   types needs both in the returned set, which the resolver enforces.
 * - The database is read only after the text passed: the requester must be an active Member or
 *   Owner of the board.
 */
export const confirmsUserRequest: ApprovedTypesCheck = async (call) => {
  const none: ReadonlySet<AutonomyActionType> = new Set();
  try {
    const { actor } = call.ctx;
    const message = actor.requestMessage;
    // The message must be the one that started this run (its id is the trigger's ref).
    if (actor.trigger.type !== 'request' || !isUserRequestMessage(message)) return none;
    if (message.id !== actor.trigger.ref) return none;
    if (call.def.name.endsWith('.create')) return none;
    if (call.actionTypes.some((t) => NEVER_BY_QUOTE.has(t))) return none;
    const target = call.def.approvalTarget(call.input, call.state);
    if (target === null) return none;

    // "me" names the new assignee for the requester alone, and not at all when a member of the
    // board is called "me" (the pronoun would be a name of two people).
    const named = target.kind === 'items' ? target.destination : undefined;
    const meIsAName = [...(named?.names ?? []), ...(named?.others ?? [])].some(
      (name) => normalizeQuote(name) === 'me',
    );
    const destination =
      named === undefined
        ? null
        : {
            names: [...named.names, ...(named.userId === message.userId ? ['me'] : [])],
            others: meIsAName ? [...named.others, 'me'] : named.others,
          };

    const confirmed = new Set<AutonomyActionType>();
    for (const actionType of new Set(call.actionTypes)) {
      const verdict = checkConfirmation({
        quote: actor.confirmsUserRequest,
        requestText: message.text,
        targetKeys: target.kind === 'items' ? target.keys : [],
        actionType,
        targetSprintName: target.kind === 'sprint' ? target.name : null,
        targetKeywords: target.keywords,
        targetDestination: destination,
      });
      if (verdict.confirmed) confirmed.add(actionType);
    }
    if (confirmed.size === 0) return none;
    return (await requesterMayApprove(call.tx, call, message.userId)) ? confirmed : none;
  } catch {
    return none;
  }
};
