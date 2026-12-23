import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { StepHeading } from '../features/wizard/WizardSteps.js';

/** Landing when setup ends without a board (REQ-ACC-09#2). The model step is not shown yet. */
export function SetupComplete({ displayName }: { displayName?: string | undefined }): ReactNode {
  return (
    <div>
      <StepHeading focusOnMount>Setup complete</StepHeading>
      <p>
        {displayName ? `You are signed in as ${displayName}.` : 'You are signed in as the admin.'}{' '}
        Connecting a model arrives in a later release.
      </p>
      <ul>
        <li>
          <Link to="/boards/new">Create a board</Link>
        </li>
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
