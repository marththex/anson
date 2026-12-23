import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type { ReactNode } from 'react';

export const COALESCE_MS = 2000;
export const MAX_LINES = 3;

export interface AnnouncerApi {
  /** Queues a short status string. Never pass retro text, authors or free-form content. */
  announce: (message: string) => void;
  /** Shows an urgent message in the `role="alert"` region. */
  alert: (message: string) => void;
  /** Drops queued and shown lines (a different user signed in). */
  reset: () => void;
}

const noop: AnnouncerApi = {
  announce: () => undefined,
  alert: () => undefined,
  reset: () => undefined,
};
const AnnouncerContext = createContext<AnnouncerApi>(noop);

interface AnnouncerText {
  lines: string[];
  alertText: string;
}
const TextContext = createContext<AnnouncerText>({ lines: [], alertText: '' });

/**
 * The live regions. The Announcer renders them once at the top; a modal dialog makes everything
 * outside it inert, so a dialog renders its own copy inside itself to keep announcements audible.
 * A copy that mounts later (a dialog opening) starts empty: what was said before it existed is
 * not said again, only what changes after it mounted.
 */
export function LiveRegions(): ReactNode {
  const { lines, alertText } = useContext(TextContext);
  // The text there was when this copy mounted; cleared once the text moves on.
  const [oldLines, setOldLines] = useState<string[] | undefined>(lines);
  const [oldAlert, setOldAlert] = useState<string | undefined>(alertText);
  if (oldLines !== undefined && lines !== oldLines) setOldLines(undefined);
  if (oldAlert !== undefined && alertText !== oldAlert) setOldAlert(undefined);
  const shownLines = oldLines !== undefined && lines === oldLines ? [] : lines;
  const shownAlert = oldAlert !== undefined && alertText === oldAlert ? '' : alertText;
  return (
    <>
      <div className="visually-hidden" aria-live="polite" aria-atomic="true">
        {shownLines.map((line, index) => (
          <p key={`${index}-${line}`}>{line}</p>
        ))}
      </div>
      <div className="visually-hidden" role="alert">
        {shownAlert}
      </div>
    </>
  );
}

export function useAnnouncer(): AnnouncerApi {
  return useContext(AnnouncerContext);
}

/** Turns a batch of messages into at most 3 lines plus "N more updates". */
export function summarize(messages: string[]): string[] {
  if (messages.length <= MAX_LINES) return messages;
  const rest = messages.length - MAX_LINES;
  return [...messages.slice(0, MAX_LINES), `${rest} more updates`];
}

/** One polite live region and one alert region. Messages within 2 s are shown together. */
export function Announcer({ children }: { children?: ReactNode }): ReactNode {
  const [lines, setLines] = useState<string[]>([]);
  const [alertText, setAlertText] = useState('');
  const pending = useRef<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
      timer.current = undefined;
      pending.current = [];
    },
    [],
  );

  const announce = useCallback((message: string) => {
    pending.current.push(message);
    if (timer.current !== undefined) return;
    timer.current = setTimeout(() => {
      timer.current = undefined;
      const batch = pending.current;
      pending.current = [];
      setLines(summarize(batch));
    }, COALESCE_MS);
  }, []);

  const alert = useCallback((message: string) => setAlertText(message), []);
  const reset = useCallback(() => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
    pending.current = [];
    setLines([]);
    setAlertText('');
  }, []);
  const api = useMemo(() => ({ announce, alert, reset }), [announce, alert, reset]);

  const text = useMemo(() => ({ lines, alertText }), [lines, alertText]);

  return (
    <AnnouncerContext.Provider value={api}>
      <TextContext.Provider value={text}>
        {children}
        <LiveRegions />
      </TextContext.Provider>
    </AnnouncerContext.Provider>
  );
}
