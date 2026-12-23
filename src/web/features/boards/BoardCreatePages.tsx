import type { ReactNode } from 'react';
import { Navigate, useLocation, useNavigate } from 'react-router';
import { useAuth } from '../../app/auth.js';
import { StepHeading } from '../wizard/WizardSteps.js';
import { CreateBoardForm } from './CreateBoardForm.js';

function boardPath(key: string): string {
  return `/b/${encodeURIComponent(key)}/board`;
}

/** "Create your first board" at `/` for a user with no board (REQ-BRD-01). */
export function CreateFirstBoard(): ReactNode {
  const navigate = useNavigate();
  return (
    <section>
      <StepHeading>Create your first board</StepHeading>
      <p>You are not on a board yet. Create one here, or ask an owner for an invite link.</p>
      <CreateBoardForm onCreated={(key) => void navigate(boardPath(key))} />
    </section>
  );
}

/** `/boards/new`, opened by the switcher's "New board". */
export function NewBoardPage(): ReactNode {
  const navigate = useNavigate();
  const location = useLocation();
  const { state } = useAuth();
  if (state.status === 'loading') return <p role="status">Loading</p>;
  if (state.status === 'error')
    return <p role="alert">The session could not be checked. Reload the page.</p>;
  if (state.status === 'signed-out') return <Navigate to="/login" replace />;
  return (
    <section>
      <StepHeading focusOnMount>New board</StepHeading>
      <CreateBoardForm
        onCreated={(key) => void navigate(boardPath(key))}
        // `default` = the first entry of this tab: there is no in-app page to go back to.
        onCancel={() => {
          if (location.key === 'default') void navigate('/');
          else void navigate(-1);
        }}
      />
    </section>
  );
}
