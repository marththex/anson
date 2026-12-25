# P3-17 review B (round 1)

Reviewer B, independent. Reviewer A's files were read only after the findings below were made.

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 6 LOW.

Run myself: `npx jest test/integration/undo-run test/integration/undo test/integration/reads test/integration/proposals` (5 suites, 188 tests pass), `npx jest src/server/commands src/server/domain` (961 pass), `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers` (all clean). I wrote a throw-away integration file with probes (two boards per scenario, one undone with `undo.run`, the twin one event by one with `undo.event` newest first; a 300k-event table; concurrent calls). It is deleted and was never inside the repo's tracked files; the working tree has no `zz-probe` file.

## What I probed and found sound

- **Permissions.** Viewer `forbidden` (needs member), system actor `forbidden`, Anson actor `forbidden` (for `undo.run` and `undo.event`), a stranger gets `not_found`, an Admin who is no member acts as Owner (as for every command). The run's events are read with `board_id`, `run_id` and `actor_type = 'anson'`, so a run id of another board, or an event of a person that carries a run id, is never reached; an unknown run and another board's run give the same "nothing to undo" answer, so nothing leaks. Every reversal goes through `applyCommand` for the person, so no step can need less than the original command; a `forbidden` from a step is returned as it is.
- **Composite runs against sequential `undo.event`** (probe, `undo.run` vs newest-first `undo.event` on a twin board): item created, 3 criterion toggles of one criterion, link made by a person then removed by Anson, a comment added then edited twice, an assignment, a sprint created, two items put in it, sprint renamed with a goal, capacity set twice. Same end state in every table (only the random criterion ids differ), 15 events reversed, no conflict.
- **Concurrency.** 8 rounds of `undo.run` x2 (member and owner), `undo.event` on an event of the run, two `item.update` (person and Anson), `item.assign`, and an Anson create, all at once: no `internal`, exactly one `undo.run` wins, the other answers `undo_conflict`, no event ends with two live undos. The board lock serializes them. A failed reversal rolls back to its savepoint; any conflict returns an error `Result`, so the events already inserted by earlier reversals roll back with the transaction (the tests assert the event count is unchanged). `withTx` retry: nothing leaves the transaction, `commandId` is made before the retry loop.
- **`written`.** `assertWritten` runs before the pipeline inserts anything, `inserted` starts from `written`, `run.events` is empty for `undo.run`, so there is no double insert; every event is notified; actor, trigger, `command_id` and `undo_of` match what the pipeline would have written.
- **Activity API.** Auth and membership through `boardFor`; a cursor carries kind, board id and an event id used only as a bound, so a forged one cannot reach anything; `withSnapshot` releases its client in `finally`; `payload` is selected as `NULL`, so no before/after, prompt or model text can reach the response (only Anson's one-line `reason`, as the `/events` feed already does). `anson_runs.task` is 1 to 64 characters. The final `ORDER BY p.first_id` is qualified, so it sorts the bigint, not the text alias.
- **Docs.** `docs/design.md` is still CRLF throughout (0 lone LF lines). The §4.4 and §5.2 text matches the code.

## MEDIUM

### M1. `undo.run` can leave a cascade child archived and resurrect an unrelated item: the shared `command_id` breaks `archivedTogether`

Where: `src/server/commands/undo-run.ts` `splitCovered` / `undoRunEvents` (covered children are never reversed on their own), with `src/server/commands/item-archive.ts:56-65` `archivedTogether` (decides which archived children come back by comparing the `command_id` of each item's latest `item.archived` event with the root's).

Why it matters: all reversals of one `undo.run` are written with the same `command_id` (the call's). After this change the children of a cascade are no longer reversed by their own events (review A round 2, M2), so the run depends on the root's `item.unarchive {archiveChildren:true}` to bring them back, and that step compares command ids. If an earlier (newer) reversal of the same `undo.run` archived the root and another item under it, they share the call's command id and look "archived together".

Probe (member board, autopilot; I ran it):
1. a person creates epic P with child K0;
2. Anson, one run: (e1) `item.archive P` with children (K0 goes with it, `via_parent`), (e2) `item.unarchive P` alone, (e3) `item.create K1` under P.
3. `undo.run` answers `applied`, `undoneEventIds [e3, e2, e1]`, `skippedEvents [K0's event, via_parent]`.
   Result: active items are **P and K1**. K0 is still archived although its event was reported as covered, and K1, whose creation was just undone, is active again (unarchived by the e1 reversal, because its archive and P's archive both carry the undo.run's command id).
   The twin board, undone with `undo.event` newest first, ends with K0 and P active and K1 archived.

So the answer is "applied", the board is wrong in two places, and nothing says so. It is rare (an Anson run that archives with children, unarchives, then creates a child), but it silently breaks the all-or-nothing and equivalence guarantee the task is about, and it was introduced by the via_parent handling.

Fix (any one): (a) after the root's reversal, check that the unarchived item ids equal the set `covers` promised (the children whose events were skipped as `via_parent`) and that nothing else came back; on any difference return `undo_conflict` (the transaction rolls back, so it stays safe); (b) have the reversal pass the exact child ids to restore instead of re-deriving them from `command_id` (for example `archivedTogether` takes the root's original `command_id` from the event being undone); (c) do not skip the covered child unless its restoration is certain, and otherwise reverse its own event as before. Add an integration test with the three-step run above and an assertion on the active set.

## LOW

### L1. Activity page query is O(Anson events of the board) per page
`src/server/domain/activity.ts:97-106`. The CTE groups every Anson event with a run id of the board (`events_board_actor_type_idx` gives the board's Anson rows, no index serves `run_id`), and `HAVING` filters after the aggregate, so a deep page costs as much as the first. Measured with 300,000 Anson events in 30,000 runs: first page 98 ms, second page 59 ms, `Seq Scan` + `HashAggregate` of all 300,000 rows (54 ms in the plan). Fine today, linear later. Fix: migration with `events (board_id, run_id, id) WHERE run_id IS NOT NULL AND actor_type = 'anson'` and a keyset form (`min(id)` per run through the index), or a `first_event_id` on `anson_runs`. Also the response is bounded only by 50 runs x 200 events (about 10,000 event objects, several MB at the maximum); a lower per-run cap for list pages with a "show all" read would keep it small. (Same as A's carried L1.)

### L2. "Undone" is still wrong at undo depth 3
`src/server/domain/undone.ts`. The definition looks two levels deep: an undo `u` counts unless something undoes `u`. Probe: item title A→B by Anson (E); `undo.event` E (title A, E shown undone: correct); undo the undo (title B, E live: correct); undo that again (title A). The feed and activity show E as **not undone** and the run as undoable, but the state is the undone one; `undo.run` then answers `undo_conflict` "Every field of this change was changed again". The truth is recursive: E is undone iff it has an undo that is not itself undone (`undone(u)` by the same rule). A recursive CTE, or limiting to the chain of `undo_of`, fixes the feeds; `hasLiveUndo` shares the helper. It is not a regression (the old `hasLiveUndo` had the same depth) but the task made it "the one definition", and `NET_EFFECT` in `undo-commands.ts` still carries its own copy of the two-level form.

### L3. A run that links and then unlinks the same link cannot be undone as a whole
`undoLinked` (`undo-inverse.ts`) points at the original link row. In one run `item.link` then `item.unlink`: newest first, undoing the unlink makes a **new** link row, then undoing the first link finds its row "removed already", a conflict, so `undo.run` refuses the entire run (the twin with `undo.event` conflicts on the same event, so it is equivalent, not a regression). All or nothing turns one oddity into "Undo run" never working for that run. Fix: when the original link row is removed, undo `item.linked` by removing the active link of the same pair and type if there is one, or treat "already removed with a live re-link" as already undone.

### L4. Weak and string-matching unit test
`src/server/domain/activity.test.ts` asserts that the SQL text contains two fragments. That is the implementation, not behaviour; the integration tests cover the behaviour. Replace with the integration case from L2 (undo depth 1 to 3) once the definition is recursive.

### L5. `mergeRuns` drops `written`
`src/server/commands/apply.ts` `mergeRuns` does not carry `CommandRun.written`. Only `undo.run` returns it, and nothing calls `undo.run` as a child, so it is harmless today; a future composite that applies `undo.run` through `applyCommand` would lose the notifications and the ids silently. `assertWritten` only guards the top-level command. Fix: carry `written` in `mergeRuns`, or throw in `mergeRuns` when a run has it.

### L6. Docs
- `.agents/notes/web-api.md` first mentions `skippedEvents[...reason:'not_undoable'|'already_undone']`; the code also returns `via_parent` (named only later in the same section). One line, same list everywhere.
- A pending proposal of the undone run stays pending; accepting it later applies Anson's change after the person undid the run. Not specified in the requirements; worth one line in `docs/decisions.md` or the UI task ("Undo run" could offer to reject the run's pending proposals).
- `undo.run` is allowed while the run is `running` (decided in the notes and carried to the UI). Anson keeps writing in that run afterwards, and the run flips back to `undoable`. The UI warning is the only guard.

## Tests and docs

Tests are real Postgres, real concurrency, no snapshots, no mocks of the unit under test, and prove the main behaviours (conflict applies nothing, field skipped, undo of undo, approved proposal inside the run, another board, a person's event with a run id, digit-boundary ordering, paging while a run grows). What is missing is M1 and L2/L3 above (three-step cascade run, undo depth 3, link then unlink in one run). Everything else asked for in the focus list held up.
