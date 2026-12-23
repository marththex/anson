import type { ReactNode } from 'react';
import { useBoard } from '../app/boardContext.js';

// Placeholders for the screens that later tasks fill in:
// Retro (Phase 5) and Home (Phase 3). Each keeps one h1 per page.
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

export function RetroPage(): ReactNode {
  return <Placeholder title="Retro" />;
}
