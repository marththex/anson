/**
 * The user's own chat message that a run answers (design 7.6): the only text the approval quote is
 * checked against. The type is branded, so the only way to make one is
 * `requestMessageFromStoredUserMessage`, which accepts a stored message of role `user` and nothing
 * else. A tool result, a comment, board text or a model reply cannot be typed in by accident.
 *
 * Callers (none yet): the chat service (P3-27) and the agent loop (P3-20) build it from the stored
 * `anson_messages` row of role `user` that started the run, and set it as `Actor.requestMessage`.
 * The write tools (P3-23) never touch it. Each of those tasks adds a test that a tool result or a
 * comment cannot end up in `requestMessage.text`.
 */

/** Every object the constructor made. A cast object literal is not in it. */
const made = new WeakSet<object>();

declare const userRequestMessageBrand: unique symbol;

export interface UserRequestMessage {
  readonly id: string;
  /** The person who typed the message. */
  readonly userId: string;
  readonly text: string;
  readonly [userRequestMessageBrand]: true;
}

/** The fields of a stored message (`anson_messages`) the constructor needs. */
export interface StoredMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'notice';
  /** The user who sent it: `anson_conversations.user_id` of a personal thread. */
  userId: string | null;
  /** The text the person typed (or the transcript of a voice message). */
  text: string;
}

/** The request message of a stored user message, or null for any other row. */
export function requestMessageFromStoredUserMessage(row: StoredMessage): UserRequestMessage | null {
  if (row.role !== 'user' || row.userId === null) return null;
  const message = { id: row.id, userId: row.userId, text: row.text } as UserRequestMessage;
  made.add(message);
  return Object.freeze(message);
}

/** True only for an object that `requestMessageFromStoredUserMessage` made (the brand, checked at
 * run time: `{...} as UserRequestMessage` is not). */
export function isUserRequestMessage(value: unknown): value is UserRequestMessage {
  return typeof value === 'object' && value !== null && made.has(value);
}
