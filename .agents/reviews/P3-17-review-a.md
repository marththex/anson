# P3-17 review A (round 1)

Scope: undo.run (`src/server/commands/undo-run.ts`), the shared `undone` definition, `/events` semantics, activity API, tests, docs.

Run results: `npx jest test/integration/undo-run` 26/26 pass. Undo, reads and proposals integration suites plus undo, activity and queries unit tests: 171/171 pass. `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers` are clean. docs/design.md is still fully CRLF (1568 of 1568 lines).

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 4 LOW.

## What I probed and found sound
- Permission: Viewer is refused, a stranger gets 404, Anson is refused (`ansonAllowed` false). The reads are board-scoped (`board_id` plus `actor_type='anson'`). A run id from another board and an unknown run id give the same "nothing to undo" `undo_conflict`, so there is no existence leak. Every undoable command and every internal inverse needs only `member`, so undo grants nothing a Member could not do directly, including for proposals approved by an Owner (`approved_by`).
- Concurrency: the board lock is taken before `lockUserIdsFrom`, and both reads happen under it. The test uses real `Promise.all` with three callers and shows exactly one winner. The savepoint and `withTx` retry paths have no side effects outside the transaction.
- Cascade archive by Anson (epic plus 2 children in one run, which I probed): undo.run restores all three. There is no test for this (see L3).
- `undone` semantics change: the old "any undo exists" is replaced by "live undo exists". `History.tsx` already computes the same thing client-side. Nothing in the metrics or jobs code reads `undone`. The SQL is served by `events_board_undo_of_idx (board_id, undo_of)`, with no N+1.
- Activity: auth and membership use `boardFor`. The cursor is scoped by kind and board and has a strict shape. `withSnapshot` always releases the client (a broken client is released with `true`). Events have the `/events` shape and no before or after values. The route is registered READ.
- Events and audit: the inverse events are written by the pipeline in the same transaction, with `undo_of` set per original event and one `command_id`. No new audit text.

## MEDIUM

### M1. `undo.run` refuses runs whose later changes cancel guards of earlier ones, although the same reversals succeed one at a time
`src/server/commands/undo-run.ts:146-152` (loop) with `src/server/commands/undo-commands.ts:390-431` (`NET_EFFECT`, `scopeChangedSince`, `movedToDoneSince`); the claim is in `docs/design.md:513` and the header comment `undo-run.ts:20-30`.

The run judges "later (older) events ... on the state the newer undos would leave". That is true for row state. It is false for every guard that reads the `events` table. The undo events of the run are inserted only after `run()` returns (`pipeline.ts` `insertEvents`), so inside the loop a newer change that was just reversed still counts as live. `undoneSql`, `hasLiveUndo` and `NET_EFFECT` see no undo of it.

Reproduced (probe, deleted). The board is autopilot. A member creates a sprint with item I1 and a loose item I2. In one Anson run: `sprint.start`, then `item.setSprint` of I2 into the active sprint. Then:
- `undo.run {runId}` returns `undo_conflict`: "1 of 2 changes cannot be undone... events.5: Items were added to or removed from the sprint since it started." Nothing is applied.
- `undo.event` on the setSprint, then on the start (the same two reversals, one at a time) both succeed.

The same thing happens when a run starts a sprint and moves an item into Done (`movedToDoneSince`). Start then complete in one run also fails with two conflicts: events.5 (scope) and events.2 (sprint.created, "The sprint was started"). Complete-undo is refused because the start event is not seen as reverted.

Effect: the REQ-CMD-07#3 / REQ-AUTO-05#1 promise ("Undo run") fails with a misleading "cannot be undone" list for a plausible Anson run (start a sprint then adjust its scope). The all-or-nothing rule then leaves the user no run-level way out, and the docs claim the opposite.

Fix: make undo-ness visible inside the transaction. Options:
1. Insert each event's undo rows as the loop goes (inside its savepoint) so `undoneSql` and `NET_EFFECT` see them. This needs a pipeline hook such as an `insertEvents` callback on `RunContext`.
2. Keep a per-transaction set of "undone in this run" event ids (a temp table, or a `$n::bigint[]` parameter), and have `undoneSql`, `hasLiveUndo` and `NET_EFFECT` also treat those ids as undone.

Add an integration test: start plus scope change in one run, and start plus complete in one run, undone via `undo.run` and ending with the sprint planned again. Correct design.md §4.4 if a limit remains.

## LOW

### L1. The activity page query scans every Anson event of the board on every page
`src/server/domain/activity.ts:97` (the `page` CTE: `GROUP BY run_id` ... `HAVING min(id) < $` ... `ORDER BY min(id) DESC LIMIT`). `events_run_idx` is on `(run_id)` only, and there is no `(board_id, run_id)` index, so the planner reads all of the board's Anson events (via `board_id` indexes) and aggregates them, for each page, and again for the always-open right panel when it refreshes. This is acceptable now. It grows linearly with Anson's history.
Fix: add a forward-only migration with `events (board_id, run_id, id) WHERE run_id IS NOT NULL`, or record the first event id on `anson_runs`. Alternatively, note the limit in decisions.md.

### L2. `undo.run` is allowed while the run is `running`
`src/server/commands/undo-run.ts:158-175`. Anson can keep editing the same items after the person undid them, in the same run, and the run reappears as undoable. This is the coder's open question. Recommendation: have the UI offer "Undo run" only when `status !== 'running'` (the feed already carries it), or refuse in the command with a plain message. Either is fine for P3-17, but record the decision, because the doc is silent.

### L3. Missing tests
- Cascade archive, a multi-event command (parent plus children) reversed by `undo.run`. It works today and is the shape most likely to regress.
- The `forbidden` branch of `settleRun` and the loop's `break` (`undo-run.ts:111,155`) is only unit tested. It is effectively unreachable today because every step needs only `member`. It is dead code that is not covered end to end. Say so in the comment, or drop the early `break`.
- No test covers a composite run (see M1).

### L4. `last_anson_event_id` and the Anson marker after undo
Not reset by an undo, so the item's "Changed by Anson" marker (design 12, `items.last_anson_event_id` joined to its event) still points at a reverted change. The event row now has `undone = true`, so the UI can show it, but the doc should say the marker must show the undone state. Please record this in the web-api note. Not a bug in this task.
