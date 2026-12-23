# P2-12 review A (undo as a new command)

Reviewer A, 2026-12-22. Scope: the uncommitted P2-12 changes (undo.ts, undo-inverse.ts, undo-commands.ts, the pipeline, apply, types, define and definitions changes, and the tests).

## Verification run

- `npx jest test/integration/undo src/server/commands --detectOpenHandles`: 10 suites and 132 tests pass, no open handles.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- Throwaway integration probes (deleted afterwards): P1 and P2 below fail the design guard, P3 and P4 pass.

## Findings

### HIGH

**H1. `sprint.completed` undo does not enforce "no newer sprint has started".**
`src/server/commands/undo-commands.ts:587-593` (`undoCompleteRevert.run`).

Design 4.4 says the undo is allowed "only if no newer sprint has started". Criterion 2 asks for "the similar guard". The code only refuses when another sprint is currently `active`. A newer sprint that already completed is not caught.

Probe P1:
1. Start and complete S1 (all items done, carry-over to backlog).
2. Create S2, start it, finish an item and complete it.
3. `undo.event` on S1's `sprint.completed` returns OK, and S1 becomes `active` again after the later S2 has been started and completed.

Probe P2 is worse (data change):
1. Complete S1 with `defaultCarryOver: 'next_sprint'`.
2. Start the auto-created S2, move the carried item to Done, complete S2.
3. Undo S1's completion returns OK. The Done item is pulled out of the completed S2 into S1. S2's `completed_points` and `completed_item_count` and its events no longer match its items, and S1 is active again.

The carried-item check (`item.sprintId === toSprintId`) passes because the item still sits in S2, and `undo.sprintArchive ifEmpty` cannot protect a started sprint.

The P2-11 note equated the two ("no newer sprint has started (no other active sprint)"), which is wrong for completed successors. The test at `test/integration/undo.int.test.ts:1391` covers only the active-successor case.

Fix:
- In `undoCompleteRevert.run`, also return `undoConflict('A later sprint was started. Undo is no longer possible.')` when any other sprint of the board (not archived, or any state) has `started_at >= row.completed_at`. The unstarted sprint the completion created has `started_at` null and stays fine. A started-then-reverted sprint also has `started_at` null.
- Also refuse when any other sprint has `state = 'completed'` with `completed_at > row.completed_at`.
- Add integration tests for P1 and P2, asserting that S1 stays `completed` and S2's items are unchanged.

### MEDIUM

None.

### LOW

**L1. Trigger of the undo events (judgment 1).** Not a defect, but the plan text needs an amendment.
- Criterion 3 says "original trigger type". Design 4.4 says "the same trigger as the user's click".
- `src/server/commands/events.ts:26-29` (P2-04) requires `trigger_type = manual` for a `user` actor, so copying `request`, `schedule` or `event` from an Anson event onto a person's event would break that invariant.
- The coder's reading (undo events are `manual`, `undo_of` carries the link to the original) is the one design and DB invariants support. It is recorded in decisions.md.
- Recommend: amend criterion 3 in `docs/plan.json` and `docs/plan.md` to "events keep the undoing person's trigger (`manual`) and carry `undo_of`". Severity is LOW because the design overrides the criterion.

**L2. The `lockUserIds` assertion uses `ctx.lockedUserIds`, not `ctx.users`.** `src/server/commands/apply.ts:78-86`.
- Criterion 5 says `ctx.users`. The decision (a locked id with no row is absent from `users`) is sound and tested.
- Recommend noting the amendment in the plan text. No code change.

**L3. Unknown command name gives `internal` (judgment 5).**
- `executeCommand` throws `Unknown command` and returns `internal` (pipeline.ts, pre-existing). It is not a P2-12 regression.
- It does matter for P2-14's generic command endpoint. An internal inverse such as `undo.startRevert` is correctly unregistered, but a client posting its name would get a 500 and a logged exception.
- Recommend: the P2-14 route does `commandRegistry.get(name)` first and answers `not_found` (404). Add this to the P2-14 notes in decisions.md. No change needed in P2-12.

**L4. No test that undo events send board notifications.**
- The pipeline path is generic and tested in `pipeline.int.test.ts`. The undo suite never checks that the merged events fire `pg_notify('anson_board', ...)`, one per event.
- Fix: in the "writes the inverse as new events" test, `LISTEN` on a connection and assert one notification per new event id.

**L5. `undo.startRevert` guard is conservative in two cases.**
- It is design-literal, but it blocks undo of the start after a person has already undone the scope change. Example: `undo.run` for a run with `item.sprintSet` after `sprint.started`. The `item.sprintSet` event from the undo itself is a "later event" naming the sprint, so `scopeChangedSince` reports a conflict forever.
- `movedToDoneSince` also flags an item that was already Done at the start and is merely re-ranked within Done, since it reads `snap.group = 'done'` on any later `item.moved`.
- Consider (Phase 3) ignoring events whose `undo_of` points at an event inside the window, and counting only `item.moved` whose `before` column was not Done.

**L6. `hasLiveUndo` edge cases with multi-event undos and links.**
- An undo that writes several events (archive with children, sprint undo) names the original in each. Undoing one of those events leaves the original "already undone" while only part of it was reverted.
- A second undo of the original `item.linked` after undo, undo-of-undo uses the stale `after.linkId` (a new link row now exists), so it answers "link was removed already".
- Both are safe refusals, with a conflict and a plain reason. A note in decisions.md is enough.

## Judgments on the five coder decisions

1. **Trigger:** correct per design 4.4 and `events.ts`; LOW plan amendment (L1).
2. **Comment undo permissions:** consistent with the P2-10 carry-over ("report as `undo_conflict`") and with `comment.archive` / `comment.edit` semantics (author or Owner; Admin acts as Owner). Allowing any member to reverse an Anson-written comment is a reasonable reading of "a person must be able to reverse Anson". `undo_conflict` for a permission refusal is a slight stretch, but accepted. No finding.
3. **`undo.event` and `undo.run` are `ansonAllowed: false`:** correct. Design 4.3 lists `undo.*` as false; the golden list is unchanged and `registry.test.ts` pins it. The internal inverses are unregistered, and a test pins that.
4. **Start-undo guard without a sprint version compare:** matches design 4.4 (still active, no later sprint change of its items, no item moved to Done). Moving to Done and back correctly still blocks. The P2-11 note's version check is not in the design, so dropping it is fine.
5. **Internal inverse by name gives `internal`:** see L3.

## Checked and fine

- **Inverses by family:**
  - Skipped fields are listed in `skippedFields`; nothing restorable is `undo_conflict`.
  - Position-based undo of a move survives a rebalance (tested).
  - Link and unlink inverses; capacity restore without `daysOff` revalidation, created row reset to 0 and 0.8.
  - `sprint.created` clears items and then archives; undo of a completion restores carried items and archives the auto-created sprint when it is empty.
  - Undo of an undo restores the first change; non-undoable events are refused.
- **`undo.run`:** savepoint per event, every conflict listed as `events.<id>`, nothing applied on conflict.
- **Locking:** `lockUserIdsFrom` runs after the board lock and before the single ascending `lockUsers`. The `lockedUserIds` assertion is tested. `mergeRuns` is tested, including audit lists and `mapEvent` immutability.
- **Replay refusals:** become `undo_conflict` (assignee left or deactivated, archived parent, archived link end, completed or archived sprint, archived column); `internal` and `forbidden` pass through.
- **Events:** every merged event carries `undo_of`; payloads hold ids, enums and numbers, and text only in item and comment before/after.
- **Tests:** they check behavior, no snapshots.

## Re-review (after the coder's fixes)

Verification, all in the foreground: `npx jest test/integration/undo src/server/commands --detectOpenHandles` gives 10 suites and 137 tests passing with no open handles. `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers` are clean.

- **H1 fixed.** `undoCompleteRevert` (`undo-commands.ts:601-629`) now refuses when another non-archived sprint is active, has `started_at >= completed_at`, or completed after this completion. A started-then-reverted sprint (null `started_at`) and the auto-created planned sprint do not block. Tests at `undo.int.test.ts:1452`, `:1506` and `:1512` cover both of my probes and the reverted-start successor.
- **L4 fixed.** The undo test now `LISTEN`s on `anson_board` and checks one notification per new event (`:395-414`).
- **L5 fixed.** "Moved to Done" counts only a transition from a non-Done column, and both start guards use `NET_EFFECT`.
- **L6** has a decision entry. **L1 to L3:** the orchestrator amended the plan and carried L3 to P2-14.

**Regression check on `NET_EFFECT`** (ignore events with a live undo, and undo events whose original is after the start). I looked for a still-effective change that gets through, and ran three throwaway probes (deleted):
- Move to Done, undo, then undo the undo: the start undo is refused ("Work was finished…"). The first undo no longer counts as live, so the original counts again. The row-based `finishedSinceStart` is a backstop too.
- `item.sprintSet` out, undo, then undo the undo: refused.
- `item.sprintSet` out, then the item was moved on to another sprint, so the undo of the first event is refused. The start undo stays refused, because that undo never happened and the event has no live undo.

I found no way through. The exclusion applies only when an effective undo exists and the undo events are themselves excluded, so the net change is zero. The unsafe direction needs an undo that does not fully revert its original. Scope events (`sprintSet`, archive, unarchive, created) undo atomically. A partial `item.moved` undo that leaves the item Done is caught by the row check. A multi-event undo (an archived parent with children) leaves the child's own event counted, which blocks safely.

A scope change has no row-based backstop the way Done does. That is acceptable, because its undo is all-or-nothing.

No new findings. High 0, medium 0, low 0 remaining (L1 to L6 closed).

## Re-review 2 (overlap check in the completion undo; carry-over events in the start-undo filter)

Verification: `npx jest test/integration/undo --detectOpenHandles` gives 1 suite and 56 tests passing with no open handles. `npm run check:test-leftovers` is clean, and `npm run typecheck` passes.

- **Overlap check in `undoCompleteRevert`** (`undo-commands.ts:~644`). Correct.
  - `validateSprintOverlap` runs over `openSprintRanges` (planned and active, not archived) with the sprint itself excluded. It returns `undo_conflict` before any write.
  - The sprint the completion auto-created starts at or after `endDate + 1`, so it cannot clash with the reactivated sprint. The ordering relative to the later `undo.sprintArchive` step therefore does not matter.
  - The test at `:1482` asserts the conflict, an unchanged sprint row, and no new events.
- **`NET_EFFECT` now skips carry-over `item.sprintSet` events of a completion with a live undo.** Correct.
  - It matches only `item.sprintSet` with `extra.carryOver`, joined on the same `command_id` to a `sprint.completed` that has an undo nobody has undone in turn.
  - `completeRevert` is atomic and its own events have `undo_of` after the start (excluded by clause 1), so the net scope change is zero.
  - A completion with no live undo keeps its carry-over events counted. A start undo is not reachable anyway then, because the sprint is completed, not active.
  - A completion whose undo cannot itself be undone (`sprint.completionReverted` is not undoable) leaves no way for the exclusion to hide a still-effective change.
- **Regressions:** none found; the earlier probes' outcomes stand.

No new findings. High 0, medium 0, low 0.
