# P2-04 review B (migration 0003: items, sprints, events)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 8.

## Verification (run in the foreground)
- `npx jest test/integration/migration-0003 test/integration/migration-0002 test/integration/grants test/integration/audit`: 4 suites, 230 tests passed.
- `npm run verify` (after the `sprints.archived_at` change): passed. Jest had 63 suites, 1357 passed and 2 skipped; lint, typecheck and build were clean.
- `npm run check:test-leftovers`: "No test leftovers."
- Throwaway SQL probes ran through a temporary integration test, which is now deleted. `git status` shows only the P2-04 files. No processes were left running.

## What P2-05 and P2-12 need from `events`
- All 21 columns of design 3.2 are present and typed as designed. `entity_type`, `actor_type` and `trigger_type` have CHECKs with the design's value lists.
- `id` is `generated always as identity`, and `unique (board_id, id)` backs the composite FKs. `EXPLAIN` shows the SSE catch-up query (`board_id = $1 and id > $2 order by id`) using `events_board_id_id_key`. Per-item history uses `events_board_item_idx` with a backward scan.
- `command_id` is `not null` and not unique, with a plain index. Design 4.2 says one command's events share a `command_id`, and design 3.2 lists `(command_id)` as an index only. The schema matches both.
- `undo_of` has a composite FK, so it must point at an event of the same board. Several events can name one original. `events_board_undo_of_idx` is partial on `undo_of is not null`, and `EXPLAIN` shows an index-only scan for the "already undone?" lookup, so that check is efficient. A future id is rejected by the FK (23503).
- `undoable` is `not null` with no default.
- `actor_type = 'anson'` requires a non-null `actor_id`, so P2-05 has to write Anson's user id (`...a501`). Decisions.md records this. `system` may have a null `actor_id`.
- UPDATE and DELETE are rejected for the owner role (SQLSTATE 23001) and for `anson_app` (42501).
- Sprint lifecycle probed as `anson_app`:
  - Start, complete, undo complete, undo start and restart all pass.
  - The CHECKs do not block P2-12's undos. `completed_at` can be nulled when going back to `active`. `committed_*` can be nulled. `started_at` stays set.
  - A second active sprint is blocked by the partial unique index.
- Other probes:
  - A duplicate item number or key is rejected.
  - A multi-dimensional or newline label is rejected.
  - Search matches `prb:*`.
  - `days_off = 0.3` is rejected.
  - `anson_app` cannot UPDATE `sprints.number` or `sprints.board_id`, and cannot DELETE.
- The migration is safe on a populated database. The new FK, the invites pair CHECK and the replaced function all apply on top of 0002 data. The test seeds a board, an audit row with a `board_id`, and invites with and without a board, and applies 0003 through the runner. Phase 1 never wrote `invites.board_id` (`auth/invites.ts:31,62`), so the pair CHECK cannot fail on real data.
- The search expression matches design 3.2 exactly, and the GIN index is present.
- The carry-over items each have a test: `array_ndims = 1`, the invites pair CHECK, and the `audit_log.board_id` FK.
- The tests check behavior. There are no snapshots. The catalog test in 0002 now casts `attname::text`, which fixes a check that silently passed.

## Findings (all LOW)
1. **`migrations/0003_items_sprints_events.sql` (`sprints`, lines 87-96): the state machine is not enforced in the database.** The probes accepted `completed -> planned` directly. An insert with `state='active'`, `start_no=0` and no `started_at` also passed. Decisions.md documents this as deliberate, so the command layer must enforce it in P2-11 and P2-12. A safe tightening is `check (state = 'planned' or start_no >= 1)` and `check (state <> 'active' or started_at is not null)`. Both hold after every undo in design 4.4.
2. **`...sql` (`events_actor_id_check`, about line 188): the actor rules are loose.** `actor_type='anson'` accepts any user id, and `actor_type='user'` accepts Anson's id. `system` accepts a non-null `actor_id`. Anson events need no `trigger_type`, `run_id` or `reason`. An empty `reason` ('') passes, although design 4.2 says Anson's reason is 1-200 characters. This is safe while the pipeline is the only writer. P2-05 needs a pipeline test for each case. An optional CHECK is `actor_type <> 'anson' or actor_id = '00000000-0000-4000-8000-00000000a501'`. Also use `char_length(reason) between 1 and 200`.
3. **No index supports the events feed's `actor` filter** (P2-15). `EXPLAIN` shows a backward scan of `(board_id, id)` with a filter. That is fine at v1 scale. If it is slow, add `(board_id, actor_id, id)`. There is also no `(board_id, sprint_id, id)` index, which a per-sprint history would use.
4. **`items.key` prefix is not tied to `boards.key`.** `ZZZ-2` was accepted on board `PRB`. Only the number is tied (`items_key_number_check`). `boards.key` cannot change (no grant), so a trigger would be safe. For now `item.create` is the guarantee. P2-08 should test that the key is built from the board key and the counter.
5. **Archived sprints, design and readers.** Design 3.2 does not list `sprints.archived_at`. Design 3.1 allows it, and decisions.md explains the choice. An item can still point at an archived sprint (probe: `items.sprint_id` updated to an archived sprint). Update the design 3.2 sprints row. P2-09 (`item.setSprint`), P2-10 (overlap check, `next_sprint_number`) and P2-15 (sprint lists) must skip `archived_at is not null`.
6. **`items.source_retro_id` and `events.run_id` have no FK.** This is documented, since `retros` and `anson_runs` arrive later. The Phase 3 and 5 migrations should add them, with composite `(board_id, ...)` FKs for `source_retro_id`. They can be added safely because existing rows are null.
7. **`sprint_commitments.start_no` is not bounded by `sprints.start_no`.** Inserting `start_no = 5` for a sprint at 1 passed. The command layer owns it, and a trigger would be overkill. P2-11 needs an integration test that it writes `sprints.start_no` after the increment.
8. **`truncate` by the owner is not blocked by a trigger.** It currently fails on `events` only because `items.last_anson_event_id` references it. `audit_log` has the same property, and design 3.5 specifies update/delete triggers only. This is informational, not a change request.

No other issues found in `items` (the `done_at` rule is a command rule, since it depends on the column's group; `parent_id` has a same-board FK and a no-self-parent CHECK), `comments`, `item_links` or `sprint_capacity`.
