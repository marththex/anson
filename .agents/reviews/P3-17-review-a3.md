# P3-17 review A, round 3

Round 2: M2 (cascade archive) is fixed. L5 (`written`) is fixed. The hardening (`ORDER BY users.id`, `columns.id`) is fine.

Run results:
- `npx jest test/integration/undo-run test/integration/undo.int test/integration/reads.int test/integration/proposals.int src/server/commands`: 19 suites, 1021/1021 pass.
- `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers`: clean.
- `docs/design.md` is still fully CRLF (1569 of 1569 lines).
- My probe test file is deleted.

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW.

## 1. A child's undo event names the child's own original
- **Single-event undo and the P2 tests:** `undo.event` on a cascade root now writes the children's events with `undo_of` = each child's own original (found by `coveredChildren`: same `command_id`, same type, `viaParentId` = root). All P2 undo, reads and proposals tests still pass. A single `undo.event` on the root still restores the whole family in one call.
- **Feeds:** a child's original event now shows `undone` (it has a live undo), where before only the root did. The feed and history agree with the activity counts, and a second `undo.run` finds nothing left. `History.tsx` computes live undos from `undoOf` and never offers Undo on a `viaParentId` event, so the UI is unaffected.
- **Mixed state:** a child's undo event can be undone on its own through the API (`undo.event` on it re-archives the child). That was already possible with the old naming and the UI does not offer it.
- **Root that was itself an undo:** correct. I traced undo of the root's undo event: the new root event (`childCount`) and its children map to the children's own undo events, so redo newest first works. The test "redo newest first through every undo event" covers it, and my round-2 probe path passes.

## 2. `splitCovered`
- The key is `commandId|type|entityId` of a root carrying `childCount`, and a child is skipped only if its `viaParentId` matches a pending root of the same command and type. A child of another root, of another command, or archived by itself is not skipped (test: a child archived separately plus its parent in the same run). A root that is already undone is not in the pending list, and then its children were covered by that earlier undo (they now have a live undo), so none is left behind.
- Not missed: a covered child whose root is pending is always skipped. A root conflict is reported on the root only.

## 3. `assertWritten`
Correct and well placed: it runs before the pipeline's own insert, throws (so the transaction rolls back and the caller gets `internal`) unless the command is on the `WRITES_OWN_EVENTS` list and every event has the command's board id. The unit tests are in `events.test.ts`.

## 4. Docs
§4.1 (line 384) and §4.4 (line 514) describe `written`, `via_parent` and the children naming their own original, and match the code. CRLF intact.

## LOW
- **L7: a covered child that the root's reversal did not restore stays "undoable" forever.** Probe: Anson archives an epic with C1 and C2. A person unarchives C1. `undo.run` succeeds (it restores C2 and reports C1's event as `via_parent`). A second `undo.run` then answers `undo_conflict` on `events.6` ("The item is not archived any more"), and the run stays flagged `undoable` in the activity feed, because no undo event was written for C1's event. Before the cascade fix the first call would have failed instead, so this is not a regression, only a stale button. Fix: for a covered child that is no longer archived, name it in the skipped list with its own reason (for example `already_restored`), or treat it as undone for the run's counts. A test for the case would pin it.
- **L8 (carried over):** the activity page query scans every Anson event of the board per page (`src/server/domain/activity.ts:97`); and the History UI offers Undo on the lowest-id event of a `command_id` only, which for the events of one `undo.run` (one shared `command_id`) belongs to the web task.
