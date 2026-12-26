import type { ReactNode } from 'react';
import { useBoard } from '../app/boardContext.js';

// Placeholder for the screen a later task fills in: Retro (Phase 5). It keeps one h1 per page.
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

export function RetroPage(): ReactNode {
  return <Placeholder title="Retro" />;
}
