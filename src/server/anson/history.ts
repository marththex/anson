/**
 * Conversation history as the loop replays it (design 7.9): the stored parts of `anson_messages`
 * rows, the turns a run builds, and the rules that keep a replayed prompt valid.
 *
 * - Encrypted reasoning items are only valid for the provider and model that wrote them, so a
 *   stored reasoning part carries its origin and is dropped on replay when the tier now maps to
 *   another provider or model (`forTarget`; P3-07 review B L2).
 * - A tool result is only valid after the assistant turn that called it, and a tool call is only
 *   valid with its result. Trimming from the front, or a run that stopped between the two writes,
 *   must never leave one without the other (`repairToolPairs`, `trimToFit`; P3-07 review B L8).
 *
 * Everything here is pure.
 */
import type {
  AssistantMessage,
  CanonicalMessage,
  CanonicalToolCall,
  ToolMessage,
  UserMessage,
} from '../providers/types.js';

/** The provider and model that wrote a reply (and its opaque reasoning items). */
export interface Origin {
  providerId: string;
  model: string;
}

/** An assistant turn with where it came from. */
export interface RunAssistantMessage extends AssistantMessage {
  origin?: Origin;
}

export type RunMessage = UserMessage | RunAssistantMessage | ToolMessage;

/** The parts stored in `anson_messages.content`. Unknown parts (cards, proposal refs) are skipped on replay. */
export type StoredPart =
  | {
      type: 'text';
      text: string;
      /** The run stopped before this answer was finished. */ partial?: true;
    }
  | { type: 'link'; href: string; label: string }
  | { type: 'tool_call'; id: string; name: string; arguments: unknown }
  | { type: 'tool_result'; callId: string; name?: string; content: string; status?: string }
  | { type: 'reasoning'; providerId: string; model: string; items: unknown[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The parts of a stored `content` value that we know, in order. Anything else is ignored. */
export function storedParts(content: unknown): StoredPart[] {
  const list = Array.isArray(content) ? (content as unknown[]) : [content];
  const parts: StoredPart[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push({ type: 'text', text: item.text });
    } else if (
      item.type === 'tool_call' &&
      typeof item.id === 'string' &&
      typeof item.name === 'string'
    ) {
      parts.push({ type: 'tool_call', id: item.id, name: item.name, arguments: item.arguments });
    } else if (
      item.type === 'tool_result' &&
      typeof item.callId === 'string' &&
      typeof item.content === 'string'
    ) {
      parts.push({
        type: 'tool_result',
        callId: item.callId,
        content: item.content,
        ...(typeof item.name === 'string' ? { name: item.name } : {}),
        ...(typeof item.status === 'string' ? { status: item.status } : {}),
      });
    } else if (
      item.type === 'reasoning' &&
      typeof item.providerId === 'string' &&
      typeof item.model === 'string' &&
      Array.isArray(item.items)
    ) {
      parts.push({
        type: 'reasoning',
        providerId: item.providerId,
        model: item.model,
        items: item.items as unknown[],
      });
    }
  }
  return parts;
}

/** The text a person typed in a stored message: its text parts joined. */
export function textOf(content: unknown): string {
  return storedParts(content)
    .flatMap((p) => (p.type === 'text' ? [p.text] : []))
    .join('\n');
}

/** The parts to store for an assistant turn: its text, its calls, then its reasoning with origin. */
export function assistantParts(
  message: Pick<RunAssistantMessage, 'text' | 'toolCalls' | 'reasoning'>,
  origin: Origin,
): StoredPart[] {
  const parts: StoredPart[] = [];
  if (message.text !== '') parts.push({ type: 'text', text: message.text });
  for (const call of message.toolCalls ?? []) {
    parts.push({ type: 'tool_call', id: call.id, name: call.name, arguments: call.arguments });
  }
  if (message.reasoning !== undefined && message.reasoning.length > 0) {
    parts.push({
      type: 'reasoning',
      providerId: origin.providerId,
      model: origin.model,
      items: message.reasoning,
    });
  }
  return parts;
}

/** The turns one stored row stands for. `notice` rows are for the person, never for the model. */
export function messagesFromRow(row: { role: string; content: unknown }): RunMessage[] {
  const parts = storedParts(row.content);
  if (row.role === 'user') {
    const text = parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n');
    return [{ role: 'user', content: text }];
  }
  if (row.role === 'assistant') {
    const toolCalls: CanonicalToolCall[] = [];
    let text = '';
    let reasoning: unknown[] | undefined;
    let origin: Origin | undefined;
    for (const part of parts) {
      if (part.type === 'text') text += text === '' ? part.text : `\n${part.text}`;
      else if (part.type === 'tool_call') {
        toolCalls.push({ id: part.id, name: part.name, arguments: part.arguments });
      } else if (part.type === 'reasoning') {
        reasoning = [...(reasoning ?? []), ...part.items];
        origin = { providerId: part.providerId, model: part.model };
      }
    }
    const message: RunAssistantMessage = { role: 'assistant', text };
    if (toolCalls.length > 0) message.toolCalls = toolCalls;
    if (reasoning !== undefined) {
      message.reasoning = reasoning;
      if (origin !== undefined) message.origin = origin;
    }
    return [message];
  }
  if (row.role === 'tool') {
    return parts.flatMap((p): RunMessage[] =>
      p.type === 'tool_result' ? [{ role: 'tool', callId: p.callId, content: p.content }] : [],
    );
  }
  return [];
}

/**
 * The turns as the target provider and model may be sent them: an assistant turn keeps its
 * reasoning items only when it came from exactly this provider and model; a turn with no recorded
 * origin loses them too (nobody can say they are valid). The `origin` field never reaches the
 * request.
 */
export function forTarget(messages: readonly RunMessage[], target: Origin): CanonicalMessage[] {
  return messages.map((message): CanonicalMessage => {
    if (message.role !== 'assistant') return message;
    const { origin, reasoning, ...rest } = message;
    const keep =
      reasoning !== undefined &&
      origin !== undefined &&
      origin.providerId === target.providerId &&
      origin.model === target.model;
    return keep ? { ...rest, reasoning } : rest;
  });
}

/**
 * Makes a turn list valid for a provider: a tool message stays only right after an assistant turn
 * that called it (and each call is answered once), and a call without a result is taken off its
 * assistant turn (the turn itself goes when nothing else is left in it). Order is kept.
 */
export function repairToolPairs<M extends RunMessage | CanonicalMessage>(
  messages: readonly M[],
): M[] {
  const out: M[] = [];
  let i = 0;
  while (i < messages.length) {
    const message = messages[i] as M;
    if (message.role === 'tool') {
      i++; // a result with no call before it (its turn was trimmed away)
      continue;
    }
    if (message.role !== 'assistant' || message.toolCalls === undefined) {
      out.push(message);
      i++;
      continue;
    }
    // The tool messages that follow directly are the results of this turn.
    const results: ToolMessage[] = [];
    let j = i + 1;
    while (j < messages.length && (messages[j] as M).role === 'tool') {
      results.push(messages[j] as unknown as ToolMessage);
      j++;
    }
    const declared = new Set(message.toolCalls.map((c) => c.id));
    const answered = new Set<string>();
    const keptResults: ToolMessage[] = [];
    for (const result of results) {
      if (declared.has(result.callId) && !answered.has(result.callId)) {
        answered.add(result.callId);
        keptResults.push(result);
      }
    }
    const calls = message.toolCalls.filter((c) => answered.has(c.id));
    const turn = { ...message } as M & { toolCalls?: CanonicalToolCall[] };
    if (calls.length > 0) turn.toolCalls = calls;
    else delete turn.toolCalls;
    const empty = calls.length === 0 && message.text === '';
    if (!empty) out.push(turn);
    for (const result of keptResults) out.push(result as unknown as M);
    i = j;
  }
  return out;
}

/**
 * Drops the oldest turns until `fits` says the rest does, and never splits a tool call from its
 * result: the list always starts at a user turn, and a result is never kept without its call. The
 * newest user turn is always kept (the request being answered). When even that does not fit, the
 * smallest valid list is returned and the caller reports the overflow. `messages` is not changed.
 */
export function trimToFit(
  messages: readonly RunMessage[],
  fits: (candidate: RunMessage[]) => boolean,
): RunMessage[] {
  let lastUser = -1;
  for (let k = messages.length - 1; k >= 0; k--) {
    if ((messages[k] as RunMessage).role === 'user') {
      lastUser = k;
      break;
    }
  }
  const most = lastUser === -1 ? 0 : lastUser;
  let candidate: RunMessage[] = [];
  for (let drop = 0; drop <= most; drop++) {
    candidate = validStart(repairToolPairs(messages.slice(drop)));
    if (fits(candidate)) return candidate;
  }
  return candidate;
}

/** A replayed history starts at a user turn: some providers refuse a first assistant turn. */
export function validStart(messages: RunMessage[]): RunMessage[] {
  const first = messages.findIndex((m) => m.role === 'user');
  return first <= 0 ? messages : messages.slice(first);
}
