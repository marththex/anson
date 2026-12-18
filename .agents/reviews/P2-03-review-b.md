# P2-03 review B

Verdict: approved (0 high, 0 medium, 5 low).

## Verification run
- `npx jest test/integration/migration-0002 test/integration/grants`: 2 suites, 100 tests pass.
- `npx jest --selectProjects integration`: 15 suites, 392 tests pass.
- `npm run check:test-leftovers`: "No test leftovers."
- eslint on the three changed test files is clean; prettier is clean on the new test and decisions.md.
- Throwaway probe (deleted afterwards, no processes left) as `anson_app`:
  - `select ... from boards where id=$1 for no key update` works with only column-level UPDATE grants.
  - `select ... for update` works on `board_state` and `columns`.
  - Inserting `board_state` and `board_members` (FK checks) while another transaction holds the board lock does not block (FOR KEY SHARE does not conflict with FOR NO KEY UPDATE).
  - Re-adding a removed member with `insert ... on conflict (board_id, user_id) do update set role, removed_at = null, added_by` works.
  - Anson can be a viewer and member; owner is refused by the CHECK.
  - Key edge cases (`AB`, `ABCDEF` accepted; `A`, `a1`, `1A`, `ABCDEFG`, `AB\n` refused) and rank edge cases (`''`, `V0`, `a b`, `V\n` refused) match `BOARD_KEY_PATTERN` and `isValidRank`.
  - Plans: the board list per user uses `board_members_user_id_idx` plus `boards_pkey`; columns by board uses `columns_board_rank_idx` (incremental sort on id for ties).

## Command writes against the grants (all covered)
- `board.create`: INSERT boards, board_state, board_members (owner, Anson as member), columns. OK (INSERT).
- `board.update` / `autonomy.setMode` / `budget.set`: UPDATE name, timezone, working_days, sprint_length_days, sprint_start_dow, stale_days, autonomy_mode, autonomy_custom, budget_*_tokens, version. OK.
- `board.archive` / `board.restore`: archived_at, version. OK.
- per-board lock `FOR NO KEY UPDATE` on boards: needs UPDATE on at least one column; verified.
- `column.create`: INSERT. `column.update`: name, wip_limit, version. `column.reorder`: rank, version. `column.archive`: archived_at, version (item moves are on `items`, Phase 2 later). `status_group` immutable at the grant level (design 3.3). OK.
- `member.add` (new row, or re-add by upsert), `member.setRole`, `member.remove`: role, removed_at, added_by. OK.
- `board_state` counters and `anson.pause/resume`: next_*_number, anson_paused, drafting_warmup, updated_at. OK.
- Board invites (P2-07): `invites.board_id` FK exists, UPDATE on invites already granted in 0001 for revoke and accept; accept inserts `board_members`. OK.
No schema gap blocks P2-05, P2-06 or P2-07.

## Findings

### LOW-1: decisions.md misstates the design on token budgets (migrations/0002_boards.sql:68-69, docs/decisions.md P2-03 first entry)
The entry says "the design gives no bounds" for token budgets. Design 4.3 `budget.set` gives `runTokens(1000-2e6)`, `dayTokens(10000-2e8)`. Defaults (100000, 2000000) fit. The `>= 0` CHECK is not wrong, but the note is, and it contradicts the migration's own "CHECKs mirror the Zod bounds" rule.
Fix: correct the decision text, and optionally tighten to `budget_run_tokens between 1000 and 2000000` and `budget_day_tokens between 10000 and 200000000`, with matching test boundaries.

### LOW-2: invites CHECK from 0001 is one-directional (migrations/0001_init.sql:131, not changed by 0002)
`invites_board_role_needs_board_check` forbids a role without a board, but a row with `board_id` set and `board_role` null is accepted (probed). P2-07's accept path needs a role to insert `board_members`; a null role would make accept guess or fail.
Fix: in 0002 add `constraint invites_board_pair_check check ((board_id is null) = (board_role is null))`, plus one test. The existing instance invites (both null) satisfy it.

### LOW-3: `audit_log.board_id` has no foreign key (migrations/0001_init.sql:171-175)
The 0001 comment says it is a plain uuid "until Phase 2 adds boards", and design 3.1 says board-scoped tables reference `boards(id)`. 0002 does not add the FK, and the catalog test exempts `audit_log` entirely, so nothing checks it. Board commands will write audit rows in the same transaction as the board insert, so a nullable FK would be safe.
Fix: `alter table audit_log add constraint audit_log_board_id_fkey foreign key (board_id) references boards (id);` in 0002 (or record in decisions.md why not).

### LOW-4: no DB backstop for the last-owner rule (design 4.3, P2-07)
Confirmed by probe: two unlocked demotions in separate transactions leave zero owners. The design puts the rule in the command (409 `last_owner`) and relies on the per-board lock (boards row, `FOR NO KEY UPDATE`), which serializes `member.setRole`/`member.remove`, so this is not a defect of 0002. P2-07 must take the board lock before counting owners, and any path outside the pipeline that lowers or removes an owner must do the same. The invite-accept insert only adds members, and does not conflict with the lock. Worth a note in decisions.md, and a concurrency test in P2-07.

### LOW-5: test gap for what P2-05 and P2-07 rely on (test/integration/migration-0002.int.test.ts)
No test shows that `anson_app` can take `SELECT ... FOR NO KEY UPDATE` on `boards` or `FOR UPDATE` on `columns` and `board_state` with column-only UPDATE grants, or that the re-add upsert on `board_members` works. Both pass today (probed) but would silently break if someone narrowed the grants.
Fix: add one test for the lock and for the upsert re-add.

## Assumptions checked against the design
- No `updated_at` on boards or columns: matches 3.2. `board_state` has `updated_at`, no `version`: matches.
- `board_state` row inserted by `board.create`: matches 4.3. Anson as member or viewer only: matches the CHECK and `board.create` ("Anson membership as Member").
- `version` columns on boards and columns, `archived_at`, `rank text collate "C"`, `columns_board_rank_idx` partial on `archived_at is null`: match 3.1 and 3.2.
- `guard_anson_user` replacement keeps the trigger attached and freezes username and is_active; tests cover owner and `anson_app`.
- Tests assert behavior (error codes, catalog contents, rows after rollback), no snapshots.
