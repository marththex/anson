/**
 * Edit ratio of a draft (design 8.5, REQ-DRAFT-07#4): how far the text a person approved is from
 * the text Anson proposed, `levenshtein(proposed, final) / max(length)`, computed in code. Pure, no
 * dependencies; the warm-up and, later, the draft feedback read it.
 *
 * - **Which text.** The title, the description and the criteria are joined into one text,
 *   `title + "\n" + description + "\n" + criteria.join("\n")` (design 8.5; a missing description or
 *   list is empty), and one distance is taken over the two joined texts. This is not a sum of
 *   per-field ratios: a long description weighs more than a short title, which is what "how much
 *   of what Anson wrote did the person change" means. The separators are the same on both sides,
 *   so they never count as an edit, and a separator that appears inside a field can only blur a
 *   boundary by a character or two.
 * - **Length.** Counted in Unicode code points, not UTF-16 units, so an emoji or a character
 *   outside the BMP is one edit, not two. Two empty texts have ratio 0 (0/0 is 0, not NaN).
 * - **Speed.** The distance is Myers' bit-parallel algorithm in blocks of 32 rows (Hyyrö's
 *   formulation), `O(n * ceil(m / 32))` time and `O(m)` memory for any alphabet, after the common
 *   prefix and suffix are cut off (an edit is usually local, so most texts shrink to a sliver).
 *   Two 40,000-character texts that share nothing take well under a second.
 * - **Bound.** Each text is cut to its first `MAX_EDIT_TEXT_LENGTH` (100,000) code points before
 *   anything is compared, and the ratio divides by the longer of the cut texts. The commands that
 *   feed this (`item.create`: title 200, description 20,000, 30 criteria of 300) are far below the
 *   bound; it only stops a text from a future caller from taking unbounded time.
 */

/** Each text is cut to this many code points before it is compared (see the header). */
export const MAX_EDIT_TEXT_LENGTH = 100_000;

/** The parts of a draft that the ratio looks at. */
export interface DraftFields {
  title: string;
  description?: string | null;
  /** The text of each criterion, in order. */
  criteria?: readonly string[] | null;
}

/** A text to compare: a plain string, or the fields of a draft (joined by `draftText`). */
export type EditText = string | DraftFields;

/** The distance and the length it is divided by: the exact fraction behind a ratio. */
export interface EditFraction {
  /** Levenshtein distance in code points. */
  distance: number;
  /** The longer text's length in code points (0 for two empty texts). */
  length: number;
}

/** The one text of a draft: `title + "\n" + description + "\n" + criteria.join("\n")`. */
export function draftText(draft: DraftFields): string {
  return `${draft.title}\n${draft.description ?? ''}\n${(draft.criteria ?? []).join('\n')}`;
}

const textOf = (value: EditText): string => (typeof value === 'string' ? value : draftText(value));

/** The code points of a text, cut to the bound. */
function codePoints(text: string): Int32Array {
  const out = new Int32Array(Math.min(text.length, MAX_EDIT_TEXT_LENGTH));
  let n = 0;
  for (let i = 0; i < text.length && n < MAX_EDIT_TEXT_LENGTH; n += 1) {
    const cp = text.codePointAt(i) ?? 0;
    out[n] = cp;
    i += cp > 0xffff ? 2 : 1;
  }
  return out.subarray(0, n);
}

const WORD = 32;

/**
 * Levenshtein distance of two code point arrays (insert, delete and substitute cost 1): Myers'
 * bit-vector algorithm, blocked by 32 rows. `pattern` is the shorter one (it sets the block count
 * and the memory); the cost is `text.length * ceil(pattern.length / 32)` block steps.
 */
function distanceOf(a: Int32Array, b: Int32Array): number {
  // Cut the common prefix and suffix: they never change the distance.
  let start = 0;
  const min = Math.min(a.length, b.length);
  while (start < min && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }
  const x = a.subarray(start, endA);
  const y = b.subarray(start, endB);
  if (x.length === 0) return y.length;
  if (y.length === 0) return x.length;
  const [pattern, text] = x.length <= y.length ? [x, y] : [y, x];

  const m = pattern.length;
  const blocks = Math.ceil(m / WORD);
  // The match masks, sparse: for each symbol the blocks it occurs in and the mask there. A text
  // symbol scatters its masks into `eq` before the block loop and clears them after, so the
  // memory is `O(m)` however many different symbols there are.
  const occurs = new Map<number, { blocks: number[]; masks: number[] }>();
  for (let i = 0; i < m; i += 1) {
    const symbol = pattern[i] as number;
    const block = i >>> 5;
    const bit = 1 << (i & 31);
    let entry = occurs.get(symbol);
    if (entry === undefined) {
      entry = { blocks: [], masks: [] };
      occurs.set(symbol, entry);
    }
    const last = entry.blocks.length - 1;
    if (last >= 0 && entry.blocks[last] === block)
      entry.masks[last] = (entry.masks[last] ?? 0) | bit;
    else {
      entry.blocks.push(block);
      entry.masks.push(bit);
    }
  }

  const pv = new Int32Array(blocks).fill(-1); // vertical +1 deltas: D[i][0] = i
  const mv = new Int32Array(blocks); // vertical -1 deltas
  const eq = new Int32Array(blocks);
  const lastBit = 1 << ((m - 1) & 31); // the row m of the last block
  let score = m; // D[m][0]

  for (let j = 0; j < text.length; j += 1) {
    const entry = occurs.get(text[j] as number);
    if (entry !== undefined) {
      for (let k = 0; k < entry.blocks.length; k += 1) {
        eq[entry.blocks[k] as number] = entry.masks[k] as number;
      }
    }
    let hin = 1; // the top row is D[0][j] = j, so the horizontal delta entering block 0 is +1
    for (let b = 0; b < blocks; b += 1) {
      const pvb = pv[b] as number;
      const mvb = mv[b] as number;
      let e = eq[b] as number;
      const hinNeg = hin < 0 ? 1 : 0;
      const xv = e | mvb;
      e |= hinNeg;
      const xh = (((e & pvb) + pvb) ^ pvb) | e | 0;
      let ph = mvb | ~(xh | pvb);
      let mh = pvb & xh;
      let hout = 0;
      if (b === blocks - 1) {
        // The last block may hold fewer than 32 rows: read the delta of its last real row.
        if (ph & lastBit) score += 1;
        if (mh & lastBit) score -= 1;
      }
      if (ph & 0x80000000) hout = 1;
      if (mh & 0x80000000) hout = -1;
      ph <<= 1;
      mh <<= 1;
      if (hin < 0) mh |= 1;
      else if (hin > 0) ph |= 1;
      pv[b] = mh | ~(xv | ph);
      mv[b] = ph & xv;
      hin = hout;
    }
    if (entry !== undefined) {
      for (let k = 0; k < entry.blocks.length; k += 1) eq[entry.blocks[k] as number] = 0;
    }
  }
  return score;
}

/** The distance and the divisor behind `editRatio`, for a caller that must compare exactly. */
export function editFraction(original: EditText, final: EditText): EditFraction {
  const a = codePoints(textOf(original));
  const b = codePoints(textOf(final));
  const length = Math.max(a.length, b.length);
  return { distance: length === 0 ? 0 : distanceOf(a, b), length };
}

/** Levenshtein distance between two texts in code points. */
export function editDistance(original: EditText, final: EditText): number {
  return editFraction(original, final).distance;
}

/**
 * `levenshtein(original, final) / max(length)`, from 0 (identical) to 1 (nothing in common). Two
 * empty texts are 0. A draft is compared as `draftText` (see the header).
 */
export function editRatio(original: EditText, final: EditText): number {
  const { distance, length } = editFraction(original, final);
  return length === 0 ? 0 : distance / length;
}
