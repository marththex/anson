import type { ThreadMessage } from './chatTypes.js';
import type { LiveRun } from './useRunStream.js';
import { safePath } from './shared.js';

/** One line of the chat log, already reduced to what is drawn. */
export type ChatEntry =
  | { kind: 'user'; id: string; text: string }
  | {
      kind: 'assistant';
      id: string;
      text: string;
      /** Streamed text that a `retract` may still replace; the stored answer is authoritative. */
      provisional?: true;
      /** The run stopped before the answer was finished. */
      partial?: true;
      link?: { href: string; label: string };
    }
  | {
      kind: 'tool';
      id: string;
      line: string;
      status: 'started' | 'done' | 'error';
      /** The stored result, shown when the line is opened. Absent while the run is live. */
      detail?: string;
    }
  | { kind: 'notice'; id: string; text: string; link?: { href: string; label: string } }
  | { kind: 'working'; id: string; text: string };

function toolStatus(value: string): 'started' | 'done' | 'error' {
  return value === 'error' || value === 'started' ? value : 'done';
}

function linkOf(
  link: { href: string; label: string } | undefined,
): { href: string; label: string } | undefined {
  const href = link === undefined ? undefined : safePath(link.href);
  return link === undefined || href === undefined ? undefined : { href, label: link.label };
}

/** The stored thread, then whatever the run in flight has shown that the thread does not hold yet. */
export function buildEntries(
  messages: readonly ThreadMessage[],
  live: LiveRun | undefined,
): ChatEntry[] {
  const entries: ChatEntry[] = [];
  for (const message of messages) {
    const link = linkOf(message.link);
    if (message.role === 'user') {
      entries.push({ kind: 'user', id: message.id, text: message.text ?? '' });
    } else if (message.role === 'assistant') {
      if (message.text === undefined || message.text === '') continue; // a tool-call-only turn
      entries.push({
        kind: 'assistant',
        id: message.id,
        text: message.text,
        ...(message.partial ? { partial: true as const } : {}),
        ...(link ? { link } : {}),
      });
    } else if (message.role === 'tool') {
      if (message.tool === undefined) continue;
      entries.push({
        kind: 'tool',
        id: message.id,
        line: message.tool.line,
        status: toolStatus(message.tool.status),
        detail: message.tool.detail,
      });
    } else {
      entries.push({
        kind: 'notice',
        id: message.id,
        text: message.text ?? '',
        ...(link ? { link } : {}),
      });
    }
  }
  if (live === undefined) return entries;

  // A refetch during the run may already hold the stored rows: never show them twice.
  const storedIds = new Set(messages.map((m) => m.id));
  const storedCalls = new Set(
    messages.flatMap((m) => (m.tool === undefined ? [] : [m.tool.callId])),
  );
  if (live.userMessageId === undefined || !storedIds.has(live.userMessageId)) {
    entries.push({ kind: 'user', id: 'live-user', text: live.userText });
  }
  for (const tool of live.tools) {
    if (storedCalls.has(tool.callId)) continue;
    entries.push({
      kind: 'tool',
      id: `live-tool-${tool.callId}`,
      line: tool.summary,
      status: tool.status,
    });
  }
  if (live.text !== '') {
    entries.push({ kind: 'assistant', id: 'live-text', text: live.text, provisional: true });
  } else if (live.correcting) {
    entries.push({
      kind: 'working',
      id: 'live-correcting',
      text: 'Anson is checking a number and rewriting its answer.',
    });
  }
  if (live.proposals > 0) {
    entries.push({
      kind: 'working',
      id: 'live-proposals',
      text:
        live.proposals === 1
          ? 'Anson drafted a proposal. It waits for you in Needs you; nothing changes until you accept it.'
          : `Anson drafted ${live.proposals} proposals. They wait for you in Needs you; nothing changes until you accept them.`,
    });
  }
  live.notices.forEach((notice, index) => {
    entries.push({
      kind: 'notice',
      id: `live-notice-${index}`,
      text: notice.text,
      ...(notice.link ? { link: notice.link } : {}),
    });
  });
  return entries;
}
