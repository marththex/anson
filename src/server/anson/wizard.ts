/**
 * The project interview of wizard step 5 (design 5.2, 7.4; REQ-DRAFT-05, REQ-ACC-09#3): the chat
 * service of P3-27 run on one `wizard` conversation per person and board, with the `interview` task
 * (`tasks/interview.ts`) in place of `chat`. Everything that chat does applies here too: the stored
 * message, one run per thread, streaming, cancel, the time limit and the local replies (a paused
 * board, no planner model). What differs is in the task: at most 8 questions, `create_item` and
 * `remember` only, and every call a proposal.
 *
 * The step is available only while a planner model is connected (`status().available`); without
 * one the message endpoint answers with the "connect a model" notice and makes no call.
 */
import { commandError } from '../../shared/errors.js';
import type { CommandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import { poolQueryable } from '../commands/context.js';
import { insertWizardConversation } from '../db/conversations.js';
import { createChatService, questionsAsked } from './chat.js';
import type { ChatBoard, ChatDeps, ChatService, ChatUser, ConversationSummary } from './chat.js';
import { MAX_INTERVIEW_QUESTIONS } from './tasks/interview.js';
import { poolTierResolver } from './tiers.js';

export interface WizardStatus {
  /** A usable planner model is connected: the step is offered only then (REQ-ACC-09#3). */
  available: boolean;
  paused: boolean;
  /** The person's interview on this board, if they have started one. */
  conversationId: string | null;
  questions: { asked: number; left: number; max: number };
}

export interface WizardService extends ChatService {
  /** The person's live interview, made if there is none; `created` is false for an existing one. */
  start(
    board: ChatBoard,
    user: ChatUser,
  ): Promise<Result<{ conversation: ConversationSummary; created: boolean }, CommandError>>;
  status(board: ChatBoard, user: ChatUser): Promise<WizardStatus>;
}

export type WizardDeps = Omit<ChatDeps, 'thread'>;

export function createWizardService(deps: WizardDeps): WizardService {
  const chat = createChatService({ ...deps, thread: 'wizard' });
  const db = poolQueryable(deps.pool);
  const tiers = deps.tiers ?? poolTierResolver(deps.pool);
  return {
    ...chat,
    async start(board, user) {
      if (board.archived) return err(commandError('invalid_state', 'This board is archived.'));
      const live = await insertWizardConversation(deps.pool, {
        boardId: board.id,
        userId: user.userId,
      });
      if (!live.ok) return live;
      const made = await chat.createConversation(board, user);
      return made.ok ? ok({ conversation: made.value, created: live.value.created }) : made;
    },
    async status(board, user) {
      const rows = await db.query<{ id: string }>(
        `SELECT id FROM anson_conversations
          WHERE board_id = $1 AND user_id = $2 AND kind = 'wizard' AND archived_at IS NULL
          ORDER BY created_at, id LIMIT 1`,
        [board.id, user.userId],
      );
      const id = rows[0]?.id ?? null;
      const asked = await questionsAsked(db, board.id, user.userId);
      return {
        available: (await tiers('planner')) !== undefined,
        paused: board.ansonPaused,
        conversationId: id,
        questions: {
          asked,
          left: Math.max(0, MAX_INTERVIEW_QUESTIONS - asked),
          max: MAX_INTERVIEW_QUESTIONS,
        },
      };
    },
  };
}
