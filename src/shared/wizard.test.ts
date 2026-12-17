import { firstUnfinishedStep, normalizeWizardState, wizardInputSchema } from './wizard.js';

describe('wizard progress', () => {
  it('resumes at the first step that is neither done nor skipped', () => {
    expect(firstUnfinishedStep(['admin'], [])).toBe('model');
    expect(firstUnfinishedStep(['admin'], ['model'])).toBe('board');
    expect(firstUnfinishedStep(['admin', 'board'], [])).toBe('model');
    expect(firstUnfinishedStep(['admin', 'model', 'board', 'invite', 'project'], [])).toBe(
      'complete',
    );
    expect(firstUnfinishedStep(['admin', 'board', 'invite', 'project'], ['model'])).toBe(
      'complete',
    );
  });

  it('puts steps in wizard order and drops unknown names', () => {
    expect(normalizeWizardState(['board', 'admin', 'bogus'], ['model'])).toEqual({
      step: 'invite',
      done: ['admin', 'board'],
      skipped: ['model'],
    });
  });

  it('accepts a valid body and refuses unknown, repeated, overlapping and missing-admin bodies', () => {
    const ok = wizardInputSchema.safeParse({ done: ['admin'], skipped: ['model'] });
    expect(ok.success).toBe(true);
    for (const body of [
      { done: ['model'], skipped: [] },
      { done: ['admin', 'admin'], skipped: [] },
      { done: ['admin'], skipped: ['admin'] },
      { done: ['admin', 'model'], skipped: ['model'] },
      { done: ['admin', 'nope'], skipped: [] },
      { done: ['admin'], skipped: [], extra: 1 },
      { done: ['admin'], skipped: [], step: 'nope' },
      { done: ['admin'] },
      'text',
      null,
    ]) {
      expect(wizardInputSchema.safeParse(body).success).toBe(false);
    }
  });
});
