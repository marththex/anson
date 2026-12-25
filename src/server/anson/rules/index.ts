/**
 * The rules layer (REQ-TOOL-07, design 7.10): pure functions of board state and an injected clock.
 * No database access and no model call in this folder except `load.ts`, which only reads.
 */
import { blockedFindings } from './blocked.js';
import { missingEstimateFindings } from './estimates.js';
import { staleFindings } from './stale.js';
import type { Finding, RuleState } from './types.js';
import { wipFindings } from './wip.js';

export { blockedFindings } from './blocked.js';
export { missingEstimateFindings } from './estimates.js';
export { staleFindings } from './stale.js';
export { isLastWorkingDay, isMidpointWorkingDay, sprintDayFacts } from './triggers.js';
export type { SprintDayFacts } from './triggers.js';
export type * from './types.js';
export { wipFindings } from './wip.js';

/** Every finding of the four rules, in a stable order (kind, then fingerprint). */
export function evaluateRules(state: RuleState, now: Date): Finding[] {
  return [
    ...staleFindings(state, now),
    ...wipFindings(state),
    ...missingEstimateFindings(state),
    ...blockedFindings(state),
  ].sort((a, b) =>
    a.kind === b.kind ? a.fingerprint.localeCompare(b.fingerprint) : a.kind.localeCompare(b.kind),
  );
}
