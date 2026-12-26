import { useId } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { getJson } from '../../api/query.js';
import { ModelsTab, TIERS_KEY } from '../settings/ModelsTab.js';
import type { TiersResponse } from '../settings/modelTypes.js';
import { StepHeading } from './WizardSteps.js';

/**
 * Wizard step 2, "Connect a model" (REQ-ACC-09#2, #3, #6). It is the Models tab itself (provider
 * form, tier mapping, Test connection), so the two cannot drift apart. The step can be skipped:
 * Anson features then stay off and the board works by hand. Continue needs all three tiers mapped.
 */
export function StepModel({
  onContinue,
  onSkip,
  busy,
}: {
  onContinue: () => void;
  onSkip: () => void;
  busy: boolean;
}): ReactNode {
  const noteId = useId();
  const stateId = useId();
  const tiers = useQuery({
    queryKey: TIERS_KEY,
    queryFn: getJson<TiersResponse>('/api/admin/tiers'),
  });
  const connected = tiers.data?.modelConnected === true;
  return (
    <div>
      <StepHeading focusOnMount>Connect a model</StepHeading>
      <p>
        Anson works with any model provider that has a compatible chat API, local or in the cloud.
        Add a provider, map the three tiers to it and press Test connection.
      </p>
      <ModelsTab />
      <p>
        <button
          type="button"
          onClick={onContinue}
          disabled={busy || !connected}
          aria-describedby={stateId}
        >
          Continue
        </button>{' '}
        <button type="button" onClick={onSkip} disabled={busy} aria-describedby={noteId}>
          Skip for now
        </button>
      </p>
      <p id={stateId}>
        {connected
          ? 'A model is connected. Continue to the next step.'
          : 'Continue is available once a model is connected.'}
      </p>
      <p id={noteId}>
        If you skip, Anson features stay off and the board works manually. You can connect a model
        later in Settings, Models.
      </p>
    </div>
  );
}
