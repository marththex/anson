import { Navigate, Outlet, Route, Routes, useParams } from 'react-router';
import type { ReactNode } from 'react';
import { NewBoardPage, CreateFirstBoard } from '../features/boards/BoardCreatePages.js';
import { BoardSettings } from '../pages/BoardSettings.js';
import { RetroPage } from '../pages/BoardPages.js';
import { HomePage } from '../pages/HomePage.js';
import { ListPage } from '../features/item/ItemRoute.js';
import { InviteAccept } from '../pages/InviteAccept.js';
import { Login } from '../pages/Login.js';
import { NotFound } from '../pages/NotFound.js';
import { ResetPassword } from '../pages/ResetPassword.js';
import { Settings as SettingsPage } from '../pages/Settings.js';
import { Setup } from '../pages/Setup.js';
import { useAuth } from './auth.js';
import { BoardProvider } from './boardContext.js';
import { readLastBoard, useBoards } from './boards.js';

function Page({ title, children }: { title: string; children?: ReactNode }): ReactNode {
  return (
    <section>
      <h1>{title}</h1>
      {children}
    </section>
  );
}

function SessionError(): ReactNode {
  const { refresh } = useAuth();
  return (
    <Page title="Cannot reach Anson">
      <p role="alert">The session could not be checked. Try again.</p>
      <button type="button" onClick={() => void refresh()}>
        Retry
      </button>
    </Page>
  );
}

function Home(): ReactNode {
  const { state } = useAuth();
  const boards = useBoards();
  if (state.status === 'loading') return <p role="status">Loading</p>;
  if (state.status === 'error') return <SessionError />;
  if (state.status === 'signed-out') return <Navigate to="/login" replace />;
  if (boards.data === undefined && !boards.isError) {
    return <p role="status">Loading boards</p>;
  }
  if (boards.data === undefined) {
    return (
      <Page title="Cannot load boards">
        <p role="alert">The boards could not be loaded. Try again.</p>
        <button type="button" onClick={() => void boards.refetch()}>
          Retry
        </button>
      </Page>
    );
  }
  const open = boards.data.items.filter((b) => !b.archived);
  const last = readLastBoard(state.status === 'signed-in' ? state.user.id : undefined);
  const target = open.find((b) => b.key === last) ?? open[0];
  if (target) return <Navigate to={`/b/${encodeURIComponent(target.key)}`} replace />;
  return <CreateFirstBoard />;
}

function Settings(): ReactNode {
  const { tab } = useParams();
  const { state } = useAuth();
  if (state.status === 'loading') return <p role="status">Loading</p>;
  if (state.status === 'error') return <SessionError />;
  if (state.status === 'signed-out') return <Navigate to="/login" replace />;
  return <SettingsPage tab={tab} />;
}

function BoardRoute(): ReactNode {
  const { key } = useParams();
  const { state } = useAuth();
  if (state.status === 'loading') return <p role="status">Loading</p>;
  if (state.status === 'error') return <SessionError />;
  if (state.status === 'signed-out') return <Navigate to="/login" replace />;
  if (!key) return <NotFound />;
  return (
    <BoardProvider key={key} boardKey={key}>
      <Outlet />
    </BoardProvider>
  );
}

/** Routes (design 16.2). Board pages sit under `/b/:key`; the others are Phase 1 screens. */
export function AppRoutes(): ReactNode {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/login" element={<Login />} />
      <Route path="/setup" element={<Setup />} />
      <Route path="/boards/new" element={<NewBoardPage />} />
      <Route path="/invite/:token" element={<InviteAccept />} />
      <Route path="/reset/:token" element={<ResetPassword />} />
      <Route path="/settings/:tab" element={<Settings />} />
      <Route path="/b/:key" element={<BoardRoute />}>
        <Route index element={<HomePage />} />
        <Route path="board" element={<ListPage page="board" />} />
        <Route path="backlog" element={<ListPage page="backlog" />} />
        <Route path="retro" element={<RetroPage />} />
        <Route path="retro/:retroId" element={<RetroPage />} />
        <Route path="settings/:tab?" element={<BoardSettings />} />
        <Route path="items/:itemKey" element={<ListPage />} />
        <Route path="*" element={<NotFound />} />
      </Route>
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
