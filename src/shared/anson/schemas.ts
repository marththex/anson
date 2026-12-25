/**
 * What the sub-task tools of Anson ask a model for (design 7.2, 7.4; REQ-DRAFT-02, REQ-DRAFT-04):
 * a story draft from the writer tier, a list of tasks from the triage tier, and a written summary
 * from the writer tier. The schemas are static (no board text in an `enum` or a description: in
 * prompt-only mode the whole schema is copied into the system prompt), so `toStrictSchema` can
 * write them for native structured output, and Zod then validates what comes back.
 */
import { z } from 'zod';
import { POINTS_SCALE, trimmedMultilineText, trimmedText } from '../commands/common.js';

/** A draft has 3 to 8 acceptance criteria (REQ-DRAFT-02#1). */
export const MIN_CRITERIA = 3;
export const MAX_CRITERIA = 8;
/** Longest title of an item. */
export const MAX_DRAFT_TITLE = 200;

export const StoryDraft = z.strictObject({
  title: trimmedText(MAX_DRAFT_TITLE),
  description: trimmedMultilineText(8000),
  criteria: z.array(trimmedText(300)).min(MIN_CRITERIA).max(MAX_CRITERIA),
  /** On the board's scale (`POINTS_SCALE`). */
  points: z.literal(POINTS_SCALE),
  labels: z.array(trimmedText(30)).max(10),
});
export type StoryDraft = z.infer<typeof StoryDraft>;

/** Most tasks one extraction returns (a tool result shows 25 rows at most). */
export const MAX_EXTRACTED_TASKS = 25;

export const ExtractedTask = z.strictObject({
  title: trimmedText(200),
  notes: trimmedMultilineText(1000).optional(),
  assigneeHint: trimmedText(100).optional(),
  dueHint: trimmedText(100).optional(),
});
export type ExtractedTask = z.infer<typeof ExtractedTask>;

export const ExtractedTasks = z.strictObject({
  tasks: z.array(ExtractedTask).max(MAX_EXTRACTED_TASKS),
});
export type ExtractedTasks = z.infer<typeof ExtractedTasks>;

/** The writer's summary is Markdown in one field, so it is validated like any other output. */
export const SummaryText = z.strictObject({ markdown: trimmedMultilineText(6000) });
export type SummaryText = z.infer<typeof SummaryText>;
