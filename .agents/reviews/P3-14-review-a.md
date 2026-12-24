# P3-14 review A (round 1)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 7 LOW.

## What I ran
- `npx jest test/integration/anson-pipeline src/server/commands test/integration/pipeline`: 13 suites, 338 tests, all pass.
- `eslint` on `src/server/commands`, the new and changed tests and `test/support`: clean. `npm run typecheck`: clean. `prettier --check` on the changed folders and `docs/design.md`: clean. `npm run check:test-leftovers`: "No test leftovers."
- 16 mutations on a copy of the repo outside the repo folder (node_modules junctioned). 14 are killed. 2 survive (L3, L4 below). The copy is deleted. Only an empty folder is left under the session scratchpad, because Windows holds a lock on it.

| Mutation | Result |
| --- | --- |
| run limit `>=` to `>` | killed (5 tests) |
| window boundary `>` to `>=` | killed (2) |
| `retryAfterMs` off by one | killed (4) |
| hour scope reported as minute | killed (1) |
| charge after validation (not before) | killed (6) |
| run budget `>=` to `>` | killed (1) |
| run budget check removed | killed (1) |
| a proposal outcome applies the change | killed (5) |
| gate skipped (always apply) | killed (8) |
| resolver does not fail closed on an empty type list | killed (1) |
| registry no longer demands `actionTypes` | killed (1) |
| limiter charges the approved path | killed (1) |
| `isDirectAnson` ignores `onBehalfOf` (approved path still runs the resolver) | killed (2) |
| `proposalId === null` guard on `markAnsonEvents` removed | **survives** (L4) |
| pause no longer skipped on the approved path | **survives** (L3) |
| reason `min(1)` to `min(0)` | the pattern did not apply, not run; the `reason` tests (missing, blank, 201 chars) cover it |

## 1. Pipeline order and correctness for Anson (OK)
- For a direct Anson call the order in `transaction()` is `checkAccess` (role, `ansonAllowed`, pause), then `beforeLoad` (autonomy state and per-run budget), `loadChecked` (load and version check), `gateAnson` (resolver), `runLoaded`. Every Anson path through the pipeline goes through `gateAnson`, except the approved path (see 2).
- The only callers of `runLoaded` are `applyParsed` and that branch. `applyParsed` is called by the pipeline's else-branch (users, system, and Anson with `onBehalfOf`) and by `applyCommand`.
- `applyCommand` is used in production only by undo (`undo-commands.ts`, `undo.ts`). Those commands are not in the registry and have `ansonAllowed:false`, so Anson cannot start them.
- Scheduled and rule runs are the same `type:'anson'` actor, so they reach the resolver.
- Order versus design 4.2: the autonomy decision now sits after `load` and the version check. That is needed because `actionTypes(input, state)` depends on the loaded rows. Design 4.2 gets the matching sentence. `load` is read-only for every `ansonAllowed` command, so a `block` or `propose` leaves no side effect (a `propose` commits).
- Locks: `loadAutonomyState` and the budget query are plain reads under the board lock. They take no new locks, so the AGENTS.md lock order is intact.
- A paused board returns `paused` from `checkAccess`, before the budget, load and resolver. The resolver's own `paused` branch is a second line of defence.
- The `proposed` outcome returns `{status:'proposed', proposalId}` and the HTTP route already maps it to 202. The pipeline inserts the events with the Anson actor fields, reason, trigger and run id, and it does not mark `last_anson_event_id`.

## 2. Approved path `onBehalfOf` (matches design 4.2 and REQ-AUTO-07.4, with a caveat)
- It skips the limiter, the run budget, the resolver and the pause. The approver is loaded, must be an active human and a board member, and is checked against the command's `minRole` and `requiresAdmin`. The version check stays.
- `respondToCommand` (the only HTTP caller) builds `{actor: user, boardKey, ...}` field by field and never spreads the body, so the route cannot set `onBehalfOf`. A user actor that carries `onBehalfOf` is refused with `forbidden`.
- The demo seed also builds a user actor with no `onBehalfOf`. Nothing in `src` sets `onBehalfOf` yet. P3-16 will be the only producer.
- Caveat (L2): the pipeline does not check that `proposalId` names a real, pending proposal. Any in-process code with a `CommandContext` can bypass the resolver. The same is true of `ctx.anson.approvedTypes`, `ctx.anson.proposals` and `ctx.anson.writeLimiter`. This is acceptable now (no producer exists). P3-16 and P3-20 must be the only code that fills these fields.

## 3. Write limits (OK, one deviation to record)
- Charging happens in `executeCommand` before `validate`, so validation failures, `forbidden`, paused, `version_conflict`, `not_found` and applied calls all count. This is tested, including that a mismatch fails the tight limiter.
- Windows: `dropOlderThan` uses `<= now - window` and `waitFor` uses `t > now - window`, so the boundary is consistent (an attempt exactly one minute old is out). The boundary tests are killed by mutations. `retryAfterMs` is exact.
- Memory is bounded: at most `hour` timestamps per board, because refused attempts are not stored. Stale entries are dropped on every call, a sweep runs once a minute, and both maps are capped at 10,000 entries with least-recently-used eviction. Tested.
- The singleton is safe across boards: windows are keyed by board key and runs by run id. Jest gives each test file its own module instance, and tests inject their own `WriteLimiter`. If a test used the shared limiter with a fake clock that goes backwards, entries from a later fake time could stay in the window. This is not a production issue.
- L1: refused attempts (`rate_limited`) are not recorded in the board windows, or against the run. The acceptance line and design 7.6 and 4.2 say "every attempt of any outcome" and "whatever the outcome". The coder recorded the reason (the wait stays truthful, and a hammering model cannot extend its own lockout). It is a reasonable reading, because the parenthesis names rejected and validation-failed calls. It is still a departure from the literal text. Fix: add one sentence to design 7.6 and 4.2 saying a refused attempt is not recorded. The loop's "3 rate_limited errors stop the run" rule (P3-20) bounds the cost.

## 4. Reason, trigger and run id (OK)
- Step 1 validates `runId` (uuid), the trigger (`request`, `schedule` or `event`, ref 1 to 200 chars) and `reason` (trimmed, 1 to 200 chars). A failure is `validation_failed` with `fields[].path = 'reason'` or `actor.*`, with no echo of the value. Tested for missing, blank and 201 characters, and nothing is written.
- Trigger type, ref, `run_id` and the trimmed reason are stored on every event of a command (tested for the three trigger types on a multi-event command).
- The reason is only in `events.reason`, as the design allows. Audit `details` are built by the commands from ids and counts, and the pipeline never puts the reason there. Error bodies, `logError` and the notification payload carry no reason.

## 5. Hard limits (acceptable)
- Members, roles, own autonomy and budget: the test tries nine commands in both modes with every row set to `auto`. Each returns `forbidden`, the registry says `ansonAllowed:false`, and the matrix, budget and members are unchanged.
- Delete: no registry name suggests deletion, `item.delete` fails, and `anson_app` has no DELETE on eight tables.
- Other board: another board's key gives `not_found` when Anson is not a member, and another board's item ids through this board's key give `not_found`.
- Over budget: the per-run budget is tested (`budget_exceeded`, other runs unaffected, a user or an approved call exempt).
- Send data elsewhere: the check is weak, as the task says. It only scans names and schema field names of the allow-list. For this task that is acceptable because no tool module exists. Carry over to the tool-module task (P3-30) and its outbound allow-list. See L5.
- "Other board": the real guarantee is that the tool context fixes `boardKey`. That belongs to the tool module, so the same carry-over applies.
- The per-day budget stays in the loop (design 7.7 and 8.4 say so). Carry to P3-20.

## 6. Seams (usable by P3-15 and P3-16)
- `ApprovedTypesCheck(call)` returns a set of action types, which matches the P3-15 carry-over ("per type, not a blanket boolean"). It gets `tx`, `ctx` (with `requestMessage`), `def`, `input`, `state` and `actionTypes`.
- `ProposalCreator.create(tx, request)` gets `ctx`, `def`, `input`, `state`, `actionTypes`, `decidingActionType` and `cause`. It returns the id and the events, which the pipeline inserts with the actor fields. It can derive `base_version` from `def.versionOf` and `base_event_id` by a query. `def.preview` (design 8.3) does not exist yet. P3-16 adds it. See L6.
- A propose today throws, so it rolls back and returns `internal`. That is the right fail-safe (never apply, never drop silently) and it is tested, including that nothing is written. It is acceptable until P3-16, because no Anson caller exists in production yet.

## 7. Changed existing suites (OK)
- Five suites gained only an `ansonMayDoAnything` call on their board. No assertion changed. They test command behaviour, and the autonomy matrix is now covered in `anson-pipeline.int.test.ts`. `pipeline.int.test.ts` inserts the preset matrix, gives each test its own limiter, and keeps its assertions.
- `test/support/pipeline-commands.ts` declares `actionTypes: ['pin_chart']`, which is `auto` in both modes.

## 8. Test quality
Good. The mutation results above show behaviour is pinned, including boundaries, order, the exemption of the approved path and fail-closed. The registry test also checks that every real `ansonAllowed` command returns a non-empty list under an all-answering proxy.

## LOW findings
- L1: refused attempts are not recorded, which departs from the literal text (see 3). Add a design sentence.
- L2: nothing verifies `onBehalfOf.proposalId` (see 2). P3-16 should keep construction in one place (a proposals module function), and could verify in the pipeline that the proposal is pending for this board. Add a test in P3-16 that no HTTP route can reach it.
- L3: no test that an approved call applies while the board is paused (REQ-AUTO-07.4 says the pause is skipped). Mutation survives. Add it here or in P3-16.
- L4: the `proposalId === null` guard before `markAnsonEvents` is untested. The fake proposal event has no `itemId`, so `markAnsonEvents` would do nothing either way. If P3-16's `proposal.created` event carries an `itemId`, the guard matters. Add a test with an `itemId` on the proposal event.
- L5: the "send data elsewhere" test is a name and field heuristic. It also does not guard against a future `ansonAllowed` command with an innocuous name. Carry over to P3-30.
- L6: `gateAnson` calls `approvedTypes` for every Anson call, even when all levels are `auto`. The comment says "only worth checking when the resolver could still use it", but it only skips the empty list. The test is named "does not ask the approval seam for a command with nothing to approve" and asserts the opposite (that it is called). Rename the test. P3-15 should skip its DB reads when no type is `ask` (the pipeline could pass the levels, or P3-15 could receive the settings). Also `def.preview` must be added by P3-16.
- L7: decisions are in `.agents/notes/P3-14-decisions.md`, not `docs/decisions.md`. AGENTS.md says to record them in `docs/decisions.md`. Fine if the orchestrator merges them. Also: a composite command that calls `applyCommand` for a child as Anson would skip the resolver for the child's action types. No production command does this today (only undo, which is closed to Anson). Note it for future composite commands.
