import { z } from 'zod';

/** The five setup wizard steps in order (REQ-ACC-09#1). Later phases show the others. */
export const WIZARD_STEPS = ['admin', 'model', 'board', 'invite', 'project'] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];

/** `step` is the first step that is neither done nor skipped, or `complete` when none is left. */
export type WizardPosition = WizardStep | 'complete';

export interface WizardState {
  step: WizardPosition;
  done: WizardStep[];
  skipped: WizardStep[];
}

const stepSchema = z.enum(WIZARD_STEPS);

/** The body of `PUT /api/setup/wizard`. `step` is optional and checked, but the server derives it. */
export const wizardInputSchema = z
  .strictObject({
    step: z.enum([...WIZARD_STEPS, 'complete']).optional(),
    done: z.array(stepSchema).max(WIZARD_STEPS.length),
    skipped: z.array(stepSchema).max(WIZARD_STEPS.length),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    for (const key of ['done', 'skipped'] as const) {
      value[key].forEach((step, index) => {
        if (seen.has(step)) {
          ctx.addIssue({ code: 'custom', path: [key, index], message: 'Invalid value.' });
        }
        seen.add(step);
      });
    }
    // Creating the admin is how the wizard starts: it is always done and cannot be skipped.
    if (!value.done.includes('admin')) {
      ctx.addIssue({ code: 'custom', path: ['done'], message: 'Invalid value.' });
    }
  });

export type WizardInput = z.infer<typeof wizardInputSchema>;

/** The first step that is neither done nor skipped (`complete` when every step is settled). */
export function firstUnfinishedStep(done: readonly string[], skipped: readonly string[]) {
  const settled = new Set([...done, ...skipped]);
  return WIZARD_STEPS.find((s) => !settled.has(s)) ?? 'complete';
}

/** Puts steps in wizard order and derives `step`, so every stored state is in one shape. */
export function normalizeWizardState(done: readonly string[], skipped: readonly string[]) {
  const ordered = (list: readonly string[]): WizardStep[] =>
    WIZARD_STEPS.filter((s) => list.includes(s));
  const state: WizardState = {
    step: firstUnfinishedStep(done, skipped),
    done: ordered(done),
    skipped: ordered(skipped),
  };
  return state;
}
