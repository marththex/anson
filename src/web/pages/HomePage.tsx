import type { ReactNode } from 'react';
import { useBoard } from '../app/boardContext.js';
import { ChatPane } from '../features/chat/ChatPane.js';

/** Home (design 16.3): the chat with Anson in the center. The right panel is added by P3-34. */
export function HomePage(): ReactNode {
  const { board } = useBoard();
  return (
    <section className="home-page">
      <h1>Home</h1>
      <p className="home-board">{board.name}</p>
      <ChatPane key={board.key} boardKey={board.key} />
    </section>
  );
}
