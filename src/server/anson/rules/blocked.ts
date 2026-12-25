import { isBlocked } from '../../domain/rules.js';
import type { Finding, RuleState } from './types.js';

/** Unarchived items not in Done that are blocked by `isBlocked` (a reason, or an open blocker). */
export function blockedFindings(state: RuleState): Finding[] {
  const groups = new Map(state.columns.map((c) => [c.id, c.statusGroup]));
  const out: Finding[] = [];
  for (const item of state.items) {
    const group = groups.get(item.columnId);
    if (item.archived || group === undefined || group === 'done') continue;
    if (!isBlocked(item.blockedReason, item.blockers)) continue;
    out.push({
      kind: 'blocked_item',
      itemIds: [item.id],
      fingerprint: `blocked_item:${item.id}`,
      details: {
        statusGroup: group,
        hasReason: (item.blockedReason ?? '').trim() !== '',
        openBlockers: item.blockers.filter((b) => b.archived !== true && b.statusGroup !== 'done')
          .length,
      },
    });
  }
  return out;
}
