/**
 * The one definition of "this event was undone" (design 4.4, "undo of an undo restores the first
 * change"): an event is undone when it has an undo (an event that names it in `undo_of`) that is not
 * itself undone, by the same rule, at any depth. So a change that was undone, then restored by
 * undoing that undo, then undone again, and so on, is undone after an odd number of steps and live
 * after an even number. `hasLiveUndo` (commands), `undo.run`, the event feed, the activity feed and
 * the net-effect guards of a sprint start or completion all use this one expression.
 */

/**
 * An SQL boolean expression, true when the event row `alias` (a row of `events`, with `board_id` and
 * `id`) is undone. `alias` is a fixed identifier chosen by the caller, never user input.
 *
 * The undo chain of an event is a tree (an undo names one event, an event can have several undos
 * over time, and one undo command can write several events that name the same one). The expression
 * collects that tree through `events_board_undo_of_idx`, then settles it from the newest event
 * down: an undo has a higher id than the event it names, so when an event is reached all of its
 * undos are settled, and it is undone exactly when one of them is not. An event nobody undid
 * answers at once, before any of that is built, so the common case costs one index probe.
 *
 * Every name the expression introduces starts with `ud_`, so none can clash with the caller's alias.
 */
export function undoneSql(alias: string): string {
  return `CASE
  WHEN NOT EXISTS (
    SELECT 1 FROM events ud_k WHERE ud_k.board_id = ${alias}.board_id AND ud_k.undo_of = ${alias}.id
  ) THEN false
  ELSE (
    WITH RECURSIVE
      ud_tree (id, parent) AS (
        SELECT ud_u.id, ud_u.undo_of FROM events ud_u
         WHERE ud_u.board_id = ${alias}.board_id AND ud_u.undo_of = ${alias}.id
        UNION ALL
        SELECT ud_u.id, ud_u.undo_of FROM events ud_u JOIN ud_tree ud_t ON ud_u.undo_of = ud_t.id
         WHERE ud_u.board_id = ${alias}.board_id
      ),
      ud_order (id, n) AS (
        SELECT id, row_number() OVER (ORDER BY id DESC) FROM ud_tree
      ),
      ud_fold (n, live) AS (
        SELECT 0::bigint, ARRAY[]::bigint[]
        UNION ALL
        SELECT ud_f.n + 1,
               CASE WHEN EXISTS (
                      SELECT 1 FROM ud_tree ud_c WHERE ud_c.parent = ud_o.id AND ud_c.id = ANY (ud_f.live))
                    THEN ud_f.live ELSE ud_f.live || ud_o.id END
          FROM ud_fold ud_f JOIN ud_order ud_o ON ud_o.n = ud_f.n + 1
      )
    SELECT EXISTS (
      SELECT 1 FROM ud_tree ud_c
       WHERE ud_c.parent = ${alias}.id
         AND ud_c.id = ANY ((SELECT live FROM ud_fold ORDER BY n DESC LIMIT 1)::bigint[])
    )
  )
END`;
}
