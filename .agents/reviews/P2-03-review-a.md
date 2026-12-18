# P2-03 review A: migration 0002 (boards, board_state, board_members, columns, invite FK)

Verdict: approved. High 0, medium 0, low 4.

## Verification run (all in the foreground)

- `npx jest test/integration/migration-0002 test/integration/grants`: 2 suites, 100 tests pass.
- Integration project: 15 suites, 392 tests pass.
- `npm run verify`: passes (62 suites, 1241 passed, 2 skipped; build ok).
- `npm run check:test-leftovers`: "No test leftovers."
- A throwaway SQL probe (jest file under test/integration, deleted afterwards) gave these results as `anson_app` unless noted:
  - `update columns set board_id` and `set status_group` fail with 42501. The owner can change `status_group`, which is expected.
  - Anson as `owner` on insert fails with 23514 on `board_members_anson_not_owner_check`.
  - Anson rename, deactivation, kind change, and a human becoming anson all fail with 23001 or 23505. Deleting the Anson row, `delete from boards` and `truncate boards cascade` fail with 42501.
  - `create or replace function guard_anson_user` and `alter table users disable trigger` fail with 42501.
  - `anson_app` has no `references`, `trigger` or `delete` privilege on the board tables.
- The 0001 data path (users, an invite with a null `board_id`) is covered by the "applies to a database that holds 0001 data" test, which passes. It is forward-only and `0001_init.sql` is untouched (`git status` shows it unchanged).

## Checks against the design

- Tables, columns, types, defaults and nullability match design 3.2 exactly. The test asserts them from `information_schema`.
- `boards`: PK `id`, `unique (key)`, key CHECK `^[A-Z][A-Z0-9]{1,5}$` (rejects a trailing newline, which the test covers). Name 1-100, timezone 1-64, sprint length in (7, 14, 21, 28), start dow 1-7, autonomy mode and stale days 1-365 all equal the Zod bounds. There is no `updated_at`, which matches the design.
- `board_state`: no `version` column. Counters are `>= 1`. The migration inserts no row; the create-board command will, which the design allows ("one row is created with each board").
- `board_members`: PK (board_id, user_id), role enum, and Anson never owner via a hardcoded id. The design says only "never owner", so the assumption "member or viewer" holds, and it is enforced in SQL for insert and update, including as the owner role.
- `columns`: `unique (board_id, id)`, rank `collate "C"`, rank regex identical to `KEY_PATTERN` in `src/shared/rank.ts`, WIP 1-999, name 1-60, status group enum equals `STATUS_GROUPS`, and a partial index on (board_id, rank) where `archived_at is null`.
- Composite FKs: `columns` is the only parent here. A probe child with `foreign key (board_id, column_id) references columns (board_id, id)` rejects a cross-board insert (23503). `anson_app` cannot move a column to another board, because it has no UPDATE on `board_id`.
- `invites_board_id_fkey` is added and still allows a null `board_id`.
- Grants: SELECT and INSERT only, plus per-column UPDATE. `id`, `key`, `created_by`, `created_at`, `board_id`, `user_id` and `status_group` are immutable. The catalog test pins the exact column list.
- `guard_anson_user`: `CREATE OR REPLACE` keeps id, kind, role, password hash and "no human becomes anson", and adds username and is_active. It is enforced for `anson_app` and for the owner, and the 0001 trigger stays attached.
- The other assumptions are consistent with the design: token budgets only `>= 0` (the design gives no bound), no `updated_at` on boards, and the `board_state` row inserted by the command.
- The catalog test reads `information_schema` and `pg_constraint`, so it extends to later migrations.

## Findings

No HIGH and no MEDIUM findings.

### LOW-1: `working_days` accepts multi-dimensional arrays
`migrations/0002_boards.sql:48-55` (`is_iso_weekday_set`) and `:78`. Probe: inserting `'{{1},{2}}'` succeeds, because `cardinality` is 2 and every element is in 1-7. Zod only allows a flat array, so the command layer cannot produce this, but the CHECK is looser than the schema.
Fix: add `and array_ndims(days) = 1` to the function (and, for rigor, `array_lower(days, 1) = 1`). Add a `[[1],[2]]` case to the "rejects" table in `test/integration/migration-0002.int.test.ts` (around line 483).

### LOW-2: Anson's `display_name` and `email` are not frozen
`migrations/0002_boards.sql:19-26`. Probe: `anson_app` can set the Anson row's `display_name` and `email` (both succeed). The task only requires username and is_active, and `users_one_anson_key` and `users_email_lower_key` stay in force. Consider freezing `display_name` too, since the UI and audit trails show it, or record in `docs/decisions.md` that it is deliberately left editable.

### LOW-3: `audit_log.board_id` still has no FK to boards
`migrations/0001_init.sql` (comment: "plain nullable uuid until Phase 2 adds boards") and `test/integration/migration-0002.int.test.ts:330-342`. The design lists only the invites FK as added by Phase 2, so this is not a miss against the criteria. Because `board_id` is nullable, an FK would be possible and would match "board-scoped tables reference boards(id)". Either add a nullable FK in a later migration, or add a one-line decisions entry saying it is left unconstrained on purpose (an append-only table keeps its history).

### LOW-4: `docs/decisions.md` edit outside P2-03 scope
`docs/decisions.md`, around lines 208-209. HEAD held the two P2-02 entries twice, and the working copy removes the second copy. That is a harmless cleanup, but it is an unrelated edit and not mentioned. Mention it in the commit message, or restore it and clean up separately. The P2-03 entries themselves (lines 210-212) are accurate and cover the stated assumptions.
