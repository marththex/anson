import type { Queryable } from '../commands/context.js';

/**
 * The read side of earned-autonomy suggestions (design 5.2, 8.5): one board's rows of
 * `autonomy_suggestions`, newest first, scoped by board id. The writes are `earned.ts` (create)
 * and the `suggestion.decide` command (decide).
 */

export interface SuggestionView {
  id: string;
  actionType: string;
  toLevel: 'auto';
  /** `{window, approved, rate}`: counts and a ratio. */
  stats: Record<string, unknown>;
  status: 'open' | 'accepted' | 'dismissed';
  createdAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  /** Set on a dismissed suggestion: no new one for the action type before this time. */
  snoozeUntil: string | null;
}

interface SuggestionSqlRow {
  id: string;
  action_type: string;
  to_level: 'auto';
  stats: Record<string, unknown>;
  status: 'open' | 'accepted' | 'dismissed';
  created_at: Date;
  decided_by: string | null;
  decided_at: Date | null;
  snooze_until: Date | null;
}

export async function listSuggestions(
  db: Queryable,
  boardId: string,
  options: { status?: SuggestionView['status']; limit: number },
): Promise<SuggestionView[]> {
  const rows = await db.query<SuggestionSqlRow>(
    `SELECT id, action_type, to_level, stats, status, created_at, decided_by, decided_at,
            snooze_until
       FROM autonomy_suggestions
      WHERE board_id = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY created_at DESC, id DESC
      LIMIT $3`,
    [boardId, options.status ?? null, options.limit],
  );
  return rows.map((r) => ({
    id: r.id,
    actionType: r.action_type,
    toLevel: r.to_level,
    stats: r.stats,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at?.toISOString() ?? null,
    snoozeUntil: r.snooze_until?.toISOString() ?? null,
  }));
}
