import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { StepHeading } from '../features/wizard/WizardSteps.js';

/** Phase 1 landing after the admin step (REQ-ACC-09#2). The model step is not shown yet. */
export function SetupComplete({ displayName }: { displayName?: string | undefined }): ReactNode {
  return (
    <div>
      <StepHeading focusOnMount>Setup complete</StepHeading>
      <p>
        {displayName ? `You are signed in as ${displayName}.` : 'You are signed in as the admin.'}{' '}
        Connecting a model and creating a board arrive in later releases.
      </p>
      <ul>
        <li>
          <Link to="/settings/account">Account settings</Link>
        </li>
        <li>
          <Link to="/settings/users">Users and invites</Link>
        </li>
      </ul>
    </div>
  );
}
