# P3-12 review B (round 1): Migration 0006, Anson tables

Verdict: **APPROVED** (0 HIGH, 0 MEDIUM, 8 LOW). I did not read review A or verdict A.

## What I ran

- `npx jest test/integration/migration-0006 test/integration/grants test/integration/isolation`: 3 suites, 62 tests, all pass.
- `npm run check:test-leftovers`: "No test leftovers".
- `prettier --check`, `eslint` on the new test, and `tsc --noEmit -p tsconfig.test.json`: clean.
- Regression of the suites that count or pin migrations (migrate, migration-0001/2/3/5, test-db, health, main-entry, seed): 9 suites, 370 tests, all pass.
- **Mutation run** on a copy of the repo outside the working folder (junction to `node_modules`, since deleted): 49 single-line mutations of `0006_anson.sql`, each run against migration-0006 plus grants. 46 killed. The three survivors are listed under T1 and T2 (none hides a real defect). My first batch of multi-line mutations did not match because of CRLF, so I re-ran them with LF normalisation and they were killed too.
- **Flow probe** on a throwaway test DB (also outside the repo, as `anson_app` and as owner), covering the flows below.

## Flows walked against the schema (all workable without editing an applied migration)

| Flow | Result |
| --- | --- |
| `board.create` seeds the preset | INSERT works. `autonomy_settings_remember_check` refuses `remember = auto`, as 8.1 says. |
| `autonomy.setMode` and `setLevel` | `INSERT .. ON CONFLICT (board_id, action_type) DO UPDATE SET level, updated_by, updated_at` works as `anson_app`. Updating `created_at` is denied, as intended. `updated_by` is null for system writes. |
| Pause and budget | They use `board_state.anson_paused` and `boards.budget_*` (0002). Nothing is missing. |
| Proposal create | Pending, with `base_version`, `base_event_id` (composite FK to events), `batch_id`, `run_id`, a create with null item. |
| Proposal accept with edits, reject, batch | One UPDATE of status, decided_by, decided_at, decision, final_input, result_event_ids and updated_at works. `input` and `preview` stay immutable, so the original draft text survives for P6. |
| Proposal supersede and expire | `UPDATE status, updated_at` works. |
| Conflict | `base_version` and `base_event_id` are stored. The events join is by `(board_id, item_id)`. |
| Undo of a run, activity feed | No new column is needed: `events.run_id` and `undo_of` exist, and `events_run_idx` and `anson_runs (board_id, started_at)` serve the feed. |
| Memory proposal, accept, forget, 50 cap | An accepted Anson entry is `source='anson'` with `approved_by` and `source_run_id` (composite FK). Forget is an UPDATE of `archived_at` and `version`. The cap is in the command, with a partial index for the count. |
| Warm-up and earned suggestions | `proposals_board_deciding_idx` (partial, `decided_at desc`) serves "latest 50 decided". Suggestion insert, dismiss (status `dismissed`, decided_*, `snooze_until`) and a new suggestion after a dismiss all work. The partial unique index makes "one open" atomic. |
| Run: steps, budget, tier-up, cancel | Run UPDATE of status, finished_at, token counters, steps, writes, error_code and number_check works. A call row `status='error'`, `error_code='cancelled'` works. `usage_estimated` covers the 7.7 flag. |
| Streaming chat, partial message | Messages are inserted once, at the end, with `seq`. A cancelled or timed-out partial text is a normal insert. `unique (conversation_id, seq)` holds. The board channel upsert `ON CONFLICT (board_id) WHERE kind='board' AND archived_at IS NULL DO NOTHING` works. |

## What was correct

- **Board isolation.** Every reference to a board table is composite on `(board_id, id)`: conversation, run, item, event, message and memory run links. The only FKs that leave the board are to `users` and `model_providers`, both instance tables. The test reads the catalog for this and also does real cross-board inserts for every composite FK. No FK uses ON DELETE CASCADE; every one is NO ACTION. `anson_app` has no DELETE anyway.
- **Append-only.** `model_calls` and `anson_messages` carry the `forbid_update_delete` trigger (owner gets 23001) and `anson_app` has SELECT and INSERT only. As `anson_app` I tried:
  - `TRUNCATE`: refused.
  - `set session_replication_role`: refused.
  - `CREATE TRIGGER`, `CREATE RULE` and `CREATE TABLE`: all refused.
  - `GRANT UPDATE`: a no-op.
  - Table-level `TRIGGER`, `REFERENCES` and `TRUNCATE`: not held.
  - `anson_app` has no PUBLIC grants on these tables.
  - The runner also strips DELETE, TRUNCATE, TRIGGER and REFERENCES after each migration, so a stray grant in this file is neutralised.
- **Privacy.**
  - `model_calls` holds metadata only: tier, provider id, model name (at most 200 characters), token counts, latency, status, and an error code limited to a snake-case pattern. No prompt, response or header is stored.
  - Free text sits only where design 3.2 puts it: messages, proposals, memory, conversation title.
  - No secret column exists.
  - Retro tables are untouched.
  - `stats` is a capped JSON object.
- **Column-level UPDATE grants** match the design, and `board_id`, ids and creators are never updatable. The test pins the exact column list per table.
- **Test quality.** The 46 mutation kills include these:
  - the trigger removed or narrowed;
  - UPDATE granted on append-only tables, or on `proposals.input` or `board_id`;
  - each composite FK weakened to a plain one;
  - the unique, partial and index predicates;
  - the check bounds.

## Findings

All LOW. None blocks a later task.

- **L1** `migrations/0006_anson.sql:45` and the notes (decision 8). "A snooze keeps the row open" and the test line `migration-0006.int.test.ts:721` ("A snoozed suggestion stays open") differ from design 8.5 and the P3-19 acceptance, where dismissing sets `snooze_until = now + 30 days` on a `dismissed` row. The schema allows both (a dismissed row with `snooze_until` works, and the partial unique index frees the slot). Fix: reword the comment and the notes so P3-19 does not hide open-but-snoozed rows by mistake. The "no snooze active" check must read dismissed rows.
- **L2** `migrations/0006_anson.sql:225-231` (`proposals_decided_check`). Terminal states are not guarded in the database. As `anson_app`, `accepted` to `rejected` succeeds, and a decided row can be reopened to `pending` if the decided_* and `final_input` columns are cleared in the same UPDATE. The design says "rejected proposals never run again"; this is enforced only by the command under the board lock. Optional hardening: a `BEFORE UPDATE` trigger that allows only `pending` to anything. Fine to defer.
- **L3** `migrations/0006_anson.sql:279,313`. TRUNCATE by the owner is not blocked (no statement-level trigger). This is the same as `events` and `audit_log`, so it is not specific to this task. Mention only.
- **L4** `anson_runs` and `anson_messages` (lines 106-148, 288-311). Two integrity gaps cannot be expressed by the design's FKs:
  - `anson_messages.run_id` may point at a run of another conversation on the same board.
  - `events.run_id` has no FK, so an event can carry a run id with no run row. The decision is recorded in notes 2 and 23, and activity code must join runs first.
- **L5** `anson_app` cannot `SELECT .. FOR UPDATE/SHARE` on `anson_messages` or `model_calls`: any lock clause there is denied (verified). Seq assignment should lock the conversation row (it has UPDATE columns, so `FOR UPDATE` and `FOR NO KEY UPDATE` work), not the messages. A note for P3-20 and P3-27.
- **L6** `proposals_board_status_idx` is `(board_id, status, created_at)`. The cross-board housekeeping sweeps (`proposal.expire`, stuck-`running` runs) filter by status and time without `board_id`, so they cannot use it. Volume is small. A `where status='pending'` or `where status='running'` index could come with the job task.
- **L7** The design is not amended for the additions: `model_calls.usage_estimated`, the `remember` check, the unique open-suggestion index, the board-channel index and the run `finished_at` check. P3-11 did amend `design.md`. Suggest one design line in 3.2 (orchestrator or P3-13).
- **L8** Test gaps found by mutation (the three survivors; two real, one equivalent):
  - **T1** Extra enum values are not detected. Adding `'failed'` to `proposals.status` or `'queued'` to `anson_runs.status` leaves the suite green, because only one bogus value is tried. Pin the accepted set, as was done for `tier` and `number_check`.
  - **T2** Removing `'manual'` from `anson_runs.trigger_type` goes unnoticed. Only a bad value ('cron') is tried, and `schedule`, `event` and `manual` are never inserted on runs or proposals.
  - The third survivor, `grant delete on anson_memory`, is equivalent: the runner strips DELETE after the migration. The text lint in the first describe block would catch `truncate` but not `grant delete`; harmless.

## Verdict

0 HIGH, 0 MEDIUM, 8 LOW: approved.
