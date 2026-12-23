# P2-06 review A (board and column commands)

Verdict: approved. 0 high, 0 medium, 5 low.

## Verification run
- `npx jest test/integration/board-commands test/integration/pipeline src/server/commands src/shared --detectOpenHandles`: 14 suites, 253 tests pass (board-commands: 68).
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- Throwaway probe of `scrubError` (deleted afterwards). No processes left running. No source files modified.

## Coder's deviations
1. `board.archive` / `board.restore` also write events: acceptable. Design 4.3 lists "audit" but does not forbid events, and the log and open streams need them. Entity type `board` is allowed. Recorded in decisions.md.
2. `board.create` writes no autonomy rows or schedules: acceptable. The tables do not exist yet. P3-13 and P4-09 explicitly extend `board.create` to seed them. `boards.autonomy_mode` holds the mode meanwhile.
3. No-op update succeeds with no bump, event or audit row: acceptable. The version check still runs first. The design is silent, and REQ-BRD-06#3 says "settings changes" write audit, so nothing changed means no row.
4. At most 20 active columns: acceptable. It matches the `board.create` schema max (20) and counts only active columns. The design is silent and decisions.md records it.
5. `column.archive` moves items:
   - The target is the column named by `moveItemsTo` (REQ-BRD-05#3). Existence on this board is checked in `load` (`not_found` for another board's column). Archived or self targets with items give `validation_failed` via `validateColumnArchive`.
   - `done_at` uses `doneAtChange` (set on entering done, clear on leaving, keep for done to done), matching the design 4.3 "Done time" rule. The tests cover all three cases.
   - Non-undoable `item.moved` events are justified, because undo needs the source column to be active and no `column.unarchive` command exists. Design 4.3 does not mark the column events as undoable, and 4.4 lists no column undo.
   - Events carry a `snap` with the target group, so metrics are unaffected by later renames.

## Acceptance criteria
All met: `board.create` (one tx, defaults exported, `key_taken`, key and timezone validation); update, archive and restore with audit holding ids and counts only; archived board gives `invalid_state`; the column rules, including `moveItemsTo`, the To Do and Done floor and no status-group change on rename; role checks; cross-board ids give `not_found`; every command asserts a bump of exactly 1 and `version_conflict` with `current`; pipeline `scrubError` plus the `test.dbError` test asserting the exact `{code, message}` shape for the unique, FK and check cases.

Other checks: permissions match the 4.3 minRole (all owner, restore Admin-only, none Anson-allowed). Admin acts as Owner. Non-members and inactive users get `not_found`. `board.create` locks users, then inserts the board and calls `lockBoard` before any other write. Reorder computes one rank between the new neighbours among the active columns and changes one row.

## Findings

### LOW-1 `scrubError` is structural only
`src/server/commands/constraints.ts:36-62`. It strips the `constraint` field and a trailing `(snake_name)` (the exact `mapPgError` shape). Probe results:
- `"Referenced record does not exist (items_column_fkey)."` is unchanged (trailing period).
- `"violates unique constraint \"boards_key_unique\""` is unchanged when `constraint` is unset.
- `fields[].message` and `fields[].path` are never scrubbed.

All current paths (`tx.tryQuery` and `mapPgError`) are covered. Fix as defence in depth: also replace any token matching `\b[a-z][a-z0-9]*(?:_[a-z0-9]+)*_(?:key|fkey|pkey|check|unique|idx)\b` in `message` and in `fields[].message`, and add a test for each shape above.

### LOW-2 Offset and lower-case time zones pass validation
`src/shared/commands/boards.ts:13-23` (`isValidTimezone`, P2-02 code reached by `board.create` and `board.update`). On Node 22, `Intl.DateTimeFormat` accepts `"+01:00"`, `"-0530"`, `"europe/berlin"` and `"EST"`. They are stored verbatim. The plan says "IANA via `Intl.DateTimeFormat`", so this is literal compliance. However, PostgreSQL `AT TIME ZONE '+01:00'` inverts the sign (POSIX), and a lower-case name is not canonical. Fix: additionally reject `/^[+-]/` and require `resolvedOptions().timeZone.toLowerCase() === tz.toLowerCase()` or an IANA-shaped name (`/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/`), plus a test.

### LOW-3 Free-form names in event payloads
`board.ts:~118,~190` (`name` in `board.created` and `board.updated`) and `columns.ts:145,172-179` (column names). AGENTS.md says event details hold "only ids and counts, never free-form text". The P2-05 decision lets item and comment events keep text for undo, and design 4.4 gives `before`/`after` values, but nothing records the same exception for board and column names. They are display-only (not undoable). Fix: add one line to decisions.md saying board and column names (not secrets, like item titles) are kept in board and column event payloads so the activity feed can show renames.

### LOW-4 `column.archive` bypasses `applyCommand` and the future `item.move`
`columns.ts:289-351`. The P2-05 decision said `applyCommand` serves `column.archive`. The coder documented why not (`item.move` does not exist yet). When P2-07 or P2-09 adds `item.move`, check that its `item.moved` snap and `done_at` logic stay identical to this bulk UPDATE. Items in an active sprint moved into or out of a Parking Lot column here emit no scope-change signal (only the snap group changes). Add a test or a TODO in the item.move task.

### LOW-5 Small test and robustness gaps
- `column.reorder` and `column.create` call `rankBetween`, which throws (and so returns `internal`) if two active columns tie on rank. The commands cannot produce ties, and there is no unique index on `(board_id, rank)`. No tie test exists. A cheap guard: if `rankBetween` would receive equal neighbours, fall back to `rankAfter` of the left one, or add a test that documents the behaviour.
- Name fields accept whitespace-only strings (`min(1)`, no trim) for board and column names (`src/shared/commands/boards.ts:9-11`).
- There is no test asserting lock order for `board.create`. The pipeline lock-order tests cover the `test.*` commands only.
- `DEFAULT_BOARD_*` must be filled in by the P2-14 `POST /api/boards` route, because the command requires every field.

---

# Re-review (after two fix rounds)

Verdict: approved. 0 high, 0 medium, 4 low (1 carried over, 3 new).

## Verification run
- `npx jest test/integration/board-commands src/shared src/server/commands --detectOpenHandles`: 13 suites, 269 tests pass.
- Full `npx jest`: 71 suites pass, 1629 tests pass, 2 skipped (no regressions).
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- Throwaway probe against the test Postgres (deleted afterwards). No processes left. No source files modified.

## Earlier findings
- L1 (`scrubError`): fixed. With `constraint` set, every field is dropped and the message becomes the generic one for the code. Without it, a constraint name in the marked forms (parentheses, double quotes, after `constraint` or `index`) triggers the same replacement, and so does one in a field path or field message. The trade-off, that a bare unmarked name stays, is recorded and tested. Ordinary `api_key` text is untouched.
- L2 (time zones): fixed. Offsets and wrong case are rejected. I probed all 598 `pg_timezone_names`: 590 are accepted, and the 8 rejected are CET, EET, EST, HST, MET, MST, WET and Factory. The sample checks passed (Asia/Kolkata and Calcutta, Europe/Kyiv and Kiev, US/Eastern, NZ, GB, Etc/GMT+5, EST5EDT, Etc/UTC, UTC and GMT). Every name in `Intl.supportedValuesOf` exists in Postgres.
- L3: AGENTS.md now names board and column payloads. L5: names are trimmed and non-blank, rank ties rebalance, and a partial lock-order test exists. L4 is a future-task note and stays open (see below).

## Delta review
- **Trimming in shared item and sprint schemas:** no P2-02 test broke. `trimmedText` runs `.trim()` before `.min` and `.max`, so the limits apply to the trimmed value. Behaviour changes to note: an item title, criterion or name with an inner tab or newline is now `validation_failed` (edge whitespace is trimmed first, so a pasted trailing newline is fine). Comment bodies stay as written, blank is rejected, and tab, LF and CR are allowed. Descriptions, goals, notes and `blockedReason` still reach Postgres with NUL as `internal`; this is recorded and carried into the P2-08 acceptance in plan.json.
- **Rebalance:** correct. It runs only when two neighbours tie or any active key is over the length limit. All other active columns get even 4-character keys in column order, each with version + 1. The new column or the moved one is then placed with `rankBetween` on the new neighbour keys. `column.reorder` decides its no-op before any rank work, and a reorder excludes the target from the rebalanced set, so the target ends at version + 1 (the tests assert this, with the others at 2). The `board.columnsRebalanced` event has entity `board`, a count only, and is not undoable. Whole-board ranks stay unique, and a normal insert rebalances nothing (tested).
- **Time-zone check placement:** right. `board.create` checks before its first write (the test shows `backend_xid` null while waiting on the users lock). `board.update` checks after the version check, only when the zone changes, and the command rolls back on failure. A probe of the names common to `pg_timezone_names` and `pg_timezone_abbrevs` gave CET, EET, EST, GMT, HST, MET, MST, UCT, UTC and WET.

## New LOW findings
1. `checkTimezoneInDb` and the shared validator disagree on `UCT`. `UCT` is in both pg views, so the database check rejects it, while the shared validator accepts it. The outcome is still a clean `validation_failed`, and `UCT` is a fixed zero offset, so it would be safe. Fix: allow `UCT` in the exception (`timezone in ('UTC','GMT','UCT')`) or add it to `DENIED_TIMEZONES` so the form fails fast.
2. The rebalance bumps N column versions but writes one event with a count only (`columns.ts:142-148`). Clients holding other columns' versions get `version_conflict` and must refetch, and the log does not say which columns changed. Acceptable, since it is rare and the data is in the table. Optionally add `extra.columnIds`, which are ids, so it stays within the payload rule.
3. `pg_timezone_names` is scanned on each `board.create` and zone-changing `board.update` (`board.ts:75-88`) while the user and board locks are held. The view reads the tz database on every call and takes a few ms to tens of ms. This is acceptable for rare commands. Optionally cache positive answers per process.
4. Carried over, unchanged from the first review (LOW-4): `column.archive` uses bulk SQL, not `applyCommand`. `item.move` (P2-07 or P2-09) must keep the same `done_at` rule and `snap` shape.
