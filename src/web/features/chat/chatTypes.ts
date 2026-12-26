/** What the chat endpoints answer (design 5.2, `anson/chat.ts`). */

export interface ConversationSummary {
  id: string;
  kind: 'chat' | 'wizard' | 'board';
  title: string;
  createdAt: string;
  updatedAt: string;
}

/** One stored row of a thread. Reasoning items are never sent. */
export interface ThreadMessage {
  id: string;
  seq: number;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  runId: string | null;
  text?: string;
  /** The run stopped before this answer was finished. */
  partial?: true;
  link?: { href: string; label: string };
  tool?: { callId: string; name: string; status: string; line: string; detail: string };
}

export interface ConversationThread {
  conversation: ConversationSummary;
  messages: ThreadMessage[];
}

/** How a run ended, from the `done` frame (`RunStatus`). */
export type RunStatus = 'succeeded' | 'failed' | 'cancelled' | 'budget_exceeded' | 'paused';

export const RUN_STATUSES: readonly string[] = [
  'succeeded',
  'failed',
  'cancelled',
  'budget_exceeded',
  'paused',
];
