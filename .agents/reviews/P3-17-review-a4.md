# P3-17 review A, round 4 (delta check)

Scope: the code that changed after round 3 (reviewer B's M1, L2, L5, L4 and L6 fixes).

Run results:
- `npx jest test/integration/undo-run test/integration/undo test/integration/reads test/integration/proposals`: 5 suites, 211/211 pass.
- `npx jest src/server/commands src/server/domain`: 20 suites, 965/965 pass.
- `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers`: clean.
- `docs/design.md` is still fully CRLF (1569 of 1569 lines).
- My probe test file is deleted.

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW.

## Earlier approvals still hold
- **`written`, `assertWritten`:** unchanged and still correct. `mergeRuns` now throws on a child run that has `written`, so a future composite cannot lose them silently. Only `undo.run` uses `written`.
- **`splitCovered`:** unchanged. In `undo-inverse.ts` the cascade facts (`cascadeChildren`) are now read before planning, from the same child events, so the skip list and the restore list come from one source.
- **Cascade undo-of-undo:** I probed a three-level cascade (epic, story, task) archived by Anson in one run, `undo.run`, then `undo.event` on every undo event newest first. All three redo steps apply and the epic, story and task end archived again. My round-2 and round-3 scenarios (two children; a person unarchives one first) behave as before.

## The new code
- **`undo.itemUnarchive`:** it is an internal command (only in `INTERNAL_UNDO_COMMANDS`, looked up in the undo's own table, not in `COMMAND_DEFINITIONS`), `minRole` member, not Anson-allowed. It shares `unarchiveFamily` with `item.unarchive`, so the same transition rule and event shape apply. `undoArchived` passes the children that the cascade's own events list and that are archived now. `restoredExactly` checks the step restored exactly those and nothing else (a mismatch is an `undo_conflict` inside the savepoint, so it rolls back). This removes the shared `command_id` problem reviewer B found for restoring.
- **`undoneSql`:** one recursive CTE. I read the fold: events are settled from the highest id down (an undo always has a higher id than the event it names), a node joins the "not undone" set unless one of its own undos is in that set, and the event is undone when one of its direct undos is in the set. This is the correct recursive definition. An event nobody undid short-circuits through the `(board_id, undo_of)` index before any CTE is built. The tests cover depth 1 to 5, and `NET_EFFECT` now uses the same expression.
- **`undo.event` behaviour from P2:** no regression; the whole undo suite passes, and `undo.event` on a root restores the same family as before. `undo.event` on a re-archived cascade root now brings its children back (the documented change).

## LOW
- **L9: a covered child that the person archived again separately is restored by the root's undo.** Probe: Anson archives an epic with C1 and C2; a person unarchives C1 and archives it again. `undo.run` unarchives all three. The children are chosen from the cascade's own events and "archived now", with no check that the latest archive of the child is still that cascade's. This agrees with single-event semantics (C1's `archived` field is still the value the event set), so it is not a bug, but "changed again since" could be read the other way. One line in design §4.4 would settle it.
- **L10 (carried over):** the activity page query scans all of the board's Anson events per page (`src/server/domain/activity.ts:97`), and a covered child that was restored by the person before the undo leaves a stale `undoable` flag (round 3, L7). Neither blocks.

## Docs
Design §4.4 matches the code: it names `undo.itemUnarchive`, says children are not found by comparing `command_id`s, and says "undone" is evaluated at any depth. Still CRLF.
