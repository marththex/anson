/**
 * The text extraction of the `triage_text` row (design 7.4, REQ-DRAFT-04): the triage tier reads
 * pasted notes or a transcript and answers with JSON, `{tasks: [{title, notes?, assigneeHint?,
 * dueHint?}]}`, validated with `ExtractedTasks`. The `extract_tasks` tool runs it as a silent child
 * run (`runSubtask`, named `extract_tasks`); the planner then creates the Tasks (or proposals) with
 * `create_item`. The pasted text is data: it goes in an `<untrusted>` block, the model has no tools
 * in this call, and what comes back is wrapped again before the planner sees it.
 */
import { ExtractedTasks } from '../../../shared/anson/schemas.js';
import { untrusted } from '../untrusted.js';
import { SUBTASK_DATA_RULE } from './writer.js';
import type { SubtaskSpec } from './writer.js';

export const TRIAGE_TEXT_SYSTEM = `You pull the tasks out of pasted notes or a transcript for a scrum team's board.
Return a JSON object {"tasks": [...]}. Each task has a title (an action, at most 200 characters) and may have notes, assigneeHint (a name or role the text mentions, never a guess) and dueHint (a date or phrase the text mentions, as written). Leave a field out when the text does not say. Do not invent tasks; an empty list is a valid answer.
${SUBTASK_DATA_RULE}`;

/** The sub-task of one pasted text: the triage tier, the fixed prompt, the text wrapped as data. */
export function extractTasksSpec(text: string): SubtaskSpec<typeof ExtractedTasks> {
  return {
    name: 'extract_tasks',
    tier: 'triage',
    system: TRIAGE_TEXT_SYSTEM,
    input: `Text:\n${untrusted('pasted_text', text)}`,
    schema: { name: 'ExtractedTasks', schema: ExtractedTasks },
  };
}
