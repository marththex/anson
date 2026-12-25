import { staleCutoff } from '../../domain/working-time.js';
import type { Finding, RuleState } from './types.js';

/**
 * Items in an In Progress or Review column with no event for `staleDays` working days (the board's
 * zone and weekdays), measured from the last event, or from creation only if the item has no event. The
 * column is read by id, so a rename or a move through renamed columns changes nothing. The
 * fingerprint names the item and the column it is stale in.
 */
export function staleFindings(state: RuleState, now: Date): Finding[] {
  const { board } = state;
  const cutoff = staleCutoff(now, board.staleDays, board.workingDays, board.timeZone).getTime();
  const groups = new Map(state.columns.map((c) => [c.id, c.statusGroup]));
  const last = new Map<string, number>();
  for (const e of state.events) {
    const t = e.at.getTime();
    if (t > (last.get(e.itemId) ?? -Infinity)) last.set(e.itemId, t);
  }
  const out: Finding[] = [];
  for (const item of state.items) {
    const group = groups.get(item.columnId);
    if (item.archived || (group !== 'in_progress' && group !== 'review')) continue;
    // The last event, else creation: the same as `COALESCE(max(event), created_at)` in `boardOverview`.
    const since = last.get(item.id) ?? item.createdAt.getTime();
    if (since >= cutoff) continue;
    out.push({
      kind: 'stale_item',
      itemIds: [item.id],
      fingerprint: `stale_item:${item.id}:${item.columnId}`,
      details: { columnId: item.columnId, statusGroup: group, staleDays: board.staleDays },
    });
  }
  return out;
}
