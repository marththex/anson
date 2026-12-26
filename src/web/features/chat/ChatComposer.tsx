import { useId } from 'react';
import type { KeyboardEvent, ReactNode, RefObject } from 'react';
import type { SuggestedPrompt } from '../anson/AnsonOff.js';

/**
 * The input row of the chat (design 16.3): suggested prompts above a multiline input, a mic
 * button and Send, and Stop while a run is in flight. Enter sends, Shift+Enter starts a new line
 * (Enter while an input method is composing does neither). With `off` (no model connected) every
 * control is disabled; the page says why with the Anson off notice.
 */
export function ChatComposer({
  draft,
  onDraft,
  onSend,
  onStop,
  stoppable,
  running,
  off,
  prompts,
  promptsDisabled,
  onPrompt,
  inputRef,
  waiting,
}: {
  draft: string;
  onDraft: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  /** Stop can be asked for (the run's id is known). */
  stoppable: boolean;
  running: boolean;
  /** No model is connected: nothing can be sent. */
  off: boolean;
  prompts: readonly SuggestedPrompt[];
  promptsDisabled: boolean;
  onPrompt: (prompt: SuggestedPrompt) => void;
  /** The textarea; focus goes back to it after a prompt or Send (the pressed control disables). */
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** The thread list is still loading: Send waits. */
  waiting: boolean;
}): ReactNode {
  const inputId = useId();
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      onSend();
    }
  };
  return (
    <div className="chat-composer">
      {prompts.length > 0 ? (
        <ul className="chat-prompts" aria-label="Suggested prompts">
          {prompts.map((prompt) => (
            <li key={prompt.id}>
              <button
                type="button"
                disabled={off || promptsDisabled || waiting}
                onClick={() => {
                  onPrompt(prompt);
                  inputRef.current?.focus();
                }}
              >
                {prompt.text}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <label htmlFor={inputId} className="visually-hidden">
        Message Anson
      </label>
      <textarea
        id={inputId}
        ref={inputRef}
        rows={3}
        maxLength={8000}
        value={draft}
        disabled={off}
        placeholder="Ask Anson about the board, or tell it what to do"
        aria-describedby={`${inputId}-hint`}
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <p id={`${inputId}-hint`} className="chat-hint">
        Enter sends. Shift and Enter start a new line.
      </p>
      {waiting ? <p role="status">Loading your threads. Send is available in a moment.</p> : null}
      <div className="chat-actions">
        <button type="button" disabled title="Voice input arrives in a later release">
          Mic (not available yet)
        </button>
        {running ? (
          <button type="button" onClick={onStop} disabled={!stoppable}>
            Stop
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => {
            onSend();
            inputRef.current?.focus();
          }}
          disabled={off || running || waiting || draft.trim() === ''}
        >
          Send
        </button>
      </div>
    </div>
  );
}
