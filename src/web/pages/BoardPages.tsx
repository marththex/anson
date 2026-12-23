import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useBoard } from '../app/boardContext.js';

// Placeholders for the screens that later tasks fill in: Board (P2-20), Backlog (P2-21 to P2-23),
// Retro (Phase 5), Home (Phase 3) and board Settings (P2-24). Each keeps one h1 per page.
function Placeholder({ title, children }: { title: string; children?: ReactNode }): ReactNode {
  const { board } = useBoard();
  return (
    <section>
      <h1>{title}</h1>
      <p>{board.name}</p>
      {children}
    </section>
  );
}

export function HomePage(): ReactNode {
  return <Placeholder title="Home" />;
}

export function BoardPage(): ReactNode {
  return <Placeholder title="Board" />;
}

export function BacklogPage(): ReactNode {
  return <Placeholder title="Backlog" />;
}

export function RetroPage(): ReactNode {
  return <Placeholder title="Retro" />;
}

export function BoardSettingsPage(): ReactNode {
  const { tab } = useParams();
  return (
    <Placeholder title="Settings">
      {tab ? <p>Tab: {tab}</p> : null}
      <p>
        <Link to="/settings/account">Account settings</Link>
      </p>
    </Placeholder>
  );
}
