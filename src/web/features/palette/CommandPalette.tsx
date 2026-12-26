import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useMatch, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../api/client.js';
import { getJson } from '../../api/query.js';
import { useAuth } from '../../app/auth.js';
import { readLastBoard, useBoards } from '../../app/boards.js';
import type { BoardView } from '../../app/boardContext.js';
import { useAnnouncer } from '../../components/Announcer.js';
import { ModalDialog } from '../../components/ModalDialog.js';
import { AnsonOffNotice, useModelConnected } from '../anson/AnsonOff.js';
import { queryKeys } from '../live/queryKeys.js';
import {
  filterGoToTargets,
  goToTargets,
  parseDirectCommand,
} from '../../../shared/directCommands.js';
import type { DirectCommand, DirectContext, ParseResult } from '../../../shared/directCommands.js';
import { OPEN_PALETTE_EVENT } from './events.js';
import { useDirectCommand } from './useDirectCommand.js';

const TOAST_MS = 8000;
/** What the Anson chat composer accepts, so a pasted wall of text cannot be parsed or sent. */
const MAX_INPUT = 8000;
/** The item search waits for a pause in typing (the server counts every request). */
const SEARCH_DELAY_MS = 200;

interface MemberRow {
  userId: string;
  username?: string;
  displayName: string;
  kind?: string;
  isActive?: boolean;
  role?: string;
}

interface SprintRow {
  id: string;
  number: number;
  name: string;
  state: string;
}

interface ItemHit {
  key: string;
  title: string;
}

type Group = 'Go to' | 'Commands' | 'Ask Anson';

/** One row of the listbox. `disabled` rows can be reached but do nothing. */
interface Option {
  id: string;
  group: Group;
  label: string;
  hint?: string;
  disabled?: boolean;
  act:
    | { type: 'go'; to: string; said: string }
    | { type: 'run'; command: DirectCommand }
    | { type: 'fill'; input: string }
    | { type: 'ask'; text: string }
    | { type: 'none' };
}

/** Past tense for the live region after a navigation ("Go to Backlog." becomes "Went to Backlog."). */
function said(preview: string): string {
  return preview.replace(/^Go to /, 'Went to ').replace(/^Open /, 'Opened ');
}

/** What Enter will do on the active row, in words. */
function previewOf(active: Option | undefined, parsed: ParseResult, text: string): string {
  if (!active) return '';
  if (active.group === 'Go to') return `Open ${active.label}.`;
  if (active.group === 'Ask Anson') {
    return active.disabled === true ? (active.hint ?? '') : `Send this to Anson: “${text.trim()}”`;
  }
  if (active.act.type === 'fill') {
    return `${parsed.kind === 'ambiguous' ? `${parsed.preview} ` : ''}Enter puts “${active.act.input}” in the box; nothing runs yet.`;
  }
  return parsed.preview;
}

function usePaletteData(boardKey: string | undefined): { ctx: DirectContext; loading: boolean } {
  const { state } = useAuth();
  const boards = useBoards();
  const enabled = boardKey !== undefined;
  const key = encodeURIComponent(boardKey ?? '');
  const view = useQuery({
    queryKey: queryKeys.view(boardKey ?? ''),
    queryFn: getJson<BoardView>(`/api/boards/${key}`),
    enabled,
    retry: false,
  });
  const members = useQuery({
    queryKey: queryKeys.members(boardKey ?? ''),
    queryFn: getJson<{ items: MemberRow[] }>(`/api/boards/${key}/members`),
    enabled,
    retry: false,
  });
  const sprints = useQuery({
    queryKey: [...queryKeys.sprints(boardKey ?? ''), 'palette'],
    queryFn: getJson<{ items: SprintRow[] }>(
      `/api/boards/${key}/sprints?state=active,planned&limit=100`,
    ),
    enabled,
    retry: false,
  });
  const meId = state.status === 'signed-in' ? state.user.id : undefined;
  const ctx = useMemo<DirectContext>(
    () => ({
      boardKey,
      role: view.data?.role,
      columns: (view.data?.columns ?? []).map((c) => ({ id: c.id, name: c.name })),
      members: (members.data?.items ?? [])
        .filter((m) => m.kind !== 'anson' && m.isActive !== false && m.role !== 'viewer')
        .map((m) => ({ id: m.userId, username: m.username ?? '', displayName: m.displayName })),
      sprints: sprints.data?.items,
      boards: (boards.data?.items ?? [])
        .filter((b) => !b.archived)
        .map((b) => ({ key: b.key, name: b.name })),
      meId,
    }),
    [boardKey, view.data, members.data, sprints.data, boards.data, meId],
  );
  const loading = enabled && (view.isPending || members.isPending || sprints.isPending);
  return { ctx, loading };
}

/**
 * Sentence-length text is for Anson, not the item search: more than 40 characters, or four or more
 * words that do not start like an item key (ANS-1). Saves one counted request per keystroke.
 */
function isSentence(q: string): boolean {
  if (q.length > 40) return true;
  return q.split(/\s+/).length >= 4 && !/^[A-Za-z][A-Za-z0-9]*-\d*/.test(q);
}

/** Items whose key starts with the text, then full-text prefix matches (the search endpoint orders them). */
function useItemHits(boardKey: string | undefined, text: string, active: boolean): ItemHit[] {
  const [found, setFound] = useState<{ for: string; items: ItemHit[] } | undefined>();
  useEffect(() => {
    const q = text.trim();
    if (!active || boardKey === undefined || q === '' || isSentence(q)) return undefined;
    const controller = new AbortController();
    let current = true;
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q, limit: '6' });
      api
        .get<{ items: ItemHit[] }>(
          `/api/boards/${encodeURIComponent(boardKey)}/items?${params.toString()}`,
          controller.signal,
        )
        .then((result) => {
          if (current && result.ok) setFound({ for: q, items: result.value.items });
        })
        .catch(() => undefined);
    }, SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      current = false;
      controller.abort();
    };
  }, [boardKey, text, active]);
  return active && found?.for === text.trim() ? found.items : [];
}

function PaletteDialog({
  boardKey,
  onClose,
  onDone,
}: {
  boardKey: string | undefined;
  onClose: () => void;
  onDone: (message: string, ok: boolean) => void;
}): ReactNode {
  const navigate = useNavigate();
  const { announce, alert } = useAnnouncer();
  const { ctx, loading } = usePaletteData(boardKey);
  const connected = useModelConnected(boardKey);
  const off = connected === false;
  const { run } = useDirectCommand(boardKey);
  const listId = useId();
  const previewId = useId();
  const [text, setText] = useState('');
  const [chosen, setChosen] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const parsed: ParseResult = useMemo(() => parseDirectCommand(text, ctx), [text, ctx]);
  const hits = useItemHits(boardKey, text, parsed.kind === 'ask');

  const options = useMemo<Option[]>(() => {
    const list: Option[] = [];
    const targets = goToTargets(ctx);
    const pages =
      text.trim() === ''
        ? targets.filter((t) => t.kind === 'page')
        : parsed.kind === 'ask' || parsed.kind === 'navigate' || parsed.kind === 'ambiguous'
          ? filterGoToTargets(targets, text.replace(/^\s*(go\s+to|goto|open)\s+/i, ''))
          : [];
    for (const t of pages) {
      list.push({
        id: `go-${t.to}-${t.label}`.replace(/[^A-Za-z0-9_-]/g, '_'),
        group: 'Go to',
        label: t.label,
        hint: t.kind === 'board' ? 'Board' : 'Page',
        act: { type: 'go', to: t.to, said: `Went to ${t.label}.` },
      });
    }
    for (const hit of hits) {
      list.push({
        id: `item-${hit.key}`,
        group: 'Go to',
        label: `${hit.key} ${hit.title}`,
        hint: 'Item',
        act: {
          type: 'go',
          to: `/b/${encodeURIComponent(boardKey ?? '')}/items/${hit.key}`,
          said: `Opened ${hit.key}.`,
        },
      });
    }
    if (parsed.kind === 'command') {
      list.push({
        id: 'cmd',
        group: 'Commands',
        label: parsed.preview,
        act: { type: 'run', command: parsed.command },
      });
    } else if (parsed.kind === 'navigate') {
      list.push({
        id: 'cmd',
        group: 'Commands',
        label: parsed.preview,
        act: { type: 'go', to: parsed.to, said: said(parsed.preview) },
      });
    } else if (parsed.kind === 'ambiguous') {
      parsed.choices.forEach((c, i) =>
        list.push({
          id: `choice-${i}`,
          group: 'Commands',
          label: c.label,
          hint: 'Pick one',
          act: { type: 'fill', input: c.input },
        }),
      );
    } else if (parsed.kind === 'invalid') {
      list.push({
        id: 'cmd',
        group: 'Commands',
        label: parsed.preview,
        disabled: true,
        act: { type: 'none' },
      });
    }
    if (text.trim() !== '') {
      const canAsk = !off && boardKey !== undefined;
      list.push({
        id: 'ask',
        group: 'Ask Anson',
        label: `Ask Anson: ${text.trim()}`,
        ...(canAsk
          ? {}
          : { hint: off ? 'Anson is off: no model is connected' : 'Open a board first' }),
        disabled: !canAsk,
        act: canAsk ? { type: 'ask', text: text.trim() } : { type: 'none' },
      });
    }
    return list;
  }, [ctx, text, parsed, hits, off, boardKey]);

  // The command row (or its choices) is where Enter goes first; else the first row.
  const fallback = (options.find((o) => o.group === 'Commands') ?? options[0])?.id;
  const activeId = options.some((o) => o.id === chosen) ? chosen : fallback;
  const active = options.find((o) => o.id === activeId);

  const preview = previewOf(active, parsed, text);

  const activate = (option: Option | undefined): void => {
    if (!option || busy || option.disabled === true) return;
    const act = option.act;
    if (act.type === 'fill') {
      setText(act.input);
      setChosen(undefined);
      return;
    }
    if (act.type === 'go') {
      announce(act.said);
      void navigate(act.to);
      onClose();
      return;
    }
    if (act.type === 'ask') {
      announce('Sent to Anson. The answer appears on Home.');
      void navigate(`/b/${encodeURIComponent(boardKey ?? '')}`, {
        state: { askAnson: { text: act.text, id: Date.now() } },
      });
      onClose();
      return;
    }
    if (act.type === 'run') {
      setBusy(true);
      setProblem(undefined);
      void run(act.command).then((outcome) => {
        onDone(outcome.message, outcome.ok);
        if (outcome.ok) announce(outcome.message);
        else alert(outcome.message);
        if (!mounted.current) return;
        setBusy(false);
        if (outcome.ok) onClose();
        else setProblem(outcome.message);
      });
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    const index = options.findIndex((o) => o.id === activeId);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (options.length === 0) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (Math.max(index, 0) + (index < 0 ? 0 : step) + options.length) % options.length;
      setChosen(options[next]?.id);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      activate(active);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (!busy) onClose();
    }
  };

  const groups: Group[] = ['Go to', 'Commands', 'Ask Anson'];
  return (
    <ModalDialog
      title="Search, run a command or ask Anson"
      onClose={onClose}
      busy={busy}
      liveRegions
    >
      <input
        type="text"
        role="combobox"
        className="palette-input"
        aria-label="Search, run a command or ask Anson"
        aria-expanded={options.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-describedby={previewId}
        aria-activedescendant={activeId === undefined ? undefined : `${listId}-${activeId}`}
        autoComplete="off"
        spellCheck={false}
        maxLength={MAX_INPUT}
        data-autofocus
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          setChosen(undefined);
          setProblem(undefined);
        }}
        onKeyDown={onKeyDown}
      />
      <p id={previewId} className="palette-preview">
        {preview === ''
          ? 'Type to search, or try: move ANS-12 to Review, assign ANS-12 to @name, points ANS-12 5, comment ANS-12 text, create task title, open ANS-12, go to Backlog, start sprint, complete sprint, pause anson.'
          : preview}
      </p>
      {problem ? <p className="form-error">{problem}</p> : null}
      {off ? (
        <AnsonOffNotice>Ask Anson is off. Everything else here still works. </AnsonOffNotice>
      ) : null}
      <div
        role="listbox"
        id={listId}
        aria-label="Results"
        aria-busy={loading}
        className="palette-list"
      >
        {groups.map((group) => {
          const rows = options.filter((o) => o.group === group);
          if (rows.length === 0) return null;
          const labelId = `${listId}-group-${group.replace(/\s/g, '-')}`;
          return (
            <div role="group" aria-labelledby={labelId} key={group}>
              <div role="presentation" id={labelId} className="palette-group">
                {group}
              </div>
              {rows.map((o) => (
                // Options are reached with the arrow keys from the input (aria-activedescendant),
                // so they take no focus themselves; the click is the pointer path.
                // eslint-disable-next-line jsx-a11y/click-events-have-key-events
                <div
                  role="option"
                  tabIndex={-1}
                  key={o.id}
                  id={`${listId}-${o.id}`}
                  aria-selected={o.id === activeId}
                  aria-disabled={o.disabled === true ? true : undefined}
                  className="palette-option"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setChosen(o.id);
                    activate(o);
                  }}
                >
                  <span>{o.label}</span>
                  {o.hint ? <span className="palette-hint"> {o.hint}</span> : null}
                </div>
              ))}
            </div>
          );
        })}
      </div>
    </ModalDialog>
  );
}

/**
 * The ⌘K palette (design 16.4; REQ-CHAT-03, 04, 06): a native `<dialog>` with a combobox over a
 * listbox of Go to, Commands and Ask Anson. Direct commands run as the person with no model.
 * Opened by Meta+K or Ctrl+K and by the top bar box (`anson:open-palette`). The result shows as a
 * toast (kept here, outside the dialog, so it outlives it) and in the live region.
 */
export function CommandPalette(): ReactNode {
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<{ text: string; ok: boolean } | undefined>();
  const { state } = useAuth();
  const match = useMatch('/b/:key/*');
  const userId = state.status === 'signed-in' ? state.user.id : undefined;
  const boardKey = match?.params.key ?? readLastBoard(userId);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen(true);
      }
    };
    const onOpen = (): void => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_PALETTE_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_PALETTE_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (toast === undefined) return undefined;
    const timer = setTimeout(() => setToast(undefined), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  return (
    <>
      {open ? (
        <PaletteDialog
          boardKey={boardKey}
          onClose={() => setOpen(false)}
          onDone={(text, ok) => setToast({ text, ok })}
        />
      ) : null}
      {toast ? (
        <div className="toast" data-kind={toast.ok ? 'info' : 'error'}>
          <p>{toast.text}</p>
          <button type="button" onClick={() => setToast(undefined)}>
            Dismiss
          </button>
        </div>
      ) : null}
    </>
  );
}
