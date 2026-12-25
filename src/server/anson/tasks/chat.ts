/**
 * The chat task (design 7.2, 7.3): a planner run that answers one stored user message in its own
 * thread and streams the reply. Its tools are not listed here: the run's tool access is made by
 * `createAnsonToolAccess` (a chat starts with the read and metrics groups and loads more on demand,
 * design 7.4), never by a list passed in by the caller.
 */
import type { TaskSpec } from '../run-types.js';

export const CHAT_TASK_NAME = 'chat';

export interface ChatTaskInput {
  boardKey: string;
  /** The thread the run answers in. A request run never exists without one (design 7.5). */
  conversationId: string;
  /** The stored `anson_messages` row of role `user` that the run answers (`Actor.requestMessage`). */
  messageId: string;
}

export function chatTask(input: ChatTaskInput): TaskSpec {
  return {
    name: CHAT_TASK_NAME,
    boardKey: input.boardKey,
    tier: 'planner',
    trigger: { type: 'request', ref: input.messageId },
    conversationId: input.conversationId,
    stream: true,
  };
}
