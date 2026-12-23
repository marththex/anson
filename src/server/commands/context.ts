import type { QueryResultRow } from 'pg';
import { BOARD_KEY_PATTERN } from '../../shared/commands/boards.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Pool } from '../db/pool.js';
import type { Tx } from '../db/tx.js';
import { effectiveRole } from './permissions.js';
import type { BoardContext, BoardRoleName } from './types.js';

/** Anything that can run a read query: a `Tx`, or a pool through `poolQueryable` (read endpoints). */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: readonly unknown[],
  ): Promise<R[]>;
}

export function poolQueryable(pool: Pool): Queryable {
  return {
    async query<R extends QueryResultRow>(text: string, values: readonly unknown[] = []) {
      return (await pool.query<R>(text, [...values])).rows;
    },
  };
}

/** Who asks. `isAdmin` comes from the `users` row, not from the caller's claim. */
export type Principal = { kind: 'user'; userId: string; isAdmin: boolean } | { kind: 'system' };

const notFound = (): Result<never> => err(commandError('not_found', 'Board not found.'));

interface BoardRow {
  id: string;
  key: string;
  version: number;
  archived: boolean;
  anson_paused: boolean;
  member_role: BoardRoleName | null;
}

/**
 * The only place board membership is read (REQ-BRD-04.2); read endpoints use it too. Returns
 * `not_found` for a missing board and for a caller who is neither a member (`removed_at` null)
 * nor an instance Admin, so the two cases look the same (REQ-BRD-03). The system actor acts as
 * Owner without a membership row.
 */
export async function loadBoardContext(
  db: Queryable,
  boardKey: string,
  principal: Principal,
): Promise<Result<BoardContext>> {
  // No board has a key of another shape, and a stray byte (a NUL from a URL) must not reach the
  // driver as an error: it is simply a board that does not exist.
  if (!BOARD_KEY_PATTERN.test(boardKey)) return notFound();
  const userId = principal.kind === 'user' ? principal.userId : null;
  const rows = await db.query<BoardRow>(
    `SELECT b.id, b.key, b.version, b.archived_at IS NOT NULL AS archived,
            COALESCE(s.anson_paused, false) AS anson_paused, m.role AS member_role
       FROM boards b
       LEFT JOIN board_state s ON s.board_id = b.id
       LEFT JOIN board_members m
              ON m.board_id = b.id AND m.user_id = $2::uuid AND m.removed_at IS NULL
      WHERE b.key = $1`,
    [boardKey, userId],
  );
  const row = rows[0];
  if (row === undefined) return notFound();
  const isAdmin = principal.kind === 'user' && principal.isAdmin;
  const role = principal.kind === 'system' ? 'owner' : effectiveRole(row.member_role, isAdmin);
  if (role === null) return notFound();
  return ok({
    id: row.id,
    key: row.key,
    version: row.version,
    archived: row.archived,
    ansonPaused: row.anson_paused,
    role,
    membershipRole: row.member_role,
    isAdmin,
  });
}

/** Takes the per-board lock (design 4.2): `FOR NO KEY UPDATE` on the board row, held to commit.
 * Returns the board id, or null when no board has that key. */
export async function lockBoardByKey(tx: Tx, boardKey: string): Promise<string | null> {
  const rows = await tx.query<{ id: string }>(
    'SELECT id FROM boards WHERE key = $1 FOR NO KEY UPDATE',
    [boardKey],
  );
  return rows[0]?.id ?? null;
}

/** The same lock by id. `board.create` calls this right after inserting the board, before any
 * other write. */
export async function lockBoard(tx: Tx, boardId: string): Promise<void> {
  const rows = await tx.query('SELECT 1 FROM boards WHERE id = $1 FOR NO KEY UPDATE', [boardId]);
  if (rows.length === 0) throw new Error('lockBoard: board does not exist');
}

/** One entry of the board switcher (`listBoards`). */
export interface BoardListEntry {
  id: string;
  key: string;
  name: string;
  archived: boolean;
  /** The caller's effective role (an Admin acts as Owner everywhere). */
  role: BoardRoleName;
  /** The caller's own membership, or null (an Admin looking at a board they are not in). */
  membershipRole: BoardRoleName | null;
}

interface BoardListRow {
  id: string;
  key: string;
  name: string;
  archived: boolean;
  member_role: BoardRoleName | null;
}

/**
 * The boards a user may see, from the same membership rule as `loadBoardContext` (this module is
 * the only reader of `board_members` for access decisions). Default: boards the user is a live
 * member of, archived ones hidden (REQ-BRD-06.2). `all` (Admins only, checked by the caller):
 * every board including archived ones, so an Admin can restore them.
 */
export async function listBoards(
  db: Queryable,
  principal: { userId: string; isAdmin: boolean },
  options: { all: boolean },
): Promise<BoardListEntry[]> {
  const all = options.all && principal.isAdmin;
  const rows = await db.query<BoardListRow>(
    `SELECT b.id::text AS id, b.key, b.name, b.archived_at IS NOT NULL AS archived,
            m.role AS member_role
       FROM boards b
       LEFT JOIN board_members m
              ON m.board_id = b.id AND m.user_id = $1::uuid AND m.removed_at IS NULL
      WHERE $2::boolean OR (m.user_id IS NOT NULL AND b.archived_at IS NULL)
      ORDER BY lower(b.name), b.key`,
    [principal.userId, all],
  );
  return rows.map((r) => ({
    id: r.id,
    key: r.key,
    name: r.name,
    archived: r.archived,
    role: effectiveRole(r.member_role, principal.isAdmin) ?? 'viewer',
    membershipRole: r.member_role,
  }));
}
