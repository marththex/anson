import type { ReactNode } from 'react';
import { useBoard } from '../app/boardContext.js';
import { ChatPane } from '../features/chat/ChatPane.js';
import { RightPanel } from '../features/panel/RightPanel.js';

/**
 * Home (design 16.3): the chat with Anson in the center and the right panel (Needs you, What
 * Anson did) beside it, or under it below 1100 px.
 */
export function HomePage(): ReactNode {
  const { board } = useBoard();
  return (
    <section className="home-page">
      <h1>Home</h1>
      <p className="home-board">{board.name}</p>
      <div className="home-layout">
        <ChatPane key={board.key} boardKey={board.key} />
        <RightPanel key={board.key} boardKey={board.key} />
      </div>
    </section>
  );
}
