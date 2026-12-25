/**
 * The draft task (design 7.4, REQ-DRAFT-01 to 04): a planner run that turns one request into one
 * item. It is the same loop as the chat with the fixed tool row of `draft` (reads, `draft_story_text`,
 * `create_item`; `find_similar_stories` arrives with Phase 6) and one create at most
 * (`task-limits.ts`). A chat run does its own drafting through the `items` group (pre-granted by the
 * keywords of the message, `pregrant.ts`), because a breakdown or an extraction creates several items.
 * The draft fallback (`draft-fallback.ts`) applies to both.
 */
import type { TaskSpec } from '../run-types.js';
import { TASK_TOOLS } from '../tools/groups.js';

export const DRAFT_TASK_NAME = 'draft';

export interface DraftTaskInput {
  boardKey: string;
  conversationId: string;
  /** The stored user message that asked for the draft (`Actor.requestMessage`). */
  messageId: string;
}

export function draftTask(input: DraftTaskInput): TaskSpec {
  return {
    name: DRAFT_TASK_NAME,
    boardKey: input.boardKey,
    tier: 'planner',
    trigger: { type: 'request', ref: input.messageId },
    conversationId: input.conversationId,
    tools: TASK_TOOLS.draft,
    stream: true,
  };
}
