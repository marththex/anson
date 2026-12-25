import { z } from 'zod';
import { Id } from './common.js';

/** A dismissed suggestion is not made again for this many days (design 8.5, REQ-AUTO-11#3). */
export const SUGGESTION_SNOOZE_DAYS = 30;

/** `suggestion.decide` (Owner): accept a suggestion to let Anson do an action type automatically,
 * or dismiss it. */
export const suggestionDecideInput = z.strictObject({ suggestionId: Id, accept: z.boolean() });
export type SuggestionDecideInput = z.infer<typeof suggestionDecideInput>;
