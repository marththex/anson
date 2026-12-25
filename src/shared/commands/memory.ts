import { z } from 'zod';
import { Id, trimmedText } from './common.js';

/** A memory entry holds at most this many characters (REQ-TOOL-09#2, `anson_memory_text_check`). */
export const MEMORY_TEXT_MAX = 500;
/** A board holds at most this many active entries; the next `remember` is refused (REQ-TOOL-09#2). */
export const MEMORY_MAX_ACTIVE = 50;

export const MEMORY_KINDS = ['fact', 'preference', 'working_agreement'] as const;
export const MemoryKind = z.enum(MEMORY_KINDS);
export type MemoryKindName = z.infer<typeof MemoryKind>;

/** Where an entry came from: a person typed it (`human`) or Anson proposed it and a person
 * approved it (`anson`). */
export const MEMORY_SOURCES = ['human', 'anson'] as const;
export type MemorySource = (typeof MEMORY_SOURCES)[number];

/** One whole run of whitespace of any kind (spaces, tabs, line breaks, no-break and Unicode
 * spaces) becomes a single space. A byte order mark (U+FEFF, whitespace to JavaScript) is left
 * alone so that the hidden-character check refuses it. The result is NFC-normalised, so
 * canonically equivalent spellings of a note ("e" plus a combining accent, or the one accented
 * letter) are the same text, stored once and found by the duplicate check. */
const flattenWhitespace = (value: string): string =>
  value.replace(/[^\S\uFEFF]+/gu, ' ').normalize('NFC');

// ---------------------------------------------------------------------------------------------
// Characters a person cannot see but a model reads (a Member approves what they can see)
// ---------------------------------------------------------------------------------------------

const ZWNJ = 0x200c;
const ZWJ = 0x200d;
const LRM = 0x200e;
const RLM = 0x200f;
const VS16 = 0xfe0f;
const BRAILLE_BLANK = 0x2800;
const TAG_BASE = 0x1f3f4;
const TAG_CANCEL = 0xe007f;

/** The five invisible characters that real text needs (Persian and Indic spelling, mixed
 * right-to-left and left-to-right text, emoji), and so are allowed in the places `contextProblem`
 * names and nowhere else. */
const CONTEXTUAL: ReadonlySet<number> = new Set([ZWNJ, ZWJ, LRM, RLM, VS16]);

/** At most this many joiners, selectors, direction marks, blank braille cells and subdivision
 * flags in one note, counted together: they show nothing of their own (or, for a flag, nothing
 * that tells the three flags apart on every platform), so this bounds what could be hidden in
 * them. Each one also needs a valid place (see `MemoryText`), so a run of them is refused. */
export const MEMORY_MAX_INVISIBLE = 32;

/** The three emoji subdivision flags of the Unicode standard (England, Scotland, Wales): the only
 * tag sequences allowed, so the tag characters carry no data. */
const FLAG_TAGS: ReadonlySet<string> = new Set(['gbeng', 'gbsct', 'gbwls']);

/** Everything that renders as nothing, or as nothing a reader could read: default-ignorable code
 * points (zero-width and joiner characters, bidi controls, variation selectors, the Hangul and
 * Khmer fillers, the combining grapheme joiner, the language tags, and the code points reserved
 * for more of them: U+2065, U+FFF0 to U+FFF8, U+E0080 to U+E00FF and U+E01F0 to U+E0FFF, which
 * show as nothing even though they are unassigned), all other format characters, private use,
 * lone surrogates and noncharacters. Each of these properties is the same on Node 22 and 24: a
 * property that Unicode defines over reserved ranges does not depend on which code points the
 * Node in use has already assigned. */
const NEVER_ALLOWED =
  /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cs}\p{Noncharacter_Code_Point}]/u;

/** Blank-looking characters that are none of the above. */
const BLANK_LOOKING: ReadonlySet<number> = new Set([
  0x1d159, // musical null notehead
]);

const isTag = (code: number): boolean => code >= 0xe0000 && code <= 0xe007f;

/** True for a character that is never allowed. The five contextual ones and the tag characters
 * pass here (a later step judges them in place). A code point that is merely unassigned (and not
 * default-ignorable) is not refused: it shows as a visible box, and whether a code point is
 * assigned depends on the Unicode tables of the Node version. */
const isAlwaysHidden = (code: number, char: string): boolean => {
  if (CONTEXTUAL.has(code) || isTag(code)) return false;
  return NEVER_ALLOWED.test(char) || BLANK_LOOKING.has(code);
};

const hasAlwaysHidden = (value: string): boolean =>
  [...value].some((char) => isAlwaysHidden(char.codePointAt(0) ?? 0, char));

// U+FE0F is a mark to Unicode, but it belongs to the emoji before it, not to a word.
const LETTER_OR_MARK = /^(?!\uFE0F)[\p{L}\p{M}]$/u;
const LETTER_NUMBER_PUNCT = /^[\p{L}\p{N}\p{P}]$/u;
const PICTOGRAPH = /^\p{Extended_Pictographic}$/u;
const EMOJI_MODIFIER = /^\p{Emoji_Modifier}$/u;
const KEYCAP_BASE = /^[0-9#*]$/u;
const SHOWS_SOMETHING = /^[\p{L}\p{N}\p{P}\p{S}]$/u;

/** Is the character (a one-code-point string) of the given kind? Undefined is nothing. */
const is = (re: RegExp, char: string | undefined): boolean => char !== undefined && re.test(char);

const FLAG_PROBLEM = 'tag characters are allowed only in the flags of England, Scotland and Wales';

/** The first problem with the invisible characters of an already flattened and trimmed note, or
 * null. The rules, per character, are in the doc of `MemoryText`. */
function contextProblem(value: string): string | null {
  const chars = [...value];
  const at = (i: number): string | undefined => chars[i];
  const codeAt = (i: number): number => at(i)?.codePointAt(0) ?? -1;
  let invisible = 0;
  let visible = false;
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i] as string;
    const code = char.codePointAt(0) ?? 0;
    const prev = at(i - 1);
    const next = at(i + 1);
    if (code === TAG_BASE && isTag(codeAt(i + 1))) {
      // A subdivision flag: the black flag, the tag letters, the cancel tag. Nothing else.
      let j = i + 1;
      let name = '';
      while (j < chars.length && isTag(codeAt(j)) && codeAt(j) !== TAG_CANCEL) {
        name += String.fromCharCode(codeAt(j) - 0xe0000);
        j += 1;
      }
      if (codeAt(j) !== TAG_CANCEL || !FLAG_TAGS.has(name)) return FLAG_PROBLEM;
      i = j;
      invisible += 1; // the flag counts once against the budget, tags and all
      visible = true;
      continue;
    }
    if (isTag(code)) return FLAG_PROBLEM;
    if (code === BRAILLE_BLANK) {
      invisible += 1;
      continue;
    }
    if (!CONTEXTUAL.has(code)) {
      if (is(SHOWS_SOMETHING, char)) visible = true;
      continue;
    }
    invisible += 1;
    // A joiner may also end a word: a letter or mark before it, a space and more text after it
    // (the word-final non-joiner of Urdu, the legacy Malayalam chillu). Never at the end of the note.
    const endsWord = next === ' ' && at(i + 2) !== undefined;
    if (code === ZWNJ) {
      if (!(is(LETTER_OR_MARK, prev) && (is(LETTER_OR_MARK, next) || endsWord))) {
        return 'a zero-width non-joiner is allowed only between two letters or at the end of a word';
      }
    } else if (code === ZWJ) {
      // Skip one emoji presentation selector or skin tone before the joiner.
      let base = prev;
      if (codeAt(i - 1) === VS16 || is(EMOJI_MODIFIER, base)) base = at(i - 2);
      const emoji = is(PICTOGRAPH, base) && is(PICTOGRAPH, next);
      const letters = is(LETTER_OR_MARK, prev) && (is(LETTER_OR_MARK, next) || endsWord);
      if (!emoji && !letters) {
        return 'a zero-width joiner is allowed only between two emoji or two letters, or at the end of a word';
      }
    } else if (code === VS16) {
      if (!(is(PICTOGRAPH, prev) || is(KEYCAP_BASE, prev))) {
        return 'an emoji selector is allowed only after an emoji';
      }
    } else {
      // Direction marks: inside the note, not doubled, next to a letter, digit, punctuation mark
      // or space.
      const isMark = (c: number): boolean => c === LRM || c === RLM;
      const edge = prev === undefined || next === undefined;
      const doubled = isMark(codeAt(i - 1)) || isMark(codeAt(i + 1));
      const anchored =
        is(LETTER_NUMBER_PUNCT, prev) ||
        is(LETTER_NUMBER_PUNCT, next) ||
        prev === ' ' ||
        next === ' ';
      if (edge || doubled || !anchored) {
        return 'a direction mark is allowed only inside the text, next to a letter, digit, punctuation mark or space';
      }
    }
  }
  if (invisible > MEMORY_MAX_INVISIBLE) {
    return `must not have more than ${MEMORY_MAX_INVISIBLE} joiners, selectors, direction marks, blank braille cells and flags in all`;
  }
  if (!visible) return 'must contain at least one letter, digit, symbol or punctuation mark';
  return null;
}

/**
 * The text of a memory entry. It is one line of plain text: at most 500 characters as sent (the
 * limit is checked on what was typed, before whitespace collapses, and again on the stored text),
 * every run of whitespace (a line break included) collapsed to one space, NFC-normalised, then
 * trimmed, 1 to 500 characters, no control characters and no lone surrogates. The stored text is
 * the normalised one, so the entry cannot start a second line (and so cannot pass for a second
 * entry) and "Alex  prefers mornings" and "Alex prefers mornings" are one note. Case and
 * punctuation are kept as written; `escapeForTeamNotes` (domain/memory.ts) neutralises the one
 * markup the prompt block cares about.
 *
 * A Member approves what they can see, so every character of a note must show something, or be
 * one of the few invisible characters that real writing needs, in a place where real writing uses
 * it. Refused outright: every default-ignorable code point (zero-width space, word joiner,
 * invisible operators, bidi embeddings, overrides and isolates, the Arabic letter mark, variation
 * selectors other than U+FE0F, the Hangul and Khmer fillers, the combining grapheme joiner,
 * language tags, and the unassigned code points reserved for more of them: U+2065, U+FFF0 to
 * U+FFF8, U+E0080 to U+E00FF, U+E01F0 to U+E0FFF, which show as nothing), every other format
 * character (byte order mark, soft hyphen), private-use code points, noncharacters, and the
 * blank-looking U+1D159. Unassigned code points that are not default-ignorable are not refused:
 * they show as a visible box, and which code points are assigned depends on the Unicode tables of
 * the Node in use. Five invisible characters, plus the blank braille cell U+2800 and the three
 * flags, are allowed, and at most 32 of them in all in one note (a flag counts once):
 * - ZWNJ U+200C: between two letters or marks (Persian, Kurdish), or after a letter or mark at
 *   the end of a word, before a space (Urdu);
 * - ZWJ U+200D: between two emoji (an emoji selector or skin tone may sit before it), between two
 *   letters or marks (Indic conjuncts), or at the end of a word like ZWNJ;
 * - U+FE0F: directly after an emoji, a digit, `#` or `*`;
 * - LRM U+200E and RLM U+200F: inside the note, not doubled, next to a letter, digit,
 *   punctuation mark or space (mixed right-to-left and left-to-right text);
 * - tag characters: only as the England, Scotland or Wales flag (the black flag, the tag letters
 *   "gbeng", "gbsct" or "gbwls", the cancel tag).
 * None may sit at an edge (U+FE0F excepted) or twice in a row, and a note needs at least one
 * letter, digit, symbol or punctuation mark of its own, so a note of joiners, selectors or blanks
 * is refused.
 */
export const MemoryText = z
  .string()
  .max(MEMORY_TEXT_MAX, `must be at most ${MEMORY_TEXT_MAX} characters as typed`)
  // Checked on the text as sent, so a byte order mark at an edge is refused, not trimmed away.
  .refine((v) => !hasAlwaysHidden(v), {
    message: 'must not contain invisible or formatting characters',
  })
  .overwrite(flattenWhitespace)
  .pipe(
    trimmedText(MEMORY_TEXT_MAX).superRefine((v, ctx) => {
      const problem = contextProblem(v);
      if (problem !== null) ctx.addIssue({ code: 'custom', message: problem });
    }),
  );

/** `memory.remember`: a new entry. */
export const memoryRememberInput = z.strictObject({ kind: MemoryKind, text: MemoryText });
export type MemoryRememberInput = z.infer<typeof memoryRememberInput>;

/** `memory.forget`: archives the entry (the runtime role cannot delete). */
export const memoryForgetInput = z.strictObject({ memoryId: Id });
export type MemoryForgetInput = z.infer<typeof memoryForgetInput>;
