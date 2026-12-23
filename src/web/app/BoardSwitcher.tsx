import { useId } from 'react';
import type { ReactNode } from 'react';
import { Link, useMatch, useNavigate } from 'react-router';
import { useBoards } from './boards.js';

const KEPT_PAGES = ['board', 'backlog', 'retro', 'settings'];

/** Keeps the page when switching boards; an item route goes to the board home. */
function subPage(page: string | undefined): string {
  return page !== undefined && KEPT_PAGES.includes(page) ? `/${page}` : '';
}

/** Sidebar control listing the boards the user can open (an Admin sees all, REQ-BRD-02). */
export function BoardSwitcher(): ReactNode {
  const id = useId();
  const navigate = useNavigate();
  const match = useMatch('/b/:key/*');
  const current = match?.params.key;
  const pageMatch = useMatch('/b/:key/:page/*');
  const boards = useBoards();

  if (boards.data === undefined && !boards.isError) {
    return <p role="status">Loading boards</p>;
  }
  if (boards.data === undefined) {
    return (
      <div>
        <p role="alert">Boards could not be loaded.</p>
        <button type="button" onClick={() => void boards.refetch()}>
          Retry
        </button>
      </div>
    );
  }
  const isCurrent = (key: string): boolean => key.toLowerCase() === current?.toLowerCase();
  const listed = boards.data.items.filter((b) => !b.archived || isCurrent(b.key));
  if (listed.length === 0) {
    return (
      <p>
        No boards yet. <Link to="/boards/new">Create your first board</Link>
      </p>
    );
  }
  const selected = listed.find((b) => isCurrent(b.key))?.key ?? '';
  return (
    <div className="board-switcher">
      <label htmlFor={id}>Board</label>
      <select
        id={id}
        value={selected}
        onChange={(event) => {
          if (event.target.value)
            void navigate(
              `/b/${encodeURIComponent(event.target.value)}${subPage(pageMatch?.params.page)}`,
            );
        }}
      >
        {selected === '' ? <option value="">Choose a board</option> : null}
        {listed.map((b) => (
          <option key={b.id} value={b.key}>
            {b.name} ({b.key}){b.archived ? ' archived' : ''}
          </option>
        ))}
      </select>
      <Link to="/boards/new">New board</Link>
    </div>
  );
}
