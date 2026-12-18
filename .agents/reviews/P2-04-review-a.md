# P2-04 review A (migration 0003)

Verdict: approved. 0 high, 0 medium, 3 low.

## Verification run (all foreground)

- `npx jest test/integration/migration-0003 test/integration/migration-0002 test/integration/grants test/integration/audit`: 4 suites, 228 tests passed.
- `npx jest --selectProjects integration` (full integration project): 16 suites, 506 tests passed.
- `npm run lint` (eslint and prettier): clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers" (also after my probes).
- Throwaway probes (temp integration test files, deleted afterwards; `git status` shows only the task files):
  - Command write simulation as `anson_app`:
    - item create: counter bump, item insert, event insert, `last_anson_event_id` update.
    - item update with `FOR UPDATE` and `RETURNING *`.
    - item move to a Done column with `done_at`, setSprint, archive, clear `blocked_reason`.
    - sprint start with commitments under `start_no` 1, undo of start, restart under `start_no` 2.
    - sprint complete and its undo, capacity `ON CONFLICT DO UPDATE` upsert run twice.
    - link, unlink and re-link, comment add/edit/archive.
    - system event with a null `actor_id`, event with `undo_of`, an item with `source_retro_id` set at insert.
    - All succeeded. Denied as intended: `sprints.number` update, `items.key` update, `FOR UPDATE` on events and commitments, owner UPDATE on `sprint_commitments` (23001).
  - Constraint edges: `blocked_reason` '' is rejected (clear it with null), a rank ending in `0` is rejected, a rank like `0001` is accepted, an unknown `audit_log.board_id` is rejected (23503).
  - Mutation check of the 0002 catalog fix: with `attname` uncast the arrays arrive as a string (the old `typeof` was `string`). With `::text` they are real arrays. A probe table `bad_child(board_id -> boards, item_id -> items(id))` yields `child_cols ['item_id']`, which the test's `indexOf('board_id') === -1` branch reports. The check is real now.

## Acceptance criteria

1. Tables and columns match design 3.2. The `search` generated tsvector has a GIN index. The `sprints_one_active_idx` partial unique index, unique `(board_id, number)` and `(board_id, key)` on items, `start_no`, `rank text collate "C"`, `events.id` as `generated always` identity, and the (board,id) and (board,item,id) event indexes are all present and asserted from the catalog.
2. `events` and `sprint_commitments` carry the `forbid_update_delete` trigger and have INSERT and SELECT only. Every other new table has INSERT and SELECT plus per-column UPDATE. This follows the P2-03 convention and is asserted from the catalog. The grants test passes.
3. The integration tests cover the second active sprint, the duplicate item number, and events UPDATE/DELETE rejected for the owner (23001) and `anson_app` (42501).
4. Carry-overs:
   - `is_iso_weekday_set` is replaced with `create or replace` and now has `array_ndims(days) = 1`. The result for an empty array is false (`null and false`), so '{}' is still rejected. Test covers 2D, empty and direct calls.
   - `invites_board_pair_check` is added. 0001 data cannot violate it, because 0001/0002 code never sets `board_id` without `board_role`. The migration test applies 0003 over a database holding a board invite and a plain invite and keeps both rows.
   - `audit_log_board_id_fkey` is nullable. Boards are never deleted, so audit rows can never dangle. The migration test migrates a database that already has an audit row naming a board.

## Grants against P2-08 to P2-12

Each write path I checked is covered:
- Items: create (counter, insert, then `last_anson_event_id`), update, move (`column_id`, `rank`, `done_at`), rank and rebalance (`rank` only, a one-row update), setSprint, and archive/unarchive.
- Links: link, unlink and relink.
- Comments: add, edit, archive.
- Sprints: create, update, start, complete, and their undo.
- Capacity upsert.
- Commitments: insert only.

Immutable by grant: id, `board_id`, number, key, type, `created_by`, `created_at`, `source_retro_id`, sprint number. No command in the design changes any of these.

## Findings

### LOW-1: `sprint.created` is "undoable: yes" in design 4.3, but sprints have no `archived_at` and nothing can delete a row
`migrations/0003_items_sprints_events.sql:60-96`, `docs/decisions.md` (P2-04 sprints entry).
P2-12's "created entities (archive)" rule cannot apply to a sprint. The migration follows the design column list, so this is a design contradiction, not a migration bug. Fix: either add a nullable `archived_at` to `sprints` now (0003 is still uncommitted, so it is free, plus a column grant and `sprints.archived_at` handling in P2-10/11), or add a decision that `sprint.created` events are written with `undoable = false`. Do one of these before P2-10.

### LOW-2: Users on `sprint_capacity`, `items.assignee_id` and `comments.author_id` are plain foreign keys to `users`, not tied to board membership
`migrations/0003_items_sprints_events.sql:118,225,326`.
Cross-board references between board tables are impossible, but the DB would accept a capacity row for a non-member. Design 3.1 only requires composite FKs for parent-child board tables, and P2-08/P2-10 enforce membership in the command. Optional hardening: a composite FK `(board_id, user_id) -> board_members(board_id, user_id)` on `sprint_capacity`. Make sure P2-10 has a test for the non-member case.

### LOW-3: No index leading with `(board_id, column_id)` on items
`migrations/0003_items_sprints_events.sql:172-177`.
The design lists only the indexes that were created. `items_board_scope_idx` starts `(board_id, sprint_id, column_id, rank, id)`. Neighbour lookup for item.move, the WIP count and `column.archive` with `moveItemsTo` filter by `column_id` without `sprint_id`. This is only a performance concern at large board sizes. Consider `(board_id, column_id, rank, id) where archived_at is null` when P2-09 is profiled.

## Constraint review (no false rejections found)

- `blocked_reason` CHECK: non-empty, at most 500, equal to its ASCII-whitespace-trimmed form. A JS `trim()`ped value always satisfies it, because JS trims a superset. Clearing uses null, and '' is rejected, which matches the P2-08 rule that a whitespace-only reason is invalid.
- Key pattern `^[A-Z][A-Z0-9]{1,5}-[1-9][0-9]*$` plus `split_part(key,'-',2) = number::text` matches the board key rule.
- `events.actor_id` is required unless the actor is `system`. This matches the design: Anson events carry the Anson user id.
- `undoable` with no default is deliberate, so every command must decide.
- Event `entity_type` list covers every event family in design 4.3 (board events use entity 'board', 'column' or 'member').
- Composite FKs: events to item and sprint, `undo_of`, `last_anson_event_id`, links, comments, commitments, capacity, items to column, sprint and parent. All use `(board_id, id)`. The catalog test now checks them, and per-table cross-board rejection tests exist.
- Migration safety: one transaction, no data rewrite. `create or replace` on the function does not re-validate existing `boards` rows (any pre-existing 2D `working_days` would survive, but that data cannot exist in a released install).
