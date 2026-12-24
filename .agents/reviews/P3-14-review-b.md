# P3-14 review B (round 1)

Scope: uncommitted change for P3-14 (pipeline Anson path, `anson-actor.ts`, `write-limits.ts`, registry guard, tests, design 4.2 sentence). I did not read review A.

## Verdict: approved (0 HIGH, 0 MEDIUM, 7 LOW)

## What I ran
- `npx jest test/integration/anson-pipeline src/server/commands test/integration/pipeline`: 13 suites, 338 tests pass. Also the five edited integration suites (api-commands, item-commands, item-moves, sprint-lifecycle, undo): 229 pass.
- `eslint` on `src/server/commands`, `test/integration`, `test/support`: clean. `prettier --check`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Adversarial integration tests and mutations on a copy outside the repo (deleted afterwards; `git status` shows nothing of mine).

## Attacks tried (all held)
- **Resolver bypass.** The direct Anson path is `checkAccess` -> `beforeLoad` (budget) -> `loadChecked` (load + version) -> `gateAnson` -> `runLoaded`. `run` cannot be reached without the gate. The only other callers of `applyCommand` are `undo.*` (not `ansonAllowed`, runs as the acting user). A thrown proposal stub rolls everything back: no event, audit, item or comment rows. `internal` has the request id only.
- **Forged `onBehalfOf`.** It is a context field, not input. No HTTP or `api/` code sets it, and command inputs are strict objects. With it set, a non-member approver, a viewer approver and Anson's own id as approver all return `forbidden`. The approved path is not charged. A person-approved call does apply while paused (design 4.2 table). Note: nothing verifies the `proposalId` exists until P3-16.
- **Write limits.**
  - Charging happens in `executeCommand` before validation and before the membership pre-check, so validation failures, `forbidden`, `not_found`, `version_conflict`, `autonomy_blocked` and `paused` all count (tested).
  - The limiter is synchronous, so there is no race. 40 concurrent calls on one run gave exactly 25 applied and 15 `rate_limited`.
  - A refused call does no DB work.
  - `withTx` deadlock retries do not re-charge.
  - The per-run key is `ctx.actor.runId`, set by the server, not by the model.
  - A new run id per call is still capped by the board windows.
  - Memory is bounded.
- **Pause.** `checkPermission` returns `paused` before `gateAnson`, so no proposal is created while paused. Verified for an ask-first call on a Supervised board: `paused`, and the proposal seam was not called. The resolver also blocks `paused` (defence in depth).
- **Cross-board.** From my board's key, with ids from another board, every call returned `not_found` and wrote nothing on the other board:
  - `item.create` (parentId, sprintId), `item.setSprint`, `item.link`, `item.update` (parentId)
  - `sprint.update`, `sprint.start`, `sprint.complete`, `sprint.setCapacity`
  - `item.assign` with a non-member assignee: `validation_failed`
- **Reason and events.**
  - Reason is trimmed, 1 to 200, and stored in `events.reason` only. It is not in audit details, notifications or the logged stub error. 10k spaces around "ok" are stored as "ok".
  - Trigger type, ref, run id and reason are on every event of a multi-event command, and on the `proposal.created` event.
  - The proposed path skips `last_anson_event_id`.
- **Allow-list.** Golden list matches design 4.3 for every registered command. The registry refuses an `ansonAllowed` command without `actionTypes`. The resolver fails closed on an empty list (tested end to end).

## Mutations (copy, outside the repo)
Killed:
- charge after validation
- remove the `ansonAllowed` check
- remove the budget check
- budget `>=` to `>`
- run limit `>=` to `>`
- charge the approved path

Survived (see L4, L5):
- mark `last_anson_event_id` for a proposal
- hour-cutoff `<=` to `<` (equivalent)
- remove the pause from `checkPermission` (equivalent: the resolver also blocks)
- always call the approval seam (equivalent: the resolver fails closed anyway)

## Findings

### LOW
- **L1. A NUL character in `reason` returns `internal`, not `validation_failed`.** `ansonActorSchema.reason` is `z.string().trim().min(1).max(200)`, so `"bad\u0000reason"` passes step 1 and Postgres rejects it at the event insert. Nothing is written (clean rollback), but the model gets `internal` with no useful guidance. Input text with NUL is already refused with a field error ("must not contain control characters"). Suggest the same refinement for `reason` and `trigger.ref`.
- **L2. The per-run budget check fails open when the run has no `anson_runs` row.** `checkRunBudget` reads 0 for a missing row, and also for a run id that exists only on another board. I confirmed both apply with `budget_run_tokens = 1000`. Acceptable now because P3-20 adds the (board_id, run_id) FK and the loop writes the row first. Record it as a P3-20 carry-over: the loop must create the row before its first tool call and update tokens after every model call, or this backstop is empty. The day budget is not checked in the pipeline (design 4.2 names only per-run; 7.7 puts the day budget in the loop).
- **L3. Limits are per process and in memory.** Several replicas multiply the limits, and a restart resets them, and an idle run (>1 h) restarts at 0. Matches the design ("in-memory sliding window"). Say so in `docs/design.md` 7.6 or `docs/decisions.md` so nobody scales out expecting a shared limit.
- **L4. The test "a proposal is not an edit" is vacuous.** `fakeProposals` returns an event with no `itemId`, so `markAnsonEvents` would do nothing even if the `proposalId === null` guard were removed (mutation survived). Make the fake event carry an `itemId` (the real `proposal.created` may). Also no test for "paused + ask-first returns `paused`, not a proposal" (passes by hand), no test for the `rate_limited` message or the absence of `retryAfterMs` on the run scope, and no concurrent-burst test.
- **L5. The cross-board hard-limit test only covers `comment.add`, `item.update`, `item.archive` and `item.setSprint` with another board's item id.** Sprint ids, parent ids and link targets from another board all returned `not_found` in my check, but nothing in the suite pins that for Anson. Add a table-driven case.
- **L6. A rate-limited attempt is not recorded in the windows** (decision 8). Design 7.6 says "every Anson command attempt of any outcome". The behaviour is reasonable (no self-extending lockout, bounded memory) but it is a deviation. Add one line to design 7.6. Also: a backward clock step leaves the timestamp list unsorted. It only makes the limiter stricter; there is a test that it does not crash. A forward step relaxes it. Anson cannot control the clock.
- **L7. Docs.**
  - Design 4.1 `CommandContext` and the `actionTypes` comment ("default []") are stale: `anson?: AnsonServices` is missing and `actionTypes` is now mandatory for `ansonAllowed`.
  - `applyCommand` children run without their own autonomy check, so a composite parent must declare its children's action types. Only `undo.*` uses it today (not Anson-callable). Add a comment on `applyCommand`.
  - The registry probe test would not catch a state-dependent branch that returns `[]`. The resolver fails closed anyway.

## Acceptance check
- Step 2 resolver for Anson, `forbidden` for non-allowed, golden list, reason, trigger/ref/run id on every event, `applied`/`proposed`/`autonomy_blocked`/`paused`: met.
- Limits 25 / 60 per min / 300 per h, counted for any outcome, `rate_limited` to the model: met (L6).
- Hard limits tested (members, roles, own autonomy and budget, delete, outbound, other board, over budget): met. "Send data elsewhere" is a structural test on names and schemas; acceptable until P3-30.
- Pause test: met. Carry-over L4 (actionTypes declared, fail closed): met.
