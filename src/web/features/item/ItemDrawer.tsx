import { useCallback, useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ApiQueryError, getJson } from '../../api/query.js';
import { useBoard } from '../../app/boardContext.js';
import { AnsonMarker } from '../anson/AnsonMarker.js';
import { LiveRegions } from '../../components/Announcer.js';
import { queryKeys } from '../live/queryKeys.js';
import { useMounted } from '../backlog/useMounted.js';
import {
  ArchiveChildrenDialog,
  RestoreChildrenDialog,
  isChildrenConflict,
} from './ArchiveChoice.js';
import { Comments } from './Comments.js';
import { CriteriaList } from './CriteriaList.js';
import { History } from './History.js';
import { ItemFields } from './ItemFields.js';
import { LinksSection } from './LinksSection.js';
import { errorText, itemUrl, useItemCommands } from './itemApi.js';
import type { ItemDetail, ItemResponse } from './itemApi.js';

/**
 * The drawer shell: a native modal `<dialog>` docked to the right. Escape closes it and focus
 * goes back to the opener (or, when the page behind was rebuilt, to the link of the item that
 * was first opened).
 */
function DrawerFrame({
  title,
  openerKey,
  onClose,
  children,
}: {
  title: string;
  openerKey: string;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDialogElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  const openerKeyRef = useRef(openerKey);
  useEffect(() => {
    closeRef.current = onClose;
  });

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return undefined;
    const first = openerKeyRef.current;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!dialog.open) dialog.showModal();
    headingRef.current?.focus();
    return () => {
      if (dialog.open) dialog.close();
      const target =
        opener?.isConnected && opener !== document.body
          ? opener
          : document.querySelector<HTMLElement>(`a[href*="/items/${encodeURIComponent(first)}"]`);
      target?.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className="item-drawer"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        closeRef.current();
      }}
    >
      <div className="item-drawer-head">
        <h2 id={titleId} ref={headingRef} tabIndex={-1}>
          {title}
        </h2>
        <button type="button" onClick={onClose}>
          Close
        </button>
      </div>
      {children}
      {/* The page's live regions are inert behind a modal dialog: keep a copy in here. */}
      <LiveRegions />
    </dialog>
  );
}

interface Notice {
  kind: 'info' | 'error';
  text: string;
}

type Choice = { kind: 'archive'; message: string } | { kind: 'restore' };

function ItemBody({
  boardKey,
  itemKey,
  item,
  registerFlush,
}: {
  boardKey: string;
  itemKey: string;
  item: ItemDetail;
  registerFlush: (flush: (() => Promise<boolean>) | undefined) => void;
}): ReactNode {
  const { role } = useBoard();
  const mounted = useMounted();
  const commands = useItemCommands(boardKey, itemKey, item.id, item.version);
  const { drain } = commands;
  // Closing saves the field being edited first: blur it, then wait for every save.
  useEffect(() => {
    registerFlush(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement) active.blur();
      return drain();
    });
    return () => registerFlush(undefined);
  }, [registerFlush, drain]);
  const viewer = role === 'viewer';
  const readOnly = viewer || item.archived;
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const [choice, setChoice] = useState<Choice | undefined>(undefined);
  const [working, setWorking] = useState(false);

  const plural = (n: number): string => `${n} child item${n === 1 ? '' : 's'}`;

  const archive = async (withChildren: boolean): Promise<void> => {
    setWorking(true);
    const result = await commands.run<{ archivedChildIds?: unknown[] }>('item.archive', (v) => ({
      itemId: item.id,
      expectedVersion: v,
      ...(withChildren ? { archiveChildren: true } : {}),
    }));
    if (!mounted.current) return;
    setWorking(false);
    if (result.ok) {
      setChoice(undefined);
      const n = result.value?.archivedChildIds?.length ?? 0;
      setNotice({
        kind: 'info',
        text: n > 0 ? `${item.key} archived with ${plural(n)}.` : `${item.key} archived.`,
      });
      return;
    }
    if (!withChildren && isChildrenConflict(result.error)) {
      setChoice({ kind: 'archive', message: result.error.message });
      return;
    }
    setChoice(undefined);
    setNotice({
      kind: 'error',
      text:
        result.error.code === 'version_conflict'
          ? `${item.key} was changed by someone else, so it was not archived. The latest version is shown.`
          : `${item.key} could not be archived. ${errorText(result.error)}`,
    });
  };

  const restore = async (withChildren: boolean): Promise<void> => {
    setWorking(true);
    const result = await commands.run<{ unarchivedChildIds?: unknown[] }>(
      'item.unarchive',
      (v) => ({
        itemId: item.id,
        expectedVersion: v,
        ...(withChildren ? { archiveChildren: true } : {}),
      }),
    );
    if (!mounted.current) return;
    setWorking(false);
    setChoice(undefined);
    if (result.ok) {
      const n = result.value?.unarchivedChildIds?.length ?? 0;
      setNotice({
        kind: 'info',
        text: n > 0 ? `${item.key} restored with ${plural(n)}.` : `${item.key} restored.`,
      });
      return;
    }
    setNotice({
      kind: 'error',
      text: `${item.key} could not be restored. ${errorText(result.error)}`,
    });
  };

  const errorNotice = notice?.kind === 'error' ? notice : undefined;
  return (
    <div className="item-body" aria-busy={commands.busy}>
      <p className="card-meta">
        <span>{item.type}</span>
        <span>{item.columnName}</span>
        {item.sprint ? <span>{item.sprint.name}</span> : <span>Backlog</span>}
        {item.blocked ? (
          <span className="badge-blocked">
            Blocked{item.blockedReason ? `: ${item.blockedReason}` : ''}
          </span>
        ) : null}
        {item.archived ? <strong>Archived</strong> : null}
        <AnsonMarker
          boardKey={boardKey}
          itemKey={item.key}
          mark={item.ansonMark}
          canAct={!viewer}
        />
      </p>
      <p role="status" className="notice-info">
        {notice && notice.kind === 'info' ? notice.text : ''}
      </p>
      {errorNotice ? (
        <p role="alert" className="notice-error">
          {errorNotice.text}{' '}
          <button type="button" onClick={() => setNotice(undefined)}>
            Dismiss
          </button>
        </p>
      ) : null}
      {viewer ? null : (
        <p>
          {item.archived ? (
            <button
              type="button"
              onClick={() => {
                if (item.childCount > 0) setChoice({ kind: 'restore' });
                else void restore(false);
              }}
            >
              Restore {item.key}
            </button>
          ) : (
            <button type="button" onClick={() => void archive(false)}>
              Archive {item.key}
            </button>
          )}
        </p>
      )}
      <ItemFields boardKey={boardKey} item={item} commands={commands} readOnly={readOnly} />
      <CriteriaList item={item} commands={commands} readOnly={readOnly} />
      <LinksSection boardKey={boardKey} item={item} commands={commands} readOnly={readOnly} />
      <Comments item={item} commands={commands} readOnly={viewer} role={role} />
      <History boardKey={boardKey} itemKey={itemKey} commands={commands} readOnly={viewer} />
      {choice?.kind === 'archive' ? (
        <ArchiveChildrenDialog
          itemKey={item.key}
          message={choice.message}
          busy={working}
          onArchiveAll={() => void archive(true)}
          onCancel={() => setChoice(undefined)}
        />
      ) : null}
      {choice?.kind === 'restore' ? (
        <RestoreChildrenDialog
          itemKey={item.key}
          busy={working}
          onRestore={(withChildren) => void restore(withChildren)}
          onCancel={() => setChoice(undefined)}
        />
      ) : null}
    </div>
  );
}

export interface ItemDrawerProps {
  boardKey: string;
  itemKey: string;
  onClose: () => void;
}

/** The item drawer (REQ-UI-05, design 16.5): fields, criteria, links, comments and history. */
export function ItemDrawer({ boardKey, itemKey, onClose }: ItemDrawerProps): ReactNode {
  const [openerKey] = useState(itemKey);
  const flush = useRef<(() => Promise<boolean>) | undefined>(undefined);
  const closing = useRef(false);
  const registerFlush = useCallback((fn: (() => Promise<boolean>) | undefined) => {
    flush.current = fn;
  }, []);
  // Close and Escape save what is typed first; if that fails the drawer stays open with the text.
  const requestClose = useCallback(() => {
    if (closing.current) return;
    closing.current = true;
    void (async () => {
      let closed = false;
      try {
        const saved = (await flush.current?.()) ?? true;
        if (saved) {
          closed = true;
          onClose();
        }
      } catch {
        // A save that threw leaves the drawer open with the text; Close works again.
      } finally {
        if (!closed) closing.current = false;
      }
    })();
  }, [onClose]);
  const query = useQuery({
    queryKey: queryKeys.item(boardKey, itemKey),
    queryFn: getJson<ItemResponse>(itemUrl(boardKey, itemKey)),
  });
  const item = query.data?.item;
  let body: ReactNode;
  if (item) {
    body = (
      <ItemBody
        key={item.id}
        boardKey={boardKey}
        itemKey={itemKey}
        item={item}
        registerFlush={registerFlush}
      />
    );
  } else if (query.error instanceof ApiQueryError && query.error.code === 'not_found') {
    body = <p role="alert">Item {itemKey.toUpperCase()} was not found on this board.</p>;
  } else if (query.isError) {
    body = (
      <>
        <p role="alert">The item could not be loaded.</p>
        <button type="button" onClick={() => void query.refetch()}>
          Retry
        </button>
      </>
    );
  } else {
    body = <p role="status">Loading item</p>;
  }
  return (
    <DrawerFrame
      title={item ? `${item.key} ${item.title}` : `Item ${itemKey.toUpperCase()}`}
      openerKey={openerKey}
      onClose={requestClose}
    >
      {body}
    </DrawerFrame>
  );
}
