/**
 * Neutralises the tags that frame data inside a prompt (`<untrusted ...>`, `<team_notes>`), so text
 * quoted between them can never close the block or open a look-alike of it (design 7.5).
 *
 * Matching is done on a *skeleton* of the text, not on the text itself: every code point is folded
 * with NFKC (full-width `＜／ｔｅａｍ＿ｎｏｔｅｓ`, small and compatibility forms become ASCII), format
 * characters (`Cf`: zero-width space, joiners U+200C and U+200D, direction marks U+200E and U+200F,
 * soft hyphen, tag characters), default-ignorable code points and variation selectors (U+FE00 to
 * U+FE0F) are dropped, and case is ignored. A tag written with any of those, with any whitespace
 * between `<`, `/` and the name, or with its `<` as an HTML entity (`&lt;`, `&#60;`, `&#x3c;`) or a
 * `\u003c` escape, is found. Folding is per code point, so it never finds less than whole-string
 * NFKC would for an ASCII tag name.
 *
 * Each match is replaced by `<\` (then `/` for a closing tag, then the name as folded): the
 * result holds no tag in any variant, and escaping it again changes nothing.
 */

/** One code point of the original text and the folded characters it contributes. */
interface Folded {
  skeleton: string;
  /** For each UTF-16 unit of `skeleton`: the offset in the original where its code point starts. */
  starts: number[];
  /** And where it ends (exclusive). */
  ends: number[];
}

const IGNORED = /^[\p{Cf}\p{Default_Ignorable_Code_Point}\uFE00-\uFE0F]+$/u;
// A control character that is not whitespace is invisible too (\u0001 between `<` and the name).
const INVISIBLE_CONTROL = /^(?![\t\n\v\f\r])\p{Cc}$/u;

/**
 * Characters that NFKC leaves alone but that read as a slash or as a Latin letter of a tag name
 * (the slash look-alikes, and the Cyrillic and Greek letters that share a shape with Latin ones).
 * This is not the full Unicode confusables table: other scripts' look-alikes are a known limit,
 * and the defence behind this one is that data is never an instruction.
 */
const LOOK_ALIKES: Readonly<Record<string, string>> = {
  // slashes
  '\u2215': '/',
  '\u2044': '/',
  '\u29F8': '/',
  '\u2571': '/',
  '\u27CB': '/',
  '\u3033': '/',
  // Cyrillic, lower case then upper case
  '\u0430': 'a',
  '\u0435': 'e',
  '\u043E': 'o',
  '\u0440': 'p',
  '\u0441': 'c',
  '\u0443': 'y',
  '\u0445': 'x',
  '\u0455': 's',
  '\u0456': 'i',
  '\u0458': 'j',
  '\u0501': 'd',
  '\u0442': 't',
  '\u0410': 'A',
  '\u0415': 'E',
  '\u041E': 'O',
  '\u0420': 'P',
  '\u0421': 'C',
  '\u0422': 'T',
  '\u0425': 'X',
  '\u0405': 'S',
  '\u0406': 'I',
  '\u0408': 'J',
  '\u041C': 'M',
  '\u041D': 'H',
  // Greek
  '\u03BF': 'o',
  '\u03C1': 'p',
  '\u03C5': 'u',
  '\u03BD': 'v',
  '\u03B7': 'n',
  '\u03C4': 't',
  '\u03B1': 'a',
  '\u03B5': 'e',
  '\u0391': 'A',
  '\u0395': 'E',
  '\u039F': 'O',
  '\u03A1': 'P',
  '\u03A4': 'T',
  '\u039D': 'N',
  '\u039C': 'M',
  '\u03A5': 'Y',
  '\u03A7': 'X',
  // Latin small capitals and a few Latin letters of other blocks
  '\u1D1B': 't',
  '\u1D1C': 'u',
  '\u1D00': 'a',
  '\u1D07': 'e',
  '\u0131': 'i',
  '\u0237': 'j',
};

function fold(text: string): Folded {
  let skeleton = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;
  for (const ch of text) {
    const next = offset + ch.length;
    const folded = LOOK_ALIKES[ch] ?? ch.normalize('NFKC');
    if (!IGNORED.test(folded) && !INVISIBLE_CONTROL.test(folded)) {
      for (const unit of folded) {
        for (let k = 0; k < unit.length; k++) {
          starts.push(offset);
          ends.push(next);
        }
        skeleton += unit;
      }
    }
    offset = next;
  }
  return { skeleton, starts, ends };
}

// `<` in any of the forms a model could read as one. Whitespace between the parts is any space
// (after folding) or the blank braille cell.
const OPEN = String.raw`(?:<|&lt;?|&#0*60;?|&#x0*3c;?|\\u003c|\\x3c)`;
const GAP = String.raw`[\s\u2800]*`;

/** Escapes every opening and closing tag of the named elements in `text` (see the file comment). */
export function escapeTags(text: string, names: readonly string[]): string {
  if (text === '' || names.length === 0) return text;
  const alternatives = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  // One gap before the slash and one after it; with no slash a single gap, so a run of whitespace
  // can only be split one way and matching stays linear (a `<` followed by 200,000 spaces is fast).
  const pattern = new RegExp(`${OPEN}${GAP}(?:(/)${GAP})?(${alternatives})`, 'giu');
  const { skeleton, starts, ends } = fold(text);
  let out = '';
  let cursor = 0;
  for (const match of skeleton.matchAll(pattern)) {
    const first = match.index;
    const last = first + match[0].length - 1;
    const from = starts[first] as number;
    const to = ends[last] as number;
    if (from < cursor) continue;
    out += `${text.slice(cursor, from)}<\\${match[1] ?? ''}${match[2] ?? ''}`;
    cursor = to;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}
