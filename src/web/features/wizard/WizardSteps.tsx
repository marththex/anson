import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import { WIZARD_STEPS } from '../../../shared/wizard.js';
import type { WizardPosition, WizardStep } from '../../../shared/wizard.js';

/** Steps whose phase has shipped (REQ-ACC-09#1): all five since Phase 3. */
export const SHIPPED_STEPS: readonly WizardStep[] = [
  'admin',
  'model',
  'board',
  'invite',
  'project',
];

const LABELS: Record<WizardStep, string> = {
  admin: 'Create the admin account',
  model: 'Connect a model',
  board: 'Create the first board',
  invite: 'Invite people',
  project: 'Tell Anson about the project',
};

/** Keeps only step names this client knows; the server's lists are not trusted blindly. */
export function knownSteps(list: readonly string[]): WizardStep[] {
  return WIZARD_STEPS.filter((step) => list.includes(step));
}

/**
 * The first shipped step that is neither done nor skipped, else `complete`. Step 5 shows only when
 * a model was connected in step 2 and a board exists (REQ-ACC-09#3), so a skipped model or board
 * settles it too.
 */
export function visibleStep(done: readonly string[], skipped: readonly string[]): WizardPosition {
  const settled = new Set([...done, ...skipped]);
  if (skipped.includes('model') || skipped.includes('board')) settled.add('project');
  return SHIPPED_STEPS.find((step) => !settled.has(step)) ?? 'complete';
}

/** A step heading that takes focus when it mounts (a step change), so screen readers announce it. */
export function StepHeading({
  children,
  focusOnMount = false,
}: {
  children: ReactNode;
  focusOnMount?: boolean;
}): ReactNode {
  const ref = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusOnMount) ref.current?.focus();
  }, [focusOnMount]);
  return (
    <h1 ref={ref} tabIndex={-1}>
      {children}
    </h1>
  );
}

/** Progress as text and a list, never colour alone. */
export function WizardProgress({
  current,
  done,
  skipped = [],
}: {
  current: WizardPosition;
  done: readonly string[];
  skipped?: readonly string[];
}): ReactNode {
  const total = SHIPPED_STEPS.length;
  const index = SHIPPED_STEPS.findIndex((step) => step === current);
  const summary =
    index >= 0
      ? `Step ${index + 1} of ${total}: ${LABELS[SHIPPED_STEPS[index] ?? 'admin']}`
      : `All ${total} ${total === 1 ? 'step is' : 'steps are'} done`;
  return (
    <nav aria-label="Setup progress" className="wizard-progress">
      <p>{summary}</p>
      <ol>
        {WIZARD_STEPS.filter((step) => SHIPPED_STEPS.includes(step)).map((step) => {
          const status = done.includes(step)
            ? 'done'
            : skipped.includes(step)
              ? 'skipped'
              : step === current
                ? 'current'
                : 'to do';
          return (
            <li key={step} aria-current={step === current ? 'step' : undefined}>
              {LABELS[step]} ({status})
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
