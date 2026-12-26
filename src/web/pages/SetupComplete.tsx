import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { AnsonOffNotice } from '../features/anson/AnsonOff.js';
import { StepHeading } from '../features/wizard/WizardSteps.js';

/** Landing when setup ends without a board (REQ-ACC-09#2). */
export function SetupComplete({
  displayName,
  modelSkipped = false,
}: {
  displayName?: string | undefined;
  modelSkipped?: boolean;
}): ReactNode {
  return (
    <div>
      <StepHeading focusOnMount>Setup complete</StepHeading>
      <p>
        {displayName ? `You are signed in as ${displayName}.` : 'You are signed in as the admin.'}
      </p>
      {modelSkipped ? (
        <AnsonOffNotice>The board works manually; Anson features stay off. </AnsonOffNotice>
      ) : null}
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
