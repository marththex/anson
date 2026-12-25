import { ESTIMABLE_TYPES, isCommitted } from '../../domain/rules.js';
import type { Finding, RuleState } from './types.js';

/**
 * Committed work with no points: an unarchived story, bug or spike in the active sprint, in a
 * To Do, In Progress or Review column (`isCommitted`), whose points are unset. Backlog and planned
 * sprint items are not committed yet, so they raise nothing.
 */
export function missingEstimateFindings(state: RuleState): Finding[] {
  const active = new Set(state.sprints.filter((s) => s.state === 'active').map((s) => s.id));
  const groups = new Map(state.columns.map((c) => [c.id, c.statusGroup]));
  const out: Finding[] = [];
  for (const item of state.items) {
    const group = groups.get(item.columnId);
    if (item.archived || group === undefined || !isCommitted(group)) continue;
    if (item.sprintId === null || !active.has(item.sprintId) || item.points !== null) continue;
    if (!ESTIMABLE_TYPES.includes(item.type)) continue;
    out.push({
      kind: 'missing_estimate',
      itemIds: [item.id],
      fingerprint: `missing_estimate:${item.id}`,
      details: { sprintId: item.sprintId, type: item.type, statusGroup: group },
    });
  }
  return out;
}
