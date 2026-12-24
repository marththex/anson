# P3-12 review A (round 1): Migration 0006, Anson tables

## Verdict: NOT APPROVED (0 HIGH, 1 MEDIUM, 7 LOW)

The schema matches design 3.2 and 8.x column for column, board scoping, append-only enforcement and grants are correct, and the tests are strong. One gap blocks approval: P3-20 must store "estimate with a flag" (design 7.7, P3-20 acceptance) and nothing in 0006 can hold that flag. Fix it and this is approvable.

## What I ran
- `npx jest test/integration/migration-0006 test/integration/grants`: 2 suites, 51 tests, all pass.
- `npx jest test/integration/isolation test/integration/migrate.int test/integration/migration-0005`: 125 pass.
- `npm run check:test-leftovers`: "No test leftovers."
- `git status`: only the three new files are untracked. Migrations 0001 to 0005 are untouched.
- Mutation testing on a full copy of the repo outside the folder (deleted afterwards, repo untouched): 41 mutations of `0006_anson.sql`. 36 killed. 1 was invalid because of my own `$'` replace bug, and I re-checked its behaviour by reading the test (the `status ok` plus `error_code` rejection is asserted). 5 survived (see L7).

## What is correct
- Every column, type, nullability, default and enum of the eight tables matches design 3.2, 8.3 and 7.9. The column test pins them. Primary keys and indexes match: `(board_id,status,created_at)`, partial pending item, partial deciding index with `decided_at desc`, `model_calls (board_id, occurred_at)`, partial active memory, `(board_id,started_at)`, `(conversation_id)`, `(board_id,user_id,created_at)`.
- Board scoping:
  - Every table has `board_id not null` under an FK to boards.
  - Parents have `unique (board_id,id)` (conversations, runs, proposals, suggestions, memory).
  - Every reference to a board table is composite: proposals to items, runs and events; messages to conversations and runs; runs to conversations; model_calls to runs; memory to runs.
  - The only non-board references are users and model_providers.
  - A test reads the catalog and exercises cross-board rejection for each composite FK.
- Append-only:
  - `model_calls` and `anson_messages` have the `forbid_update_delete` trigger and SELECT and INSERT only.
  - UPDATE is by column, never on `id`, `board_id`, `input` or creators. Everything the P3-13 to P3-20 and P3-27 flows write is covered: run counters, status, finished_at, number_check; proposal decision, final_input, result_event_ids; conversation title, touched_retro, archived_at; memory archived_at and version; suggestion decide and snooze; setting level.
  - No DELETE, TRUNCATE or DDL for `anson_app`, tested per table. The existing grants test picks the new tables up from the catalog.
- Privacy:
  - No secret column, and no prompt or response in `model_calls`. It has only ids, counts, an enum status and a snake-case `error_code`.
  - Free text is only where design 3.2 puts it: summary, reason, title, message content, memory text.
  - `stats` is capped at 4 KiB and must be an object. JSON size caps stop unbounded values.
- Forward-only: nothing is edited or altered in 0001 to 0005, and the file contains no ALTER, DELETE, TRUNCATE or INSERT (the test greps for them). The checksum in `schema_migrations` is verified in the test with the runner's `\r\n` normalisation. The apply, no-op twice and "1 applied, 5 already applied" runs are right.
- Coder decisions, judged:
  - No FK from `events.run_id`: acceptable, see L1.
  - `action_type` as a pattern: acceptable. Design 3.2 lists it as plain `text`, and the closed list lives in `shared/autonomy.ts`.
  - Nullable `updated_by`: acceptable, see L3.
  - The consistency CHECKs: I found none that blocks a state transition that a later task needs. Runs: `finished_at` set exactly when the status is not `running`, which holds for `paused`, `budget_exceeded` and crash recovery to `failed`. Proposals: pending has no decider and no final_input; accepted and rejected need `decided_at`; superseded and expired are free. Suggestions: `decided_at` set exactly when not open, which fits dismiss with `snooze_until`. Conversations: the board channel has a null user, with one live board channel per board.
  - No `version` column on proposals: matches design 3.2. Accept, reject, supersede and expire all run under the per-board lock with a status check, so a version column is not needed.

## Findings

### M1 (MEDIUM): nowhere to store the "estimated usage" flag
`migrations/0006_anson.sql:238-265` (`model_calls`), and the column test at `test/integration/migration-0006.int.test.ts:424-438`.

Design 7.7 says "If [provider usage is] missing, the estimate is stored with a flag". P3-20's acceptance repeats it: "token totals (provider usage, else estimate with a flag)". Design 3.2 lists no column for this on `model_calls` or `anson_runs`, and the table is append-only, so the flag cannot be added later without schema work. P3-20's file list contains no migration. `status` is limited to `ok` or `error`, and `error_code` is only allowed with `error`. The calibration and "excluded from calibration" rules (P3-03 and P3-20) also need to tell estimates from real usage.

Fix: add `usage_estimated boolean not null default false` to `model_calls`, with the column test updated. The alternative is to record in `docs/decisions.md` that P3-20 adds it in 0007. The first is cheaper because 0006 is not yet committed or applied anywhere.

Not a finding, but for the fix to hold: `discardedUsage` (P3-09) needs no column. Failed or retried attempts can be their own `model_calls` rows. The schema allows `status='error'` with tokens, and the daily sum reads them.

### L1 (LOW): `events.run_id` has no FK to `anson_runs`
The 0003 comment says "anson_runs arrives in a later migration". The coder's reason is sound (existing pipeline and undo tests stamp synthetic run ids, and an FK would need ALTER on `events`). Consequence: an event can carry a run id with no run row. P3-17 (undo.run) and P3-20 should treat the run row as the source of truth. Leaving it as a recorded decision is fine.

### L2 (LOW): `remember` could be locked at `ask` or `never` in the schema
`migrations/0006_anson.sql:37-38`. The rule that `remember` cannot be `auto` (design 8.1, hard because memory reaches every prompt) is only enforced in P3-13's command. A CHECK `not (action_type = 'remember' and level = 'auto')` is defence in depth and blocks no planned transition (presets never use `auto` for it).

### L3 (LOW): `autonomy_settings.updated_by` is nullable
`migrations/0006_anson.sql:33`. Design 3.2 does not mark it null. `board.create` and `setMode` always have an acting person, so a not-null value would work. Harmless as written. Say so in the decisions or tighten it.

### L4 (LOW): one open suggestion per action type is not enforced
`migrations/0006_anson.sql:68`. Design 8.5: "no open suggestion exists". A partial unique index on `(board_id, action_type) where status='open'` would make that atomic and cost nothing. It is serialized by the board lock today.

### L5 (LOW): `anson_runs.tier` is not updatable and `model_calls.tier` is the per-call truth
`migrations/0006_anson.sql:353-356`. Tier-up (P3-20) happens mid-run. This is fine as long as the run's tier means the starting tier (design 7.1: "a task template names its starting tier"). Note it in P3-20 so run history and budget views use `model_calls.tier`.

### L6 (LOW): "keeps every earlier migration as shipped" checks names only
`test/integration/migration-0006.int.test.ts:1245-1257`. It does not verify that 0001 to 0005 are unmodified. The runner's checksum guard and git do, so the risk is low, but the test name promises more. Compare the checksums with a pinned list, or rename the test.

### L7 (LOW): five mutants survived, so some constraints are under-tested
- `anson_runs.tier` check widened (adds a value); the test uses one invalid tier and never `planner`, `triage` or `writer` for runs.
- `anson_runs.number_check` loses `flagged` (accepted values are not all tested).
- `autonomy_suggestions.to_level` widened to include `ask`.
- Index `autonomy_suggestions (board_id,status)` reduced to `(status)`.
- Index `anson_runs (board_id,started_at)` reduced to `(started_at)`.

Add accepted-value assertions for those enums and `indexdef` checks for the two indexes, as is already done for the other indexes.

## Required for approval
Resolve M1.
