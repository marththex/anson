# P3-17 review B, round 2

Verdict: **APPROVED**. 0 HIGH, 0 MEDIUM, 4 LOW (all carried or contrived).

Run myself: `npx jest test/integration/undo-run test/integration/undo test/integration/reads test/integration/proposals` (5 suites, 211 tests), `npx jest src/server/commands src/server/domain` (965), lint, typecheck, `check:test-leftovers`: all clean. `docs/design.md` has 0 lone-LF lines (still CRLF). My probe file was deleted; `git status` shows no `zz` file.

## Round 1 findings, re-checked

- **M1 fixed.** My three-step run (archive P with K0, unarchive P alone, create K1) now ends with K0 and P active and K1 archived, the same as `undo.event` newest first on a twin board (before: K1 active, K0 archived).
- **L2 fixed.** Probe: depth 1 undone, depth 2 live, depth 3 undone again; `undo.run` after depth 3 answers "undone already" (before: a misleading field conflict).
- **L5 fixed** (`mergeRuns` throws on a child with `written`), **L4** (string test removed), **L6** (docs in design 4.4 and web-api.md match the code; `skippedEvents` lists `via_parent`).

## Check 1: is `undo.itemUnarchive` reachable from outside the undo path?

No. It is only in `INTERNAL_UNDO_COMMANDS`, which `undo.ts` looks up in its own table; it is not in `COMMAND_DEFINITIONS`, so the generic command route, Anson tools and proposals cannot name it. `registry.test.ts` asserts, for every internal inverse, that `commandRegistry.get(name)` is undefined, `ansonAllowed` and `proposable` are false and `systemMode` is `never`. Its `childIds` only ever come from `undoArchived`, which builds them from the cascade's own events on the same board (`board_id`, `command_id`, `viaParentId` = root) intersected with the items archived now. Even a bad list is harmless inside the command: `loadFamily` keeps only descendants of the root (loaded with `board_id`), so another board's items or non-children are ignored, and `minRole` is `member` like `item.unarchive`. `restoredExactly` then refuses (`undo_conflict`, all rolled back) if the set restored differs from the plan.

## Check 2: `restoredExactly` and equivalence with `undo.event`

Pure, correct (root excluded, only `item.unarchived` events with an entity id, set equality; unit-tested). I compared `undo.run` with newest-first `undo.event` on twin boards for: a nested cascade (epic, stories, a task), cascade then unarchive-with-children, cascade, restore, cascade again, a person unarchiving one story after the cascade, a person re-archiving a child after restoring it, two cascades in one run with the second root a child of the first. End states are identical in all of them. The one difference is below (L2).

## Check 3: recursive `undoneSql`

Logic checked by reading and by probe: the tree of undos is collected through `events_board_undo_of_idx`, settled from the highest id down (an undo always has a higher id than what it names), undone iff some child is not undone; an empty `live` array and a missing tree give false, no NULL path. Every name is `ud_`-prefixed, so it cannot clash with the aliases `e`, `c` or `u` of the callers (activity, event feed, `readRunEventRefs`, `hasLiveUndo`, both uses inside `NET_EFFECT`); all of those run in the suites. Cost: an event nobody undid costs one index probe. With 100,000 Anson events, half undone and a quarter of those undone again, an activity page of 50 runs took 38 ms, a page of 20 took 22 ms, and `/events?limit=100` 25 ms. The earlier 300k-event run without undos took 98 ms on the first page.

## Check 4: docs

design 4.4 (exact child ids, `undo.itemUnarchive`, safety net, pending proposal, running run), web-api.md and the decisions note match the code. CRLF intact.

## LOW

- **L1 (carried): activity page query is linear in the board's Anson events** (`src/server/domain/activity.ts`, no index on `run_id`). Fine at the measured sizes; the coordinator has carried it.
- **L2: a cascade child that was reparented away and archived again makes `undo.run` refuse the whole run.** Probe: Anson archives E with children S1, S2; a person unarchives S2, moves it under another epic and archives it. `undo.run` answers `undo_conflict` ("The items archived together with this one are not all under it any more", nothing applied); newest-first `undo.event` succeeds because S2's own event is undone on its own. Safe (nothing applied) but stricter than sequential, and the run cannot be undone as a whole. A child that is no longer under the root could be left out of `restores` and reported instead of refusing. Very contrived.
- **L3: behaviour note.** `undo.event` on a cascade root now also brings back a child that a person archived again on its own later (consistent with undoing that child's own event, and with `undo.run`; recorded in the decisions note). It differs from §4.4's "changed again since: skipped" principle; the UI should show what came back.
- **L4 (carried): link then unlink in one run** still cannot be undone as a whole (same as sequential).
