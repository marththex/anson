import { z } from 'zod';
import { Id } from './common.js';

/** `rank.rebalance` (system actor only): renumbers the board's item ranks. No input. */
export const rankRebalanceInput = z.strictObject({});
export type RankRebalanceInput = z.infer<typeof rankRebalanceInput>;

/** `undo.event`: `eventId` is `events.id`, a positive integer. */
export const undoEventInput = z.strictObject({ eventId: z.int().min(1) });
export type UndoEventInput = z.infer<typeof undoEventInput>;

/** `undo.run`: every undoable event of one Anson run. */
export const undoRunInput = z.strictObject({ runId: Id });
export type UndoRunInput = z.infer<typeof undoRunInput>;
