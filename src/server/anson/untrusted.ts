/**
 * Untrusted data in a prompt (design 7.5, REQ-TOOL-05, REQ-TOOL-08): every item title, description,
 * comment, retro text, chat text by others, transcript and rejection reason a prompt or a tool
 * result quotes goes through `untrusted`, so the model can tell data from instructions.
 *
 *   <untrusted source="item:ANS-12:description">…content…</untrusted>
 *
 * Inside the content, an opening or closing `untrusted` tag (and a `team_notes` one, so data cannot
 * fake the notes block either) is escaped to `<\untrusted` / `<\/untrusted`, in any case, with
 * any spacing, in its NFKC look-alikes (full-width letters, compatibility brackets), with joiners,
 * direction marks or any other invisible character inside, or with an HTML-entity `<` (see
 * `escapeTags`). The source goes into a quoted attribute, so it is cut down to a short name of
 * plain characters first: nothing in it can close the attribute or the tag.
 */
import { escapeTags } from '../domain/escape-tags.js';

/** The tags that data inside a block may never write. */
const FRAMING_TAGS = ['untrusted', 'team_notes'] as const;

export const MAX_SOURCE_LENGTH = 120;

/**
 * A source label that is safe inside `source="..."`: NFKC-folded, invisible characters removed,
 * every character outside letters, digits and `: . _ - / # @` turned into `_`, at most 120
 * characters. An empty result becomes `unknown`.
 */
export function safeSource(source: string): string {
  const folded = source
    .normalize('NFKC')
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\uFE00-\uFE0F]/gu, '');
  const plain = folded.replace(/[^A-Za-z0-9:._\-/#@]/g, '_').slice(0, MAX_SOURCE_LENGTH);
  return plain === '' ? 'unknown' : plain;
}

/** The content of a data block with every framing tag neutralised. */
export function escapeUntrusted(text: string): string {
  return escapeTags(text, FRAMING_TAGS);
}

/** Wraps data written by a person (or read from outside) in an `<untrusted>` block. */
export function untrusted(source: string, text: string): string {
  return `<untrusted source="${safeSource(source)}">${escapeUntrusted(text)}</untrusted>`;
}
