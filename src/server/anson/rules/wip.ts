import { isOverWipLimit } from '../../domain/rules.js';
import type { Finding, RuleState } from './types.js';

/**
 * Active columns holding more unarchived items than their limit (REQ-BRD-05#6). Exactly at the
 * limit is fine, limit plus one is a breach. One finding per column; its fingerprint is the column
 * and its limit, so a changed count updates the same notice and a changed limit is a new situation.
 */
export function wipFindings(state: RuleState): Finding[] {
  const out: Finding[] = [];
  for (const column of state.columns) {
    if (column.archived || column.wipLimit === null) continue;
    const ids = state.items
      .filter((i) => !i.archived && i.columnId === column.id)
      .map((i) => i.id)
      .sort();
    if (!isOverWipLimit(ids.length, column.wipLimit, 0)) continue;
    out.push({
      kind: 'wip_breach',
      itemIds: ids,
      fingerprint: `wip_breach:${column.id}:${column.wipLimit}`,
      details: {
        columnId: column.id,
        statusGroup: column.statusGroup,
        limit: column.wipLimit,
        count: ids.length,
      },
    });
  }
  return out;
}
