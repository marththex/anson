# P3-42 review A (round 1)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 5 LOW.

Runs (model qwen3:14b, ANSON_E2E_REQUIRE_OLLAMA=1, no retries used):
- Whole Ollama project (build included): 5 passed, 40.4 s (autopilot 2.5 s, supervised 2.6 s).
- The two new specs with `--repeat-each=2` (ANSON_E2E_BUILD=0): 4 passed, 23.2 s. Questions=0, replies=0 in all.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean after each run. No processes of mine left.

Acceptance fidelity (all met):
- Scenario 5: API shows Review; the run card shows "Why: ..."; the per-change "Undo: ... (KEY)" button is the right reading of "clicking Undo" (both it and "Undo run" write `undo_of`; the per-change one yields the undo of exactly Anson's move, and the spec asserts `undoOf === move.id`). Item back in To Do (asserted first column).
- Scenario 6: item unchanged, one pending `item.move` proposal, Needs you shows it, Accept moves the item, proposal listed under `status=accepted`, card gone.
- The stored preview IS the proposal's from/to (`fieldDiffs` of columnId and position; position drops out when null/null), so asserting through `GET /proposals` is the stored data; see LOW-2 for tightening.

## LOW

### LOW-1 Fresh item instead of "pick an item in To Do" (autopilot-undo.spec.ts:46, supervised-proposal.spec.ts:42, support.ts:209)
Deviation from the acceptance wording, documented in P3-42-decisions.md and defensible (retries and sibling specs never meet a moved item). Two side effects: the item has no sprint, points or assignee, so the move cannot reach `change_scope_active`, WIP or sprint rules that a seeded active-sprint item could (the model's job is identical because the key is named, so this does not make the model's task easier, only the server path simpler); and every attempt leaves one more task on the shared DEMO board (Review or To Do), which later specs (P4 velocity/report) must not count. Fix (optional): note the deviation in the progress.md line; or create the item in the active sprint if `item.create` takes `sprintId`; or prefer a seeded To Do item and fall back to creating.

### LOW-2 Preview assertion is weak (supervised-proposal.spec.ts:77-82)
`some(l => l.from !== null && l.to !== null)` plus `from/to toBeDefined()` (never false for JSON null) would pass for any pair of columns; only `input.columnId` pins the target. The preview for `item.move` is `[{field:'columnId', from: todo.id, to: review.id}]` (observed `previewLines=1`). Fix: `expect(proposal.preview).toContainEqual({ field: 'columnId', from: todo.id, to: review.id })` and drop the two weaker checks.

### LOW-3 Duplicated helpers in draft-story.spec.ts (draft-story.spec.ts:39,57,77 vs support.ts:243,~290,310)
`FeedEvent`, `latestEventId`, `send` and the new-thread opening now exist twice (the spec's own copies and the shared `FeedEvent`, `latestEventId`, `sendChat`, `openFreshThread`, `requestUntil`). They will drift (FeedEvent already differs by `undoOf`). Fix: switch draft-story.spec.ts to the shared helpers (its loop is `requestUntil` with `done` = created-by-Anson and `unexpected` = pending proposal count).

### LOW-4 Failure messages when the model acts on the wrong thing (autopilot-undo.spec.ts:50-68, 92)
(a) If the model moves a different item or column, `unexpected` stays undefined; the run ends with text, which is counted as a "clarifying question", the spec replies "Yes, move it to Review now" (fine) and ends with "the item did not move after 2 replies" without saying what did happen. (b) `card.getByText(/^Why: \S/)` is a strict-mode locator: a run with two changes that both carry reasons (the move and, say, a comment) fails with a "strict mode violation", not a clear message; the later `moves.length === 1` check only counts moves. Fix: in `unexpected`, list Anson's events since the cursor (`eventsAfter`) and name any event on another item or type; use `.first()` or `toHaveCount` on the Why line.

### LOW-5 Shared-app state and the 240 s poll (support.ts:310, waitForFinishedRun)
Scenario 6 leaves the shared app in Supervised with `move_item=ask`; today only test-connection runs after it (alphabetical) and the other specs call `resetAnsonState`, so it is safe, but P3-43+ specs must keep resetting. A run that stores no assistant message (provider error) is reported only as a failed `expect.poll` after 240 s ("expected true, received false"), not a hang to 900 s (worst case 3 runs x 240 s = 720 s < 900 s) but not a clear message either (pre-existing helper, not new in this change). Fix (optional): after the poll times out, read the run status and include it.

## Checked and fine
- requestUntil fails fast on a new pending proposal (Autopilot) and on the item leaving To Do (Supervised); a run with no text and no result fails with a clear message; a reply that leads to a different action ends in the exact end-state asserts (count of Anson moves, proposal count, `commandName`, `input.columnId`).
- Snapshots (known messages, event cursor, pending-proposal set) are taken before the send, so retries cannot pass on leftovers. `lastEvent` is taken after `item.create`.
- `boardColumns` sorts by rank (code-unit order equals the "C" collation) and the API excludes archived columns.
- Logging: only item key, counts and an event id; no model text, prompts or secrets.
- progress.md line matches the runs; it says "2 runs", now 4 runs have passed without flakiness.
