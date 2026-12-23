# P2-12 review B (undo as a new command)

Verdict: not approved. 0 high, 1 medium, 3 low.

## Verification run

- `npx jest test/integration/undo --detectOpenHandles`, twice: 54/54 passed both times (about 12 s), no open handles, no timing sleeps beyond the existing `listen` helper.
- `npm run verify` (exit 0): lint, typecheck, 81 suites / 2026 tests passed (2 skipped, as before), coverage above threshold (`undo.ts` 99%, `undo-inverse.ts` 98.6%, `undo-commands.ts` 98%), build OK.
- `npm run check:test-leftovers`: "No test leftovers." (also after my probes).
- Throwaway probes (`test/integration/zz-probe-b.int.test.ts`, deleted): cross-board and Viewer and missing-event undo, sprint archive/unarchive chains, an Anson run (sprint.create, item.create, assign, setSprint, move, comment.add, setCapacity) undone with `undo.run`, undo of start after undo of completion, completion undo against a user-created sprint. No source file was modified.

## Acceptance criteria

All ten are met in behavior and covered by tests, except for the gap in M1 (a guard that criterion 2's "similar guard" for completion should arguably include). Checked specifically: the trigger is the acting user's `manual` (asserted in tests and seen in the probe's events), `ctx.lockedUserIds` is the set used by `applyParsed` and a child that forgets a user is `internal` (tested), `mergeRuns` and `auditRows` are unit-tested, the rebalance test exists, the archived-end unlink test exists, the capacity test without `daysOff` re-validation exists.

## Security and permissions (4.4)

No finding. A Viewer is `forbidden`, a stranger and another board's event id are `not_found`, Anson and the system are `forbidden`. Every step runs through `applyCommand`, so `checkPermission` applies to each replayed command, and the internal inverses are `minRole: 'member'`. The only undoable event families are item, comment and sprint events (all member-level to make), so no Owner-only change (board, column, member, autonomy) is reachable: those events are `undoable: false` and `planUndo` refuses unknown types. Comment undo is stricter than the direct rule (author, Owner/Admin, or any member for Anson's comments). The internal inverses are not in `COMMAND_DEFINITIONS` (pinned by `registry.test.ts`). `undo.run` reads only `board_id = $1 AND run_id = $2 AND undoable`. `lockUserIdsFrom` runs before the membership check, but it only reads immutable event rows of the board named by the URL and takes share locks on user rows, so nothing leaks.

## Findings

### M1 (MEDIUM) Undo of `sprint.completed` can leave two overlapping non-completed sprints

`src/server/commands/undo-commands.ts:554-698` (`undoCompleteRevert.run`), compare `undoSprintRestore` at line 255 which does check.

`sprint.create` only counts planned and active sprints when it checks for overlap, so after a sprint is completed (often early) a person may create a sprint whose dates overlap the completed one. `undo.completeRevert` flips the completed sprint back to `active` without re-running that check. Probe: sprint 2027-01-04..15 started and completed with carry-over to the backlog; `sprint.create` 2027-01-08..22 succeeded; `undo.event` on the completion succeeded and left `active 01-04..01-15` next to `planned 01-08..01-22`. Design 4.2/3.2 treat "no overlap between non-completed sprints" as a command rule under the board lock, and metrics and the sprint date logic assume it. The task's own text says an undo that replays through a command that now refuses must be an `undo_conflict`; this is the same class (the current rules would refuse the state).

Fix: in `undoCompleteRevert.run`, after the active/newer-sprint checks, call `validateSprintOverlap(await openSprintRanges(tx, ctx.board.id), { startDate: sprint.startDate, endDate: sprint.endDate }, sprint.id)` and return `undoConflict('The sprint dates now overlap another sprint.')` when it fails (same message as `undoSprintRestore`). Add an integration test next to "is refused once a later sprint was started and completed" (complete with `defaultCarryOver: 'backlog'`, create the overlapping sprint, expect `undo_conflict`, sprint still `completed`, no new events).

### L1 (LOW) Undo of `sprint.started` after undo of `sprint.completed` is refused with a misleading reason

`src/server/commands/undo-commands.ts:389-409` (`NET_EFFECT`, `scopeChangedSince`).

Sequence start, complete, undo complete, then undo start answers "Items were added to or removed from the sprint since it started." The carry-over `item.sprintSet` events written by the completion have `id` greater than the start event and `before.sprintId` = the sprint; the completion revert undid them, but its events carry `undo_of` = the completion event, not the carry-over events, so `NET_EFFECT` still counts them. The refusal is safe (a plain `undo_conflict`, probe confirmed) but untrue. Fix: either exclude `item.sprintSet` events with `payload #> '{extra,carryOver}'` whose `command_id` belongs to a completion that has a live undo, or word it generally. Optional.

### L2 (LOW) `undo.startRevert` and `undo.completeRevert` events are not undoable

`undo-commands.ts:509-510, 678-679`. This is documented in decisions.md ("start again instead") and sensible, but criterion 1 says "undo of an undo restores the first change". It holds for every field, item, comment, link and capacity family; for start/complete the user is told to start or complete again. Acceptable; noted so P2-14 does not offer an "undo the undo" button for these two (the event is flagged `undoable: false`, so a UI that reads the flag does the right thing).

### L3 (LOW) Partly undone multi-event commands read as fully undone

Already recorded by review A (decisions.md, fix round L6), restated for P2-14: after undoing only one event of an archive-with-children or `sprint.created` undo, `hasLiveUndo` on the original reports "undone already". Safe refusal; the P2-14 UI should undo whole commands (the original event), not the individual undo events.

## Data integrity, `undo.run`, error mapping (checked, no finding)

- Inverses: versions are bumped by the replayed commands (probe: an item went from v1 to v8 across seven undone events) and every written event has `undo_of` set (probe listing). Field skips list `skippedFields`; a move restores the column and the place independently by neighbour (rebalance test passes); undo of an undo restores and re-enables the original; double undo is refused.
- Sprint created then undone clears items then archives (probe with an item inside the sprint worked); capacity restores `before` without re-validation; comment inverses are internal and author/owner-gated; archive-with-children uses `command_id`.
- Sprint chains: `sprint.created` undo, undo of that, undo of the original again, then undo of the first undo answers `undo_conflict` "The sprint was removed already." (no `internal`). The newer-sprint guard on completion works (later started, later completed, started-then-reverted successors tested).
- `undo.run`: savepoint per event, all conflicts listed as `events.<id>`, whole transaction rolled back on any conflict, nothing-to-undo is a conflict, second run is refused. Lock order: `lockUserIdsFrom` feeds the same ascending `lockUsers` call; the `ctx.lockedUserIds` assertion covers each step.
- Error mapping: refusal codes become `undo_conflict` with field messages; `internal`, `forbidden` pass through. Every internal `throw` is for a state the preceding guard rules out (zero-row updates after `loadSprint`/`loadComment` locks).

## Readiness for P2-14 and Phase 3

Inputs `{eventId}` / `{runId}`, values `{eventId, skippedFields}` and `{runId, undoneEventIds, skipped}`, `undo_conflict` maps to 409 with `fields` for run conflicts. `undoRunEvents(tx, ctx, runId)` and `undoStoredEvent` are reusable inside any command transaction, provided the caller's `lockUserIdsFrom`/`lockUserIds` covers `usersOf` of each event (as `undo.run` does) and the actor is a user (the internal steps are not Anson-allowed, so an Anson actor would be `forbidden`: Phase 3 must call it with the approving person as actor, which matches design 4.4). P2-14 must look commands up in the registry and answer `not_found` for the internal `undo.*` names (carried from review A L3).

## Re-review

- **M1 fixed.** `undo.completeRevert` now runs `validateSprintOverlap(openSprintRanges(...))` for the sprint's own dates (excluding itself) after the newer-sprint guard and before any write, and answers `undo_conflict` "The sprint dates now overlap another sprint." A test covers my probe (overlapping sprint created after completion; undo refused; sprint still completed).
- **L1 fixed.** `NET_EFFECT` now also skips carry-over `item.sprintSet` events (`extra.carryOver`) whose same-command `sprint.completed` has a live undo. A re-completion produces new carry-over events under a new completion without a live undo, so they still count; carry-over events of a completion that was not undone still block the start undo. A test checks the reason. Guards for start (active, `start_no`, scope, moved to Done, finished rows) and completion (completed_at match, active sprint, later start/completion, carried items in place) are otherwise unchanged; no regression found.
- Cosmetic: the `NET_EFFECT` comment line (~389) is longer than the neighbouring lines but Prettier/ESLint pass.
- Runs: `npx jest test/integration/undo --detectOpenHandles` 56/56 passed; `npm run lint`, `npm run typecheck` clean; `npm run check:test-leftovers` clean. No probe files remain.
- L2 and L3 are carried to P2-23 by the orchestrator (not blocking).

Verdict: approved. 0 high, 0 medium, 2 low (L2, L3, carried).
