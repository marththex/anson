import { z } from 'zod';
import {
  AUTONOMY_ACTION_TYPES,
  AUTONOMY_LEVELS,
  AUTONOMY_MODES,
  isLevelAllowed,
} from '../autonomy.js';
import { Id } from './common.js';

/** Budget bounds of design 4.3 (tokens). */
export const BUDGET_RUN_TOKENS = { min: 1000, max: 2_000_000 } as const;
export const BUDGET_DAY_TOKENS = { min: 10_000, max: 200_000_000 } as const;

export const autonomySetModeInput = z.strictObject({ mode: z.enum(AUTONOMY_MODES) });
export type AutonomySetModeInput = z.infer<typeof autonomySetModeInput>;

/** One cell of the matrix. `viaSuggestionId` is set when accepting an earned-autonomy suggestion
 * (design 8.5). `remember` accepts only `ask` or `never` (design 8.1). */
export const autonomySetLevelInput = z
  .strictObject({
    actionType: z.enum(AUTONOMY_ACTION_TYPES),
    level: z.enum(AUTONOMY_LEVELS),
    viaSuggestionId: Id.optional(),
  })
  .refine((v) => isLevelAllowed(v.actionType, v.level), {
    path: ['level'],
    message: 'remember accepts only ask or never',
  });
export type AutonomySetLevelInput = z.infer<typeof autonomySetLevelInput>;

export const budgetSetInput = z.strictObject({
  runTokens: z.int().min(BUDGET_RUN_TOKENS.min).max(BUDGET_RUN_TOKENS.max),
  dayTokens: z.int().min(BUDGET_DAY_TOKENS.min).max(BUDGET_DAY_TOKENS.max),
});
export type BudgetSetInput = z.infer<typeof budgetSetInput>;

/** `anson.pause` and `anson.resume` take no input. */
export const ansonPauseInput = z.strictObject({});
export type AnsonPauseInput = z.infer<typeof ansonPauseInput>;
