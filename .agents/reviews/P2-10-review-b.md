# P2-10 review B (comment commands and sprint planning commands)

Verdict: approved. High 0, medium 0, low 5.

## Verification run
- `npx jest test/integration/sprint-planning --detectOpenHandles`, twice: 54/54 passed both times (about 13 s), no open handles, no sleeps, no real clock (`fakeClock`), no random data.
- `npm run verify`: lint, typecheck, 78 suites, 1902 passed and 2 skipped, build all pass.
- `npm run check:test-leftovers`: clean, also after my probes.
- Throwaway probe (`test/integration/zz-probe-b.int.test.ts`, deleted):
  - 5 parallel non-overlapping `sprint.create` calls all succeed and get numbers 1 to 5, no gaps.
  - After `setCapacity` with 9 days off on a 10-working-day sprint, `sprint.update` shrinking the sprint to 2 working days succeeds and the row keeps `days_off` 9 (see L1).
  - Setting 9 again is then `validation_failed`.
  - 31.5 days off is `validation_failed`.

## Requirements map
- REQ-ITM-05#1: `comments.ts` `commentAdd` (minRole member). Tests: "lets a member, an owner and an admin comment", "refuses a viewer, a stranger and the system", body validation up to 5000.
- REQ-ITM-05#2: `commentEdit`. Author check in `load`, before the version check. `comment.edited` carries `before.body` and `after.body`. Tests: author-only, an Owner, an Admin and a viewer refused, a stale version gives a conflict with the current comment, same text is a no-op.
- REQ-ITM-05#3: `commentArchive` sets `archived_at` and never deletes. Test "never deletes a comment: the runtime role has no DELETE". The "who and when" comes from the event actor and time.
- REQ-SPR-01#1, #3: `sprintCreate`, `defaultSprintEnd`, `validateSprintOverlap`. Tests: default name, default end in 5 zones and across month and year edges, overlap edges, a parallel-create race, completed and archived sprints ignored.
- REQ-SPR-04: goal up to 300 in the schema (UTF-16 units, stricter than the DB `char_length`), editable until completion via `sprintUpdate`, a completed sprint accepts only notes. Tests cover each.
- REQ-SPR-05#1: `sprintSetCapacity`, `validateDaysOff` (0.5 steps, up to the sprint working days), focus 0.1 to 1.0 with two decimals, default 0.8. Tests: a four-day week, a weekend-only sprint, focus bounds. REQ-SPR-05#2 and #3 are read-side and belong to later tasks. The `availableDays` and `capacityDays` it returns reuse the tested pure functions.
- REQ-CMD-06: events are inserted only through the pipeline. Each command's event shape is asserted in the tests.

## Findings

### LOW

**L1. `daysOff` can end up above the sprint's working days, and this is neither documented nor tested.**
- Where: `src/server/commands/sprint-planning.ts:362-366` (`validateDaysOff` runs only inside `setCapacity`) and `sprintUpdate` (about 267-290).
- What I saw: the probe confirmed it. A date shrink through `sprint.update`, or a later `board.update` of `workingDays`, leaves `sprint_capacity.days_off` larger than the sprint's working days.
- What is safe: `availableDays` clamps at 0, so P2-11 and the metrics compute a correct number.
- What is not: the sprint's working-day count is not stored anywhere. Design 10.8 recomputes it from the board's current `working_days`, so a completed sprint's capacity changes if the board's working days change later. Also, re-saving the same stale value is refused with `validation_failed`.
- Fix:
  - Add a decisions.md line saying "stored `daysOff` is not re-validated; every reader must use `availableDays`' clamp; P2-12's capacity undo must skip `validateDaysOff`".
  - Add one integration test: set 9 days off, shrink the sprint, assert the row is kept and the clamped available days is 0.
  - Optionally snapshot working-day counts at `sprint.start` in P2-11, or accept the design 10.8 behavior.

**L2. P2-11 needs to create a sprint ("next sprint, created if none planned"), but the creation logic is private to the `sprintCreate` handler.**
- Where: `sprint-planning.ts:161-224`. The counter bump, default name, default end, overlap check and insert are all inline in `run`. The decisions entry says helpers are private.
- Risk: P2-11 copies the logic and the number and overlap rules drift.
- Fix: extract and export `insertPlannedSprint(tx, ctx, {name?, goal?, startDate, endDate?})`, returning `Result<{record, event}>`. Use it from `sprintCreate`. Note in decisions.md that `sprint.complete` calls it.

**L3. The numbering "no gaps under concurrency" claim is tested only for rollback and for parallel overlapping creates.**
- Where: `test/integration/sprint-planning.int.test.ts` around lines 760-778 and 964-978.
- Detail: the parallel test asserts one winner and one row, but not that the next create gets number 2.
- Fix: add parallel non-overlapping creates and assert numbers 1..n. My probe shows this already passes, so this only guards against regression.

**L4. Capacity error text and bounds disagree for long sprints.**
- Where: `src/shared/commands/sprints.ts:79-83` (max 31, matching DB check `days_off between 0 and 31`) and `rules.ts` `validateDaysOff`, whose message says "between 0 and N" using the working-day count. A sprint of up to 90 days can have more than 31 working days.
- Detail: for a sprint with more than 31 working days (an explicit 90-day sprint, or a board working all 7 days), the message promises up to N, but the schema or DB limit stops at 31, with a different error.
- Fix: use `min(N, 31)` in the message, or document the 31 cap in decisions.md. It is unreachable with the board lengths 7 to 28.

**L5. No test for working-day changes after capacity is set (REQ-SPR-05 against `board.update`).**
- Where: the `sprint.setCapacity` describe in `test/integration/sprint-planning.int.test.ts` (starts at line 1370).
- Detail: the existing four-day-week test creates the board with those days. Nothing covers `board.update` changing `workingDays` while rows exist.
- Fix: fold this into the L1 test.

## Other focus areas (no findings)
- **Sprint numbering.** `UPDATE board_state ... RETURNING next_sprint_number - 1` runs under the per-board lock, in the command transaction, and the number is given back on rollback. Archived sprints keep their number, and the unique `(board_id, number)` constraint stays satisfied. Probed with 5 parallel creates: 1 to 5 with no gaps.
- **Undo readiness for P2-12.**
  - `sprint.created`: `after` has number, name, goal, state, dates, and the entity is the sprint. Undo archives it and clears `items.sprint_id`.
  - `sprint.updated`: `before` and `after` hold the changed fields and `extra.fields`, so the conflict check "current equals after" is possible.
  - `sprint.capacitySet`: full `before` and `after` (defaults 0 and 0.8 when no row existed, plus `extra.created: true`), and `extra.userId`. Undo must bypass `validateDaysOff` (L1).
  - `comment.added`, `comment.edited`, `comment.archived`: all carry `itemId`, bodies and flags. Unarchive and edit-as-undo are P2-12 internal work, as in its carry-over text.
  - The comments grants allow updating `archived_at`, `body`, `edited_at` and `version`, so the internal inverses need no migration.
- **Bounds consistency.**
  - Board sprint lengths are 7, 14, 21 or 28 (`SPRINT_LENGTHS`), so the default end is at most start + 27 days, within the 90-day cap. Rolling back to a working day only shortens it.
  - A 7-day range always contains every weekday, so the roll-back always finds a working day. A start on a non-working day is fine.
  - The 2000 to 2999 range sits inside the DB date type, so there is no CHECK conflict. The 2999 overflow is handled with a clear error.
  - The web has no sprint date inputs yet, and the seed generator (P2-16) does not exist yet. Its plan uses 14-day sprints, well inside the cap.
- **Security.**
  - Roles match design 4.3: viewer and system are forbidden. Edit is author-only, and an Owner and an Admin are refused.
  - Archive is for the author or an Owner. Anson is allowed only on `comment.add`, `comment.edit` (its own comments), `sprint.create`, `sprint.update` and `sprint.setCapacity`. `comment.archive` is not allowed for Anson.
  - Cross-board comment, item and sprint ids are `not_found`, because every query filters on `board_id`.
  - The capacity person check gives one `validation_failed` for every non-eligible id, so it does not leak which ids are users.
  - Nothing in these commands logs. Comment text appears only in events and conflict `current`, both visible to board members. This matches REQ-ITM-05#2 and history needs.
- **Autonomy.** The `comment` and `plan_sprint` action types are right. `change_scope_active` applies only when an active sprint's dates actually change.
