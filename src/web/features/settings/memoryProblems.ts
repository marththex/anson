import { MEMORY_MAX_INVISIBLE, MEMORY_TEXT_MAX } from '../../../shared/commands/memory.js';

/**
 * A memory-text validation message of the shared schema (or of the server, which uses the same
 * one) in plain words. Unknown messages are shown as they are, after "This note".
 */
export function memoryTextProblem(message: string): string {
  const m = message.trim();
  if (m === 'must not contain invisible or formatting characters') {
    return 'This note contains a hidden character (for example a zero-width space, a soft hyphen or a byte order mark). Delete it, or retype the note, so that every character can be seen.';
  }
  if (m.startsWith(`must not have more than ${MEMORY_MAX_INVISIBLE}`)) {
    return `This note has too many invisible characters (joiners, selectors, direction marks, blank braille cells and flags). At most ${MEMORY_MAX_INVISIBLE} are allowed in all.`;
  }
  if (m.startsWith('must contain at least one letter') || m === 'must not be blank') {
    return 'A note needs at least one visible character: a letter, a digit, a symbol or a punctuation mark.';
  }
  if (m.startsWith(`must be at most ${MEMORY_TEXT_MAX}`) || m.startsWith('Too big')) {
    return `A note can be at most ${MEMORY_TEXT_MAX} characters.`;
  }
  if (m.startsWith('Too small') || m.startsWith('Invalid input: expected string')) {
    return 'Type the note.';
  }
  if (m.startsWith('must not contain control characters')) {
    return 'This note contains a control character. Delete it, or retype the note.';
  }
  if (
    m.startsWith('a zero-width') ||
    m.startsWith('an emoji selector') ||
    m.startsWith('a direction mark')
  ) {
    return `This note has an invisible character in a place where it is not allowed (${m}). Delete it.`;
  }
  if (m.startsWith('tag characters')) {
    return 'This note has a hidden tag character. Only the flags of England, Scotland and Wales may use them. Delete it.';
  }
  return `This note is not valid: ${m}`;
}
