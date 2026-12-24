# P3-12 review A, round 2

## Verdict: APPROVED (0 HIGH, 0 MEDIUM, 3 LOW)

## What I ran
- `npx jest test/integration/migration-0006 test/integration/grants`: 2 suites, 52 tests, all pass.
- `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a copy outside the repo (deleted afterwards): 13 mutants of the new `0006_anson.sql`. 12 killed. 1 survived (see L8).
- `git status`: still only the three new files (plus the review files). 0001 to 0005 are untouched, and their pinned checksums match the files on disk (the test compares both).

## Round 1 fixes
- **M1, fixed.** `model_calls.usage_estimated boolean not null default false` (`migrations/0006_anson.sql:256`).
  - It fits design 7.7: the flag marks that the estimate was stored because the provider sent no usage.
  - It is a plain insert-time column in an append-only table, so no UPDATE grant is needed.
  - The test pins the column and default, and checks that `true` round-trips.
  - Mutations that remove the column or default it to true are both killed.
  - The decision note explains why no other column is needed: a `discardedUsage` or retried attempt is its own `model_calls` row, and reasoning provenance lives in the message content.
- **L2, fixed.** `autonomy_settings_remember_check check (action_type <> 'remember' or level <> 'auto')` (line 41).
  - It matches design 8.1.
  - It blocks no planned flow: presets use ask for `remember` in both modes, `setMode` and `setLevel` already refuse `auto`, and `never` stays allowed.
  - Removing the check or widening it to `level = 'ask'` is killed. The widened version would have blocked `never`.
- **L4, fixed.** `autonomy_suggestions_open_key unique (board_id, action_type) where status='open'` (lines 73-74).
  - It matches the 8.5 rule that a suggestion is inserted only if none is open.
  - The test shows the lifecycle works: open, then accepted or dismissed (with `snooze_until`), which frees the slot, then a new open row inserts. The dismissed row can sit beside the new open one.
  - A snooze on an open row stays allowed. Another action type on the same board is independent.
  - Removing the index, making it non-partial, or making it per-board only are all killed.
  - The snooze check ("no snooze active") stays an app query on dismissed rows, so P3-19 is unaffected.
- **L6, fixed.** The test now pins the SHA-256 of 0001 to 0005 and compares them with the files on disk (with the runner's CRLF normalisation).
- **L7, fixed.**
  - Killed now: run tier narrowed, run `number_check` without `flagged`, suggestion `to_level` widened to `ask`, and the `autonomy_suggestions (board_id, status)` and `anson_runs (board_id, started_at)` index changes.
  - One round-1 survivor remains (L8).
- **L1, L3, L5.** Recorded as decisions. I accept all three.

## Remaining findings (LOW, none blocking)
- **L8.** Widening `anson_runs_tier_check` with an extra value ('x') still passes. The test checks only that `mini` is refused and that the three tiers are accepted. Compare the constraint definition (`pg_get_constraintdef`) if you want this closed.
- **L9.** `migrations/0006_anson.sql` now has CRLF line endings (370 lines), while 0001 to 0005 and the test use LF.
  - Checksum, apply and tests are all fine, because the runner normalises `\r\n` and `.gitattributes` has `eol=lf`.
  - Convert the file to LF anyway so the working-copy bytes match what git will store.
  - Do it before the migration is applied anywhere. The checksum is the same either way.
- **L10.** `autonomy_suggestions` has no index covering the "no snooze active" read in 8.5. That is `(board_id, action_type, snooze_until)` over dismissed rows. At 50-decision cadence this is negligible; ignore it unless P3-19 measures a problem.

## Required for approval
Nothing.
