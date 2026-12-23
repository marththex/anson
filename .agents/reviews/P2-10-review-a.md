# P2-10 review A (comment commands and sprint planning commands)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 4.

## Verification run
- `npx jest test/integration/sprint-planning src/server/domain src/server/commands src/shared --detectOpenHandles`: 17 suites, 335 tests, all pass, no open handles.
- `npm run lint`, `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers".
- Throwaway `tsx` probe of `defaultSprintEnd` / `countWorkingDays` (deleted afterwards). No processes left.

## What was checked and found correct
1. Default end (REQ-SPR-01#1). `start + length - 1`, rolled back to the last working day on or before it. The loop cannot return a date before the start (it falls back to the raw end, which is >= start). Probed: Saturday start with 1 day, Saturday-only working week, empty working days: all give an end >= start. No "today" default exists, so the board time zone is irrelevant, and the integration test covers five zones and instants around UTC midnight and DST. A start that is not a working day or not `sprintStartDow` is accepted (documented, not required by the REQ).
2. Overlap. Inclusive at both ends (`a.start <= b.end && b.start <= a.end`), planned and active only (SQL filters `archived_at IS NULL AND state <> 'completed'`). The pipeline takes the board lock before `run`, so the check is serialized; the 3-way parallel create test shows exactly one winner. `sprint.update` re-checks only when a date actually changes, and excludes the sprint itself.
3. `sprint.update`. Version check precedes the state check; a completed sprint accepts only `notes` (decided on requested keys, so even an unchanged `name` is `invalid_state`); no-op = no bump, no event; action type `change_scope_active` only when an active sprint's stored dates actually change; matches design 4.3.
4. `sprint.setCapacity`. Unversioned, consistent with 4.3 (input has no `expectedVersion`; `versionOf: null`). `lockUserIds` returns the user, and eligibility (active human, live owner or member) gives one uniform `validation_failed` on `userId`. `daysOff` is checked against the sprint's working days using the board's current working days (the DB check caps at 31 and sprint length is 7 to 28, so no gap for default-length sprints). Focus factor 0.1 to 1.0 with two decimals is checked in Zod and the DB. Completed sprint gives `invalid_state`; archived or foreign gives `not_found`. Upsert key `(sprint_id, user_id)` matches the PK; the `board_id`/`sprint_id` composite FK ties it to the board.
5. Comments. Author check sits in `load`, before the version check. It reveals nothing beyond what a board member can already read (same-board comments), and cross-board ids are `not_found` (SQL filters on `board_id`). Archive: author or Owner (Admin acts as Owner); `ansonAllowed` is false, as in the 4.3 allow-list. Add to an archived item is `invalid_state`. Body: `nonBlankText(5000)` keeps the text untrimmed and refuses control characters, lone surrogates and blank text. Events `comment.edited` keep `before.body` and `after.body`. Rows are never deleted.
6. `sprintCreateInput.endDate` is now optional. Only `sprint-planning.ts` and the schema test read it; nothing else depends on it. Design 4.3's sketch lists it as required, and the decision is recorded.
7. Permissions, Anson allow-list, action types, version bump of exactly 1 and `version_conflict` with `current` all match 4.3 and are tested (including the registry golden list in `registry.test.ts`).
8. Tests assert behavior against a real Postgres (events, row state, versions, error codes). No mocks of the unit under test.

## Findings

### LOW-1: `addDays` produces a garbage date past 9999-12-31
`src/server/domain/rules.ts:310` (`addDays`), used by `defaultSprintEnd` at about line 328. `DateOnly` accepts years up to 9999. For `startDate: '9999-12-25'` with a 14-day sprint, `toISOString().slice(0, 10)` yields `'+010000-01'`. The probe confirmed it. `validateSprintDates` then compares strings and returns `validation_failed` on `endDate` ("end before start") for a request that had no `endDate`, so there is no crash or data corruption, only a misleading error. Fix: in `sprint.create`, return `validation_failed` on `startDate` if the computed end does not match `/^\d{4}-\d{2}-\d{2}$/` (or if its year is above 9999). Alternatively cap `DateOnly` at 9998.

### LOW-2: Default end is `start + length - 1`, not literally "start + sprint length"
`src/server/domain/rules.ts` (`defaultSprintEnd`) and `docs/decisions.md`. For a Monday start the result is the same under both readings (Friday of the last week). For a mid-week start it differs from a literal reading: Wednesday plus 14 gives Tuesday here, Wednesday under the literal one. The choice is coherent with inclusive overlap and is documented, so this is only a note. If the orchestrator wants the literal reading it is a one-line change plus the test expectations.

### LOW-3: Comment edit and archive on an archived item are allowed, and this is not written down
`src/server/commands/comments.ts:147` and `:214`. `comment.add` refuses an archived item (`invalid_state`) but `comment.edit` and `comment.archive` do not check the parent item. This is harmless (an author fixing their own text, an Owner moderating), but an item-level `invalid_state` rule elsewhere ("like every item command") suggests a reader may expect the opposite. Fix: add a one-line decision in `docs/decisions.md`, or a test that fixes the behavior.

### LOW-4: No upper bound on an explicit sprint's length
`src/shared/commands/sprints.ts` (`sprintCreateInput`) and `rules.ts` `countWorkingDays`. `sprint.create` with `startDate: '0100-01-01'`, `endDate: '9999-12-31'` is accepted. A later `sprint.setCapacity` then loops over about 3.6M days (about 200 ms in the probe, 2.58M working days), and `daysOff` can never be anything but the 31-day cap. Not specified by the REQs and not exploitable for more than a short stall by a Member. A cheap guard would be a maximum span (for example 366 days) as a `validation_failed` on `endDate`; consider it for a later task rather than blocking this one.

## Notes for later tasks (not findings)
- `comment.archived` has no inverse command. The decisions file already flags this for P2-12.
- `actionTypes` for `sprint.update` depends on the loaded state; the autonomy engine in Phase 3 must call it after `load`.
