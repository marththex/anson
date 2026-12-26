import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { Markdown } from '../../components/Markdown.js';
import type { ChatEntry } from './chatEntries.js';

const STATUS_WORD = { started: ' (working)', done: '', error: ' (failed)' } as const;

/**
 * One tool line ("Checked burndown"). Collapsed by default; when the stored result is known the
 * line is a disclosure button (`aria-expanded`) that shows it (REQ-CHAT-01#3). The detail is
 * plain text, never markup.
 */
function ToolLine({ entry }: { entry: Extract<ChatEntry, { kind: 'tool' }> }): ReactNode {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const label = `${entry.line}${STATUS_WORD[entry.status]}`;
  if (entry.detail === undefined || entry.detail === '') {
    return <span className="chat-tool-line">{label}</span>;
  }
  return (
    <>
      <button
        type="button"
        className="chat-tool-toggle"
        aria-expanded={open}
        aria-controls={detailId}
        onClick={() => setOpen((value) => !value)}
      >
        {label}
      </button>
      <div id={detailId} hidden={!open}>
        {/* A scrolling region must be reachable by keyboard (axe: scrollable-region-focusable). */}
        {/* eslint-disable jsx-a11y/no-noninteractive-tabindex */}
        <pre
          className="chat-tool-detail"
          role="region"
          tabIndex={0}
          aria-label={`Details of: ${entry.line}`}
        >
          {entry.detail}
        </pre>
        {/* eslint-enable jsx-a11y/no-noninteractive-tabindex */}
      </div>
    </>
  );
}

function EntryBody({ entry }: { entry: ChatEntry }): ReactNode {
  switch (entry.kind) {
    case 'user':
      return (
        <>
          <span className="chat-who">You</span>
          <p className="chat-text">{entry.text}</p>
        </>
      );
    case 'assistant':
      return (
        <>
          <span className="chat-who">
            Anson
            {entry.provisional ? <span className="chat-draft"> (draft, may change)</span> : null}
          </span>
          {entry.provisional ? (
            <p className="chat-text">{entry.text}</p>
          ) : (
            <Markdown source={entry.text} className="chat-text" />
          )}
          {entry.partial ? <p className="chat-meta">Stopped early.</p> : null}
          {entry.link ? (
            <p>
              <Link to={entry.link.href}>{entry.link.label}</Link>
            </p>
          ) : null}
        </>
      );
    case 'tool':
      return <ToolLine entry={entry} />;
    case 'notice':
      return (
        <>
          <span className="chat-who">Notice</span>
          <p className="chat-text">
            {entry.text}
            {entry.link ? (
              <>
                {' '}
                <Link to={entry.link.href}>{entry.link.label}</Link>
              </>
            ) : null}
          </p>
        </>
      );
    case 'working':
      return <p className="chat-meta">{entry.text}</p>;
  }
}

/**
 * The conversation (design 16.3): `role="log"` with `aria-live="off"`, so streamed text never
 * floods a screen reader; the page announces the finished answer once through the Announcer. The
 * list scrolls, so it takes focus (keyboard scrolling) and keeps the newest line in view.
 */
export function ChatLog({
  entries,
  label = 'Conversation with Anson',
  empty,
}: {
  entries: readonly ChatEntry[];
  label?: string;
  empty?: ReactNode;
}): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  // Follow new lines only while the reader is at the bottom; scrolling up stops it.
  const follow = useRef(true);
  const last = entries.at(-1);
  const stamp =
    last === undefined
      ? ''
      : `${entries.length}:${last.id}:${'text' in last ? last.text.length : 0}`;
  useEffect(() => {
    const element = box.current;
    // Their own new message brings the reader back to the bottom, whatever they had scrolled to.
    if (last?.kind === 'user') follow.current = true;
    if (element !== null && follow.current) element.scrollTop = element.scrollHeight;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);
  // A link to one message (`#message-ID`, from the Anson marker) brings it into view.
  const { hash } = useLocation();
  // Once per hash, when the message first appears; a message that is not in this thread (another
  // member's, or older than the loaded page) is simply not found and the log follows as usual.
  const scrolledTo = useRef('');
  const found = hash.startsWith('#message-') && entries.some((e) => `#message-${e.id}` === hash);
  useEffect(() => {
    if (!found) return;
    if (scrolledTo.current === hash) return;
    const target = document.getElementById(hash.slice(1));
    if (target === null || !box.current?.contains(target)) return;
    scrolledTo.current = hash;
    follow.current = false;
    target.scrollIntoView?.({ block: 'center' });
  }, [hash, found]);
  return (
    <div
      ref={box}
      role="log"
      aria-live="off"
      aria-label={label}
      className="chat-log"
      // The log scrolls, so it must be reachable by keyboard (axe: scrollable-region-focusable).
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex
      tabIndex={0}
      onScroll={(event) => {
        const el = event.currentTarget;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}
    >
      {entries.length === 0 ? <div className="chat-empty">{empty}</div> : null}
      <ul>
        {entries.map((entry) => (
          <li key={entry.id} id={`message-${entry.id}`} className={`chat-entry chat-${entry.kind}`}>
            <EntryBody entry={entry} />
          </li>
        ))}
      </ul>
    </div>
  );
}
