/**
 * Turns the text a person typed into a search plan (REQ-ITM-10#2). Pure: no I/O, no SQL. The only
 * thing that ever reaches PostgreSQL from the user's text is either a lower-case key pattern made of
 * letters, digits and a dash, or a tsquery made only of letter/number tokens each followed by `:*`
 * and joined by `&`, passed as a bound parameter to `to_tsquery`. Operators, quotes, backslashes,
 * parentheses, NUL and lone surrogates are dropped by the tokenizer, so the text cannot add syntax.
 */

/** The longest `q` accepted (longer is a 422 at the route). */
export const MAX_QUERY_LENGTH = 200;
const MAX_TOKENS = 8;
const MAX_TOKEN_LENGTH = 40;

/** `ANS-12`, `ans-1`, `ans-`: a board-key-like start, a dash and digits (maybe none yet). */
const KEYISH = /^[A-Za-z][A-Za-z0-9]{0,5}-[0-9]*$/;
const DIGITS = /^[0-9]{1,9}$/;
const TOKEN = /[\p{L}\p{N}]+/gu;

export type SearchPlan =
  /** No text: no search filter. */
  | { kind: 'none' }
  /** Nothing searchable in the text (only punctuation): matches nothing. */
  | { kind: 'nothing' }
  /** Key-shaped text (`ANS-12`, `ans-1`, `12`, but also `404` or `utf-8`): item keys first, `exact` is
   * the lower-case key that sorts first, `prefix` the lower-case LIKE pattern (letters, digits, dash
   * and one trailing `%`, so it holds no other wildcard); then the full-text matches of the same
   * text (`tsquery`, null when it has no token), so a title holding "404" is still found. */
  | { kind: 'key'; exact: string; prefix: string; tsquery: string | null }
  /** Prefix-aware full text: `word:*` tokens joined with ` & ` for `to_tsquery('english', $)`. */
  | { kind: 'text'; tsquery: string };

/** A token cut to at most `max` code points (never in the middle of a surrogate pair). */
function clip(token: string, max: number): string {
  const points = Array.from(token);
  return points.length <= max ? token : points.slice(0, max).join('');
}

const ALL_DIGITS = /^[0-9]+$/;

/** One query term. PostgreSQL reads a hyphen before digits as a sign (`utf-8` and `covid-19` are indexed
 * as `utf` + `-8` and `covid` + `-19`), so a digits-only token also matches its signed form. Both forms
 * hold only digits and a dash, so nothing here can carry query syntax. */
function term(token: string): string {
  return ALL_DIGITS.test(token) ? `(${token}:* | '-${token}':*)` : `${token}:*`;
}

function textQuery(text: string): string | null {
  const tokens = (text.match(TOKEN) ?? [])
    .slice(0, MAX_TOKENS)
    .map((t) => clip(t, MAX_TOKEN_LENGTH));
  return tokens.length === 0 ? null : tokens.map(term).join(' & ');
}

export function planSearch(raw: string, boardKey: string): SearchPlan {
  const text = raw.trim();
  if (text === '') return { kind: 'none' };
  const tsquery = textQuery(text);
  // Digits alone mean "that item number on this board" (and, as text, those digits).
  const candidate = DIGITS.test(text) ? `${boardKey}-${text}` : text;
  if (KEYISH.test(candidate)) {
    const lower = candidate.toLowerCase();
    return { kind: 'key', exact: lower, prefix: `${lower}%`, tsquery };
  }
  return tsquery === null ? { kind: 'nothing' } : { kind: 'text', tsquery };
}
