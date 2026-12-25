# P3-20 review B (agent loop: runs, steps, guard, budget, tier-up, conversation storage)

Reviewer B, round 1. Verdict: **approved** (0 HIGH, 0 MEDIUM, 11 LOW).

## What I ran

| Run | Result |
| --- | --- |
| `npx jest test/integration/agent-loop`, twice | 81/81 both times, about 15 s each, no flake |
| anson-pipeline, fake-llm, undo-run, migration-0003, migration-0006 | 5 suites, 343 tests, pass |
| `src/server/anson`, `src/server/providers`, `src/server/api/registry` | 27 suites, 1450 tests, pass |
| `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` | clean |

I also ran 30 mutations on a copy outside the repo (node_modules junctioned, removed afterwards). Each mutation ran agent-loop, `src/server/anson` and `src/server/providers`.

- **Killed (28 of 30).**
  - Budget: formula without `maxOutputTokens`, `>=` instead of `>`, day budget without the board time zone, usage of discarded replies dropped.
  - Guard: pause branch removed, the guard's pause input forced to false.
  - Cancel: cancel treated as a provider failure, cancel row written as `error`, calls after a cancel still run.
  - Loop and tiers: transient retry unlimited, no tier-up, `consumed` step dropped, writes not counted, truncation not excluded from calibration, silent-truncation overflow ignored, `repairToolPairs` removed, estimated flag off.
  - Request message and tools: the trigger's conversation filter dropped, the request-on-board-channel refusal dropped, the allowed-tools subset dropped, the proto-key filter removed.
  - Run row and storage: the run-status check in `anson-actor.ts` removed, the run/conversation check in `appendMessage` removed, the conversation `FOR UPDATE` removed, the `closeRun` retry removed.
  - Streaming and logs: the done-event early return removed, `bodyPrefix` added to the warn log.
- **Survived (2 of 30).**
  - The `guard` cancel branch removed: only the unit test kills it (see L9).
  - The notice leaking the provider message and `bodyPrefix`: no test catches it (see L4).

I probed three suspicions on the copy (see L1, L2, L3). All three are real.

## Acceptance and carry-overs

I checked every acceptance line and every carry-over myself. All are met.

- **Loop and run states.**
  - The loop follows design 7.3. The step order is: run row, request message, history, tier read, guard inputs, builder, estimate, guard, call, record, store, tools.
  - The run closes as succeeded, failed, cancelled, budget_exceeded or paused.
  - Steps are 10/3/2. The retry happens once on the tier, then the task moves up. A failed planner ends `failed` with `schema_failed` and a notice.
  - `max_steps` is per tier and a tier-up resets it. That is tested.
- **Budget.**
  - The estimate is `calibrated + max_output_tokens`. The check is strict `used + estimate > limit`, run first, then day.
  - The day starts at local midnight of the board time zone, and a test pins the boundary at 22:00Z for Berlin.
  - Tokens are written after every call. `discardedUsage` and the usage on `provider_bad_output` and stream errors are counted.
  - A stop keeps committed writes and posts a notice with counts.
- **Silent truncation, no provider state.** Silent truncation surfaces as `provider_context_overflow`, is excluded from calibration, and is skipped for estimated usage. No provider-side state is used.
- **Cancel.**
  - Cancel is checked via `failureKind` before the code.
  - The `model_calls` row says `cancelled`, the run `errorCode` is null, there is no notice, and the call is never retried.
  - `shutdown` is the error code only when the cancel was not the caller's signal.
- **Logs and notices.** At default level the loop logs only ids, tier, code, status and attempts. The message and `bodyPrefix` go to `debug`. `logError` gets only name, code, run id and tool. Notices are fixed words and counts.
- **Request message.**
  - It comes only from `loadTriggerMessage`: the stored message with id = trigger.ref, in this run's conversation, role `user`.
  - The owner comes from the conversation row.
  - A non-UUID ref, another thread, an assistant row, and schedule and event triggers all give `undefined`.
  - Tool, comment and model text cannot reach it, and a test shows it.
- **Untrusted tool arguments.**
  - `sanitizeArguments` drops own `__proto__`, `constructor` and `prototype` at every depth.
  - The tool must be in the `allowed` set before `registry.get`.
  - Strict Zod objects are enforced at registration.
  - Results over 64k characters are replaced.
- **Run-row check.**
  - `checkRunBudget` fails closed (`invalid_state`) for a missing run, a run of another board and a run that is not `running`.
  - Run ids are random UUIDs (no reuse), and the composite keys stop a cross-board row.
  - The `runs-repo.ts` exemption is pinned to exactly three tables by `registry.test.ts`.
  - Every statement carries `board_id`. The composite foreign keys on `(board_id, run_id)` and `(board_id, conversation_id)` block cross-board writes.
  - A caller of `runs-repo` could still create a run in another user's thread on the same board. Only the loop and the future chat service call it, so this is not exploitable today.
- **Concurrency.**
  - Model calls run outside any transaction. `withTx` callbacks only read and write rows.
  - `appendMessage` takes the conversation row `FOR UPDATE` first, and nothing else locks a board or user row in that transaction. I found no lock inversion: its foreign-key key-share locks on `boards` and `anson_runs` do not conflict with `NO KEY UPDATE`.
  - The wall-clock timer is cleared in `finally`. `AbortSignal.any` is used.
  - The done event returns at once, and the drain finishes in the background.
  - Reasoning items carry provider and model and are dropped on a mismatch. Trimming never orphans a tool output.
  - `closeRun` is guarded by `status = 'running'`, so it cannot close twice or change a closed run. The retry on `error` is safe.
- **Migration 0007.**
  - It is forward-only and the foreign key is validated.
  - Every reader of `events.run_id` (undo-inverse.ts:101 and 126, activity.ts:98, 113 and 128) filters on `board_id`, so `events_board_run_idx` serves them all and dropping `events_run_idx` is safe.
  - The widened status check is consistent with `model_calls_error_code_check`, where `cancelled` has no code.
  - There are no new grants. `FOR UPDATE` on `anson_conversations` works through the column UPDATE grant, and there is still no DELETE. A test confirms it.
  - The upgrade-path test is a carry-over to P3-30.
- **Docs.** `docs/design.md` is still CRLF throughout (1572 CRLF, 1572 LF), and the §3.2 and §7.1/7.3 edits match the code.

## HIGH

None.

## MEDIUM

None.

## LOW

**L1. Provider usage that is not a safe integer fails the run `internal` and loses the paid call.**
`src/server/anson/budget.ts:130` (`chargeUsage`) and `src/server/anson/runs-repo.ts:196` (the `model_calls` insert).
- The provider layer accepts any finite number >= 0 as a token count (`asCount` in `chat-completions.ts:52` and `responses.ts:72`).
- `chargeUsage` passes it through unchanged, and `tokens_in`, `tokens_out` and `tokens_cached` are `int` columns.
- Scenario: a provider (an Admin-configured OpenAI-compatible server) answers with `completion_tokens: 12.5`, or a value above 2^31. The insert fails, `persistRows` throws, and the run closes `failed` / `internal`.
- I probed this with the fake model: the result was `failed`, `internal`, `tokensIn: 0`, with no `model_calls` row for a call that was paid for.
- The budget is then also blind to that call.
- Fix: in `chargeUsage`, use `Math.min(INT_MAX, Math.max(0, Math.round(n)))` for each field, or treat a non-integer as `estimated`. Add a test.

**L2. The default context builder drops `task.input` when the thread already has history.**
`src/server/anson/context-default.ts:19-23`.
- `base` is `history` if it is non-empty, otherwise `[task.input]`.
- Scenario: a scheduled run with `conversationId` = the board channel. This is allowed on purpose, and `agent-loop.int.test.ts:560` covers a run posting there. The channel already holds yesterday's standup.
- The probe showed the request carries only the assistant message "Yesterday standup" and no instruction. The model never sees `input`, and the prompt starts with an assistant turn.
- The loop is not at fault. This is the placeholder builder until P3-21, but the loop's contract (`TaskSpec.input`) is not honoured for this case.
- Fix: append `{role: 'user', content: input}` after the history whenever `task.input` is set and the trigger is not a `request`, and add a test. P3-21 must keep that rule.

**L3. A throw between `insertRun` and `drive()` leaves a `running` row and rejects `runTask`.**
`src/server/anson/run.ts:170-182` and `run.ts:218-221`.
- The `RunDriver` constructor calls `toStrictSchema`, which throws for a schema it cannot express, such as a non-object root.
- Scenario: a task template with `z.array(...)` as `responseSchema`. The probe showed `runTask` throws and the row stays `running`.
- A run that never ends keeps passing the pipeline's run check until the P4-12 reaper. `runTask` also breaks its "returns a result" shape.
- Fix: build the strict schema before `insertRun` and return `err(commandError('internal', ...))`, or put the construction inside the try of `drive`.

**L4. No test checks that a notice carries no provider text.**
`test/integration/agent-loop.int.test.ts:1313` (`failedCall`) and the logging describe.
- The P3-06 L10 test greps the log output for `BODY-CANARY-9` and `PROMPT-CANARY-7`. It does not read `result.notice` or the stored `notice` row.
- My mutation that appended `error.message` and `bodyPrefix` to the provider notice survived all 1522 tests.
- The notice is stored and shown to the user, and to every member on the board channel.
- Fix: in `failedCall`, assert that `result.notice`, the notice row and `RunEvent.notice` contain neither canary.

**L5. A cancel can be reported as `max_steps` or `tier_unavailable`.**
`src/server/anson/run.ts:278-290`.
- The `max_steps` check and the tier read come before the guard, which is the first place `signal.aborted` is read.
- Scenario: the person cancels while the 10th (last) planner step's tools run. The loop ends `failed` / `max_steps` with its notice, not `cancelled`.
- It is counted as a failure, against the carry-over that a cancel is never counted as one.
- Fix: test `deps.signal?.aborted` first in the loop (or run the guard's cancel check first), and add a test with `maxSteps` reached.

**L6. AGENTS.md lock order does not mention the conversation-row lock.**
`AGENTS.md:82` (the Lock order bullet).
- `appendMessage` takes `anson_conversations ... FOR UPDATE` with no board or user lock. It is safe today because no command touches conversations.
- P3-27 will add commands that write conversations under the board lock. They must not take that row lock before the board lock, and the rule is not written down.
- Fix: add one sentence. The conversation row is locked only by `appendMessage` and by transactions that hold the board lock already. Nothing may take a board or user lock after it.

**L7. Size and dead code: `run.ts` is 874 lines, `NOTICE.provider_bad_output` is unused.**
`src/server/anson/run.ts:117` and the file as a whole.
- The task says "about 300 lines". The parts are split out, but `run.ts` is still about 3 times that, and the design text keeps "~300 lines".
- `NOTICE.provider_bad_output` is never used, because that code goes through `onFormatFailure` and ends as `schema_failed`.
- Fix: remove the constant and update the design sentence to say the loop is split across the `anson/` files (or move `RunDriver`'s recording and ending methods out).

**L8. A throw in `log.info` after the run is closed mislabels the result.**
`src/server/anson/run.ts:716-725` and the catch in `drive` at 229-239.
- `end()` calls `this.log.info` unprotected, after `close`. A throwing logger leaves `this.finished` unset, so `drive` calls `end('failed', 'internal')`.
- `closeRun` then returns `not_running`. The caller gets `failed` / `internal` while the row says `succeeded`, and a second notice is posted.
- Fix: wrap the logger calls like `emit`, or set `this.finished` before `log.info`.

**L9. The guard's cancel branch is tested only in unit tests.**
`src/server/anson/guard.ts:21`.
- Removing it left the "cancels between steps" integration test green. The next model call sees the aborted signal and ends `cancelled` through the call path, with an extra `cancelled` `model_calls` row.
- The branch's own effect (no call is started, no row is written) is not asserted at the loop level.
- Fix: in `agent-loop.int.test.ts:1057`, also assert `callRows` has exactly one row, or that `w.server.requests` is 1 and no `cancelled` row exists.

**L10. Design §7.1 lists `budget.ts` twice and names a `context.ts` that does not exist.**
`docs/design.md:641`. The new list has `budget.ts (estimates and charges)`, but the old tail `rules/*.ts, budget.ts, context.ts` remains. Fix: drop the old `budget.ts`, and name `context-default.ts` for P3-21's `context.ts`. Keep CRLF when editing.

**L11. Calibration is shared per tier for the process, and a remap between runs is not seen.**
`src/server/anson/run.ts:291-297`.
- The loop resets the ratio only when the provider or model changes inside one run. `RunDriver` starts with the tier setup it just read, so a remap between two runs keeps the old model's ratio.
- The ratio is clamped to 0.7–2.0 and relearned at 0.3 per call, so this is bounded.
- Fix: key the shared calibration by `(tier, providerId, model)`, or reset it from the tier PUT handler.

## Seams (P3-21, P3-22, P3-23)

- The `ContextBuilder` seam takes everything P3-21 needs (task, history, transcript, tools, schema). The pool, user and clock come from a closure per run, which `RunDeps.context` allows. P3-21 must follow L2.
- The tool registry plugs in with no loop change.
- Two later needs will touch `run.ts`:
  - The allowed set is fixed per run (`run.ts:273`), which is the known carry-over for request_tools in P3-22.
  - The finish step is hard-coded (`this.end('succeeded', ...)`), so the number check of design 7.3 has no hook yet. This is not in P3-20's acceptance, but later work will need one.
- Other carry-overs, agreed and not findings: the 0007 upgrade-path test (P3-30), the budget overshoot between concurrent runs, and the reaper for crashed `running` rows (P4-12).

## Cleanup

My copy and its node_modules junction are removed. I checked that the repo's `node_modules` is intact. I wrote no probe files in the repo and started no processes that are still running. No Postgres is left.
