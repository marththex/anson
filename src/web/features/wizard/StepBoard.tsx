import { useState } from 'react';
import type { ReactNode } from 'react';
import { CreateBoardForm } from '../boards/CreateBoardForm.js';
import { StepHeading } from './WizardSteps.js';

/** Wizard step 3: the first board, with the same form as everywhere else (REQ-ACC-09). */
export function StepBoard({
  onCreated,
  onSkip,
  skipping,
}: {
  onCreated: (key: string) => void;
  onSkip: () => void;
  skipping: boolean;
}): ReactNode {
  const [creating, setCreating] = useState(false);
  return (
    <div>
      <StepHeading focusOnMount>Create the first board</StepHeading>
      <p>A board holds your team&apos;s work. You can change most of these settings later.</p>
      <CreateBoardForm onCreated={onCreated} onBusyChange={setCreating} />
      <p>
        <button type="button" onClick={onSkip} disabled={skipping || creating}>
          Skip for now
        </button>{' '}
        You can create a board later from the board switcher.
      </p>
    </div>
  );
}
