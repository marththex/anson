# P2-11 review A: sprint start and complete commands

Reviewer A. Scope: uncommitted changes (sprint-lifecycle.ts, sprint-planning.ts, definitions.ts, rules.ts, rules.test.ts, sprint-lifecycle.int.test.ts, decisions.md).

## Verification run

- `npx jest test/integration/sprint-lifecycle test/integration/sprint-planning test/integration/item-moves src/server/domain src/server/commands --detectOpenHandles`: 13 suites, 277 tests, all pass; no open handles.
- `npm run lint`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- No probes were needed beyond reading the tests: every behavior asked about already has a behavior test (see below). No files created, no processes left.

## Acceptance criteria

1. sprint.start (one active sprint, commitments under new start_no, committed_*, empty = 422 unless allowEmpty, scope changes as events): met. Pre-check under the board lock plus `sprints_one_active_idx` mapped to `invalid_state`; racing starts tested (test "exactly one of two concurrent starts win"). Commitment points keep null for an unestimated item (`points numeric[]` with nulls) while `committed_points` counts it as 0, and archived items are excluded from both; tested.
2. sprint.complete (carry-over variants, Done stays, completed_*, one transaction, shared command_id, frozen sprint): met. Tested for default, named, backlog, mixed, created-next, nothing to carry, archived items, rollback, frozen sprint.
3. Tests for empty start, double start, carry-over variants, shared command id: met.
4. State-machine carry-over (P2-04): met (`sprint state machine` tests plus invariants after each step; restart with start_no+1 proven by SQL revert).
5. P2-10 carry-over: `insertPlannedSprint` is exported and reused by `sprint.complete`; `clampDaysOff` is used in `memberCapacity` and so `teamCapacityTotal`; tests for a shrunk sprint and a changed `working_days`; rule recorded in decisions.md. Met.

Lock order is sprint, other active sprint / planned sprints (id order), then items (id order); all of it runs under the per-board lock, so there is no cycle with other commands. Permissions (`member`, `ansonAllowed`, `commit_sprint` / `complete_sprint`) match design 4.3, and viewer, system and cross-board ids are tested (`forbidden` / `not_found`). The completed sprint is frozen: `validateSprintComplete`/`Start` refuse it, and `sprint.update` and `item.setSprint` guards are tested.

## Judgement of the five coder decisions

1. **Carry-over events `undoable:false`, group undo via `sprint.completed`.** Keep it. Design 4.4 says the `sprint.completed` undo is what restores the carried items ("restoring carried items and `active` state"), and a lone undo of an `item.sprintSet` would have to go through `item.setSprint`, which refuses a completed sprint's items. Marking them undoable would also make `undo.run` (newest first: `sprint.completed`, then the item events) report a conflict on the item events after the group undo already restored them, aborting the whole run. So it is supported by 4.4, not a contradiction that blocks anything. It does differ from the literal "(yes, same rule)" of the 4.3 row: see L1. The per-event `command_id`, `before.sprintId`, `extra.carryOver` and `createdSprintId` in the payload give P2-12 everything it needs.
2. **carryOver entry for an item already in Done is ignored.** Acceptable and tested (item stays, version unchanged). The entry's `to` is still validated, which is consistent.
3. **Auto-created sprint start.** REQ-SPR-03 only says "next sprint (created if none planned)"; the start weekday, max(end+1, today) rule is the coder's choice, documented, cannot overlap (no other open sprint exists at that point), and uses the board's `sprint_start_dow` and timezone. Reasonable, tested including the timezone case. Not a requirement conflict.
4. **No `extra.scopeChange` on carry-over events.** Correct. Design 10.1 explicitly excludes the completion command's events (same `command_id`) when evaluating a completed sprint, and the target sprint is planned (not active), so there is no scope change to count; the `snap` still puts the item into the next sprint's timeline at completion time.
5. **daysOff clamping in the calculation, stored rows unchanged.** Matches the carry-over wording ("capacity and commitment maths clamp stored daysOff"); `setCapacity` still validates new input. Fine.

## Findings

No HIGH and no MEDIUM findings.

### LOW

- **L1 (docs): the deviation from the design 4.3 row is not called out.** `docs/decisions.md:288` records `undoable:false` for the item events but does not say that design 4.3 reads "(yes, same rule)" for them. Fix: add a sentence saying this is a deliberate reading of 4.4 (group undo through `sprint.completed`, the `sprint.created` of the auto sprint is archived by that undo), so P2-12 does not "fix" it.
- **L2: `sprint.completed` `before` lacks `completedAt: null`.** `src/server/commands/sprint-lifecycle.ts:360` has `before: { state, completedPoints, completedItemCount }` while `sprint.started` `before` carries `startedAt: null`. decisions.md:289 says undo sets `completed_at` back to null. Fix: add `completedAt: null` to `before`, so an undo that restores purely from `before` is symmetric (and update the matching assertion in the integration test, which uses `toMatchObject`, so it still passes).
- **L3 (design consistency): Parking Lot items are committed.** `src/server/commands/sprint-lifecycle.ts:117-118` and the commitment insert at :130-144 include every unarchived item of the sprint, also those in a Parking Lot column. Design 3.2/10.1 say parking-lot items count in no scope, and 10.2 says `remaining(d_0)` equals `committed_points`, so a parked item would make committed higher than the burndown scope and lower velocity accuracy. REQ-SPR-02.2 literally says "one row per in-sprint item", so this is defensible; decide and record it in decisions.md. If parked items should not count, filter `items` on `group !== 'parking_lot'` for `committed_*` and the commitment rows only (they are still carried over at completion), with a test.
- **L4 (test gap, minor): no test pins a Parking Lot item through start and complete** (what is committed, that it carries over). Add one after L3 is decided.

---

# Re-review (after fix rounds: L1 to L4, review B M1, Pre-done rule)

## Verification run

- `npx jest test/integration/sprint-lifecycle test/integration/sprint-planning src/server/commands --detectOpenHandles`: 10 suites, 158 tests pass.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.

## Delta checked

- L1 (decisions note and design 4.3 amendment), L2 (`completedAt: null` in `before`, asserted in the test at ~1433), L3/L4 (Parking Lot excluded from `committed_*` and commitment rows, with tests), review B M1 (Done-at-start excluded, empty check on committed items only, items stay in the sprint): all implemented as described and consistent with design 10.1/10.2. The commitments, committed totals and empty check use one filtered list (`sprint-lifecycle.ts:116`).

## Finding

### MEDIUM M1: start and complete use different predicates at the `done_at == started_at` boundary, and the shared fixture hits exactly that edge

- `sprint-lifecycle.ts:116` excludes every item whose column is in the Done group at start, whatever its `done_at`.
- `sprint-lifecycle.ts:297-304` counts a Done item as completed when `done_at >= started_at`.
- An item that was Done at the start with `done_at == started_at` (same clock instant: a fake clock, or a real one within the same millisecond) is therefore NOT committed but IS counted in `completed_points` and `completed_item_count`. That is the case the Pre-done rule forbids ("not counted in `completed`"), and it makes `completed > committed` possible with no scope added.
- The tests rely on the edge. `activeSprint` (`sprint-lifecycle.int.test.ts` ~793-808) creates `done1` (3 pts) and `done2` (2 pts) in the Done column and then starts the sprint with the fake clock unchanged, so their `done_at == started_at`. The first complete test asserts `committed_points '14.0'`, `committed_item_count 3` (Done items excluded) next to `completedPoints 5`, `completedItemCount 2`, `completed_points '5.0'` (lines ~834-846, ~915) and the same fixture feeds the assertions at ~940, ~1143, ~1570 and ~1653. A committed total of 14 with a completed total of 5 from two items that were never committed is exactly the inconsistency. The only test that proves the Pre-done rule (`items already Done at the start`, ~1397) advances the clock by an hour first, so it never touches the tie.
- Changing `>=` to a strict `>` is not enough: an item moved to Done after the start in the same instant (fake clock, or the same millisecond) is a committed item that really finished, and `>` would drop it. The timestamp cannot tell the two apart at a tie; the commitment set can.

**Fix:** one shared predicate, based on what start recorded, not on a timestamp tie. In `sprint.complete`, count a Done item when it is in `sprint_commitments` for the sprint's current `start_no` (it was not Done at start, so it finished after) OR `done_at > started_at` (scope added after start and finished; strict, so a same-instant pre-done item is not counted). Put it in one helper (for example `countsAsCompleted(item, committedIds, startedAt)` in `domain/rules.ts` with a unit test, with `isCommitted(item)` = `group not in (parking_lot, done)` shared by start). Then:

1. Add an integration test: an item moved to Done in the same instant as the start (no clock advance) is neither committed nor completed; a committed item moved to Done at the same instant after the start (no advance) is completed.
2. Fix the `activeSprint` fixture so the Done items finish after the start: create them in To Do, start, `clock.advance(...)`, then `item.move` them to Done (and put them in the commitments), then update the assertions (committed becomes 19/5 items, completed 5/2 stays) in the dependent tests.

Same-instant ties are unlikely in production (one board lock, millisecond clock), which is why this is MEDIUM and not HIGH, but the fixture shows the data is already inconsistent in the test suite and P2-12 (undo of start/complete guards use the same notion of "moved to done after start") should not inherit a predicate that disagrees with itself.

### LOW

- L5: an item already Done when it is added to an active sprint (old `done_at < started_at`) is never counted as completed under `done_at >= started_at`, although design 10.1 says the pre-done rule applies "when its sprint starts" and scope added after start counts. Decide (and record) whether such an item is scope added; with the commitment-based predicate above it would count only if `done_at > started_at`.

## Verdict

Not approved: 1 MEDIUM (M1), 1 LOW (L5, new). Everything else in the delta is correct.

---

# Re-review 2 (fix round 3: shared predicate)

## Verification run

- `npx jest test/integration/sprint-lifecycle src/server/domain src/server/commands --detectOpenHandles`: 11 suites, 186 tests pass.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.

## M1: resolved

- `isCommitted(group)` and `countsAsCompleted({committed, doneAt}, startedAt)` are in `domain/rules.ts` (~273-289). `sprint.start` commits exactly `isCommitted` items (`sprint-lifecycle.ts:118`); `sprint.complete` joins `sprint_commitments` on the sprint's current `start_no` (LEFT JOIN, lines ~305-316) and applies `countsAsCompleted`, so start and complete share one rule and a tie on `done_at == started_at` no longer matters: a committed item that is Done now finished after the start, an uncommitted one needs a strictly later `done_at`.
- Tie test (`sprint-lifecycle.int.test.ts` ~1451) uses no clock advance: the pre-done item is neither committed nor completed, a committed item moved to Done at the same instant is completed (completed 3 / 1). Unit tests (`rules.test.ts` ~422-438) cover both branches and the 1 ms boundary. The `activeSprint` fixture now moves the Done items after the start; the dependent assertions pass with committed 19 / 5.

## L5: resolved

An item already Done when added to the active sprint is not completed (it is uncommitted with an old `done_at`); tested (~1475), the item stays in the sprint, and the design 10.1 Pre-done paragraph and the decisions entry record it.

## Regressions

None found. Reopened-and-finished-again items still count (new `done_at` is strictly after the start); a committed item reopened and left open is carried over and not counted; items moved to Done after start keep working through the commitment set. The only residual ambiguity is an item not committed at start (parked or added later) that reaches Done at exactly `started_at`, which is excluded; that is a clock tie of the same millisecond across commands and is acceptable.

## Verdict

No HIGH, no MEDIUM, no new LOW. Approved.
