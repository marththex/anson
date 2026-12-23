# P2-06 review B (board and column commands)

Verdict: not approved. 0 HIGH, 2 MEDIUM, 5 LOW.

Checks I ran, all green:
- `npx jest test/integration/board-commands test/integration/pipeline src/server/commands src/shared --detectOpenHandles`: 14 suites, 306 tests, no open-handle warning.
- `npm run verify`: exit 0 (71 suites, 1591 passed, 2 skipped; lint, typecheck, coverage and build pass).
- `npm run check:test-leftovers`: "No test leftovers".
- My throwaway probes are deleted. No node or postgres process of mine is left.

Acceptance criteria are met: `board.create` (transaction, board_state, Owner and Anson members, ranks, `key_taken`), update/archive/restore (version, audit with ids only, `invalid_state` on an archived board, restore Admin-only), the four column commands, and both carry-overs (the scrub test and the version-bump and `version_conflict` assertions per command). The two MEDIUM findings concern the time zone fix round, which is not complete.

## MEDIUM

### M1. Accepted zones that PostgreSQL treats differently or rejects (src/shared/commands/boards.ts:29-45)
I ran every name in `pg_timezone_names` plus `Intl.supportedValuesOf('timeZone')` plus about 60 hand-picked names (Node 22.16, ICU 77.1, tzdata 2025b) through `isValidTimezone`. Each accepted name went through `select ts at time zone $1` and through `Intl.DateTimeFormat`.

- **`CET`, `EET`, `MET`, `WET` are accepted and give a different local time in PostgreSQL than in `Intl`.** July 2026 at 12:00Z gives pg `13:00` and Intl `14:00` for CET, and the same one-hour gap for the other three. PostgreSQL's `AT TIME ZONE` resolves an abbreviation (fixed offset, no DST) before a zone name. The validator takes them as all-capital single-segment link names. The boundary of every sprint day, burndown bucket and "today" would be an hour off in summer, and SQL and JS would disagree. `EST`, `MST`, `HST`, `GMT` and `UTC` happen to be fixed in both.
- **`US/Pacific-New` is accepted and PostgreSQL rejects it.** Node 22's ICU still knows it, but tzdata dropped it in 2020. `board.create` succeeds, then the first `AT TIME ZONE` in metrics or jobs throws. Node 24's ICU may know a different set again. The reverse is possible too: a newer ICU zone that the Postgres image's tzdata lacks, such as one added in 2025b.
- The tests only cover names that work (`UTC`, `Europe/London`, `America/New_York`, `Asia/Kolkata`, `US/Eastern`), so none of this is seen.

Fix: make PostgreSQL the final authority. Two lines of defence:
1. In `board.create` and `board.update` (`run`, or `load` for update), run `SELECT 1 FROM pg_timezone_names WHERE name = $1 AND NOT EXISTS (SELECT 1 FROM pg_timezone_abbrevs WHERE abbrev = $1 AND utc_offset IS DISTINCT FROM <the zone's offset>)`. Simpler: require `name IN (SELECT name FROM pg_timezone_names)` and `name NOT IN (SELECT abbrev FROM pg_timezone_abbrevs)`, then accept `UTC` and `GMT` explicitly. Return `validation_failed` with `fields:[{path:'timezone'}]` otherwise.
2. In the shared validator, add a small deny list (`CET`, `EET`, `MET`, `WET`, `US/Pacific-New`) so the web form fails fast.

Add integration tests that assert both are refused and that `now() at time zone` matches `Intl` for every accepted fixture zone, including a DST zone in July.

### M2. `AT TIME ZONE` agreement is only asserted for five zones (test/integration/board-commands.int.test.ts:1754-1759)
The test comment says "with the sign a person expects", but the assertion is only `rows.toHaveLength(1)`, so it would pass for a wrong-offset result. This is how M1 went unnoticed. Compare the PostgreSQL result with `Intl` for a summer and a winter instant, for a table of zones with DST (`Europe/Berlin`, `US/Eastern`, `Australia/Sydney`) and without (`Asia/Kolkata`, `UTC`, `Etc/GMT+5`). Put this in the fix for M1.

## LOW

### L1. A NUL character in a name returns `internal` (src/shared/commands/common.ts:10)
`board.create` with `name: 'a\u0000b'` passes `trimmedText(100)` and fails in PostgreSQL (`22021`, invalid byte sequence), so the pipeline answers `internal`. The same applies to column, sprint and item names and to any other text field. The `internal` answer is not a data problem, but it is a user-triggerable 500. Fix: add `.refine((v) => !v.includes('\u0000'))` to `trimmedText` and `nonBlankText`, and one case in `commands.test.ts`. The same string would be better rejected in the descriptions, goals and notes too, but those are outside this task.

### L2. `Etc/GMT+5` is UTC-5 (src/shared/commands/boards.ts:29)
PostgreSQL and `Intl` agree on the sign (I checked both, no mismatch), so there is no technical hazard. The label is only easy to misread: a user who types `Etc/GMT+5` expects UTC+5. Consider rejecting the `Etc/GMT±N` names or showing the offset in the wizard. The doc comment says offsets are rejected "because the sign is opposite", which `Etc/GMT+N` contradicts.

### L3. `scrubError` can hit false positives (src/server/commands/constraints.ts:39-41)
The token regex matches any snake_case word ending in `_key`, `_check`, `_unique`, `_idx`, and so on. A legitimate message or field path such as `api_key`, `sort_key` or `public_key` would be replaced by the generic message and its field dropped. No current command produces one (input fields are camelCase), so it is only a risk for provider or settings commands later. A note in the decision entry, or tying the pattern to the actual `pg_constraint` names (a test that reads all constraint and index names from the migrated schema and checks each is caught), would make it safe.

### L4. A name made only of zero-width characters is stored (src/shared/commands/common.ts:10)
`'\u200b'` passes `board.create` (I created a board with it). JS `trim()` does not strip U+200B or U+2060. The board name is blank to the eye. Cosmetic. If wanted, refine with `/^[\p{Z}\p{Cf}\s]*$/u` to count as blank.

### L5. Column ranks are never rebalanced, and equal ranks throw (src/server/commands/columns.ts:105)
`rankBetween` throws when the neighbours are equal, so an equal-rank pair (not possible through the commands, since ranks are made strictly between neighbours under the board lock; I forced one with SQL) makes `column.reorder` and `column.create` return `internal` for that board with no way out. Only reachable by manual edits. Repeated move-to-front also grows the key by one character each time (at most 20 columns, no length check in `columns_rank_check`). Cheap hardening: if `needsRebalance` or a tie is found, rewrite all active ranks with `rebalanceKeys(n)` in the same command. Acceptable to leave and log in decisions.md.

## Checked and fine
- **Trim changes:** Zod 4 `z.string().trim().min(1).max(n)` counts code points like `char_length` (60 emoji pass a 60-character column name), so Zod and the DB CHECKs (`boards_name_check` 100, `columns_name_check` 60, `sprints_name_check` 100, `items_title_check` 200) cannot disagree for an input that Zod accepts. Padding is trimmed before the length check, and `commands.test.ts` covers it. Criteria text is JSONB with no DB check. No other caller was found that relied on untrimmed text. Comment bodies are checked non-blank and stored as written, matching `comments_body_check`.
- **Time zone length:** validator `max(64)` equals `boards_timezone_check` 1-64; the longest IANA name is far shorter.
- **`board.create`:** one transaction, board then `lockBoard`, `board_state`, Owner and Anson (Member, `added_by` the creator) memberships, columns with `rankBetweenMany`, event and audit with ids and counts, `key_taken` through `boards_key_unique`, two concurrent creates give one success. The key pattern equals `boards_key_check` and REQ-BRD-01 (2 to 6, letter first). The lock-order test is meaningful (waiter query `FROM users`, `backend_xid` null).
- **`column.reorder`:** a single new rank between the new neighbours, other rows untouched, a no-op for the same place, past-the-end appends, archived columns ignored, `compareRanked` breaks ties on id.
- **`column.archive`:** `validateColumnArchive` keeps one To Do and one Done (even when empty), `moveItemsTo` is required for items (archived ones included), self, an archived column or another board's column are refused, `doneAtChange` applied, one `item.moved` event per item with the 4.4 snapshot, WIP is soft and ignored, `moved` ordered by id.
- **Permissions and versions:** `minRole: 'owner'` for all but create; restore is `requiresAdmin` plus `allowsArchivedBoard`; non-members get `not_found`; member, viewer, Anson and system get `forbidden`; every command asserts a bump of exactly 1 and `version_conflict` with the current values.
- **`scrubError`:** runs on every error Result of the transaction (pipeline.ts:263-267), drops `constraint`, replaces any constraint-derived message with the generic one, and keeps `code`, `current` and `retryAfterMs`. The `test.dbError` test asserts exactly `{code, message}` for unique, FK and check violations.
- **Tests:** no snapshots, no sleeps without a poll, no open handles, no leftovers.

---

# Re-review (after the coder's fix round)

Verdict: approved. 0 HIGH, 0 MEDIUM, 2 LOW (both new, minor).

Run against the current working tree:
- `npx jest test/integration/board-commands src/shared src/server/commands --detectOpenHandles`: 13 suites, 269 tests, passed, no open-handle warning.
- `npm run lint` (eslint and prettier), `npm run typecheck`, `npm run check:test-leftovers`: all clean.
- Source files not modified.

## Findings re-checked

- **M1 (time zones): fixed.** `DENIED_TIMEZONES` (CET, EET, MET, WET, EST, MST, HST, US/Pacific-New) is checked first in `isValidTimezone`. `checkTimezoneInDb` (`src/server/commands/board.ts:75`) reads `pg_timezone_names` and `pg_timezone_abbrevs` and allows only `UTC` and `GMT` where both match.
  - **In `board.create` it runs in `run`:** after the pipeline's users lock, before the first INSERT. It only reads the catalog, so the lock order is unchanged. A refusal rolls back and the board count is unchanged (tested).
  - **In `board.update` it runs in `run`:** after the board lock and the version check. It is skipped unless `input.timezone` differs from the stored zone (`board.ts:199`), so an update of other fields, or a repeat of the same zone, never touches it. A stale version still gives `version_conflict` first.
  - **My earlier all-names probe** found no other mismatch between PostgreSQL and `Intl`, so the deny list plus the catalog check cover the set. PostgreSQL matches abbreviations case-insensitively but the check is case-sensitive; every zone that could differ is either in the deny list or is a fixed zone with identical offsets.
- **M2 (test strength): fixed.** There is an `it.each` for 6 zones comparing PostgreSQL `AT TIME ZONE` with `Intl` at a summer and a winter instant. The refused zones are tested through the schema (`validation_failed` on `timezone`) and again with the schema bypassed (calling `run` directly), and `checkTimezoneInDb` is tested on accepted and refused names.
- **L1 and L4: fixed.** `trimmedText` rejects any `\p{Cc}` and requires a visible character (`[^\p{Z}\p{Cc}\p{Cf}\s]`). I tested the regexes directly:
  - `CONTROL_EXCEPT_WHITESPACE = /(?![\t\n\r])\p{Cc}/u` allows tab, LF and CRLF in comments and rejects NUL, VT and U+0085.
  - U+200B alone is rejected as blank; ZWJ inside text (`a‍b`) and emoji are accepted.
  - Titles now reject tab and newline, which is intended for single-line names. Zod trims before the control check, so a trailing newline is just trimmed.
- **L2: fixed.** The doc comment now says `Etc/GMT+5` is kept because both engines agree on the sign.
- **L3: fixed, with a small trade-off (see L-new-1).** Only marked forms count as constraint names: `(name)`, `"name"`, or `constraint`/`index` followed by the name. A set `constraint` field still removes its name from anywhere in the message. `api_key` and `sort_key` in messages are left alone.
- **L5: fixed.** `place()` rebalances all other active columns with `rebalanceKeys` when the two neighbours tie or any key is over 64 characters.

## Regression questions

- **Version and event rules:** the moved or created column still goes up by exactly 1 (a new column starts at 1). Each renumbered column gets +1 inside the same transaction and under the board lock, with their rows already locked by `loadColumns`. One `board.columnsRebalanced` event (entity `board`, `extra: {count}`, no names, not undoable) is added to the command's own events, so it shares the command id, the notification and the commit. The tests assert versions 2 for all four columns and a count of 3.
- **Starvation and stale versions:** the rebalance runs only on a tie or an over-long key, and afterwards every key is 4 characters, so it does not repeat. A client that holds another column's old version gets one `version_conflict` with the current column in `current`, then succeeds after a refetch. This is not a loop: nothing bumps versions on a normal reorder or create. Commands are serialised by the board lock, so there is no concurrent starvation. Acceptable.
- **No-op reorder:** the "already there" path returns before `place`, so it never rebalances. Fine.
- **Ties not next to the insertion point** are left alone. Harmless: ordering uses the id tie-break.

## New LOW notes (do not block)

- **L-new-1:** `scrubError` no longer catches a bare, unmarked constraint name when `constraint` is not set (for example a field `path` of `boards_name_check`, or "violates boards_key_unique" without a marker word). `mapPgError`, PostgreSQL's own messages and a set `constraint` are all covered, so this only matters for a hand-built error that copies a name. Consider a final test that reads the real constraint and index names from the migrated schema and runs each through both `mapPgError` and `scrubError`.
- **L-new-2:** the over-long key trigger (`needsRebalance`) in `place()` has no test; only the tie path is covered. Add a case that sets a column rank to 65 characters.
