import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useBoard } from '../../app/boardContext.js';
import { NeedsYou } from './NeedsYou.js';
import { WhatAnsonDid } from './WhatAnsonDid.js';
import { usePendingProposals } from './panelApi.js';

/** The width from which the panel sits beside the chat (design 16.3). */
export const WIDE_QUERY = '(min-width: 1100px)';

/** True while the media query matches; follows changes and stops listening on unmount. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const list = window.matchMedia(query);
    const onChange = (): void => setMatches(list.matches);
    onChange();
    list.addEventListener('change', onChange);
    return () => list.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

type TabName = 'needs' | 'did';

/**
 * The right panel of Home (design 16.3): "Needs you" and "What Anson did". At 1100 px and wider
 * both sections show beside the chat; below that they become a tab list under it.
 */
export function RightPanel({ boardKey }: { boardKey: string }): ReactNode {
  const { role } = useBoard();
  const id = useId();
  const wide = useMediaQuery(WIDE_QUERY);
  const [tab, setTab] = useState<TabName>('needs');
  const tabs = useRef<Record<TabName, HTMLButtonElement | null>>({ needs: null, did: null });
  // The tab label counts what needs the person (the query is shared with the section).
  const pending = usePendingProposals(boardKey);
  const count = (pending.data?.pages ?? []).reduce((n, p) => n + p.items.length, 0);
  const canAct = role !== 'viewer';
  const isOwner = role === 'owner';

  const needs = <NeedsYou boardKey={boardKey} canAct={canAct} isOwner={isOwner} />;
  const did = <WhatAnsonDid boardKey={boardKey} canAct={canAct} />;

  if (wide) {
    return (
      <aside className="right-panel" aria-label="Anson's panel">
        {needs}
        {did}
      </aside>
    );
  }

  const order: TabName[] = ['needs', 'did'];
  const move = (e: KeyboardEvent<HTMLButtonElement>): void => {
    const at = order.indexOf(tab);
    const next =
      e.key === 'ArrowRight'
        ? order[(at + 1) % order.length]
        : e.key === 'ArrowLeft'
          ? order[(at + order.length - 1) % order.length]
          : e.key === 'Home'
            ? order[0]
            : e.key === 'End'
              ? order[order.length - 1]
              : undefined;
    if (next === undefined) return;
    e.preventDefault();
    setTab(next);
    tabs.current[next]?.focus();
  };

  const labels: Record<TabName, string> = {
    needs: count > 0 ? `Needs you (${count}${pending.hasNextPage ? '+' : ''})` : 'Needs you',
    did: 'What Anson did',
  };
  return (
    <aside className="right-panel" aria-label="Anson's panel">
      <div role="tablist" aria-label="Panel sections">
        {order.map((name) => (
          <button
            key={name}
            ref={(el) => {
              tabs.current[name] = el;
            }}
            type="button"
            role="tab"
            id={`${id}-tab-${name}`}
            aria-selected={tab === name}
            aria-controls={`${id}-panel-${name}`}
            tabIndex={tab === name ? 0 : -1}
            onClick={() => setTab(name)}
            onKeyDown={move}
          >
            {labels[name]}
          </button>
        ))}
      </div>
      {order.map((name) => (
        <div
          key={name}
          role="tabpanel"
          id={`${id}-panel-${name}`}
          aria-labelledby={`${id}-tab-${name}`}
          hidden={tab !== name}
        >
          {name === 'needs' ? needs : did}
        </div>
      ))}
    </aside>
  );
}
