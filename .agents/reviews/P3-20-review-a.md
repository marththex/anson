# P3-20 review A (round 1): agent loop, runs, steps, guard, budget, tier-up, conversation storage

Verdict: approved. 0 HIGH, 0 MEDIUM, 14 LOW.

## What I ran
- `npx jest test/integration/agent-loop`: 74 passed.
- `npx jest test/integration/anson-pipeline test/integration/fake-llm test/integration/undo-run`: 3 suites, 184 passed.
- `npx jest src/server/anson src/server/providers src/server/api/registry`: 26 suites, 1446 passed.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- Mutation run on a copy outside the repo (28 mutations tried, 24 applied cleanly and run against `test/integration/agent-loop` plus `src/server/anson`). Killed: budget `>=`, proto keys kept, cancel counted as a provider failure, reasoning kept across providers, UTC day instead of board zone, discarded usage dropped, trigger message from any conversation, trigger role forced to `user`, `bodyPrefix` logged at warn, unlimited transient retry, pause check removed, tier chain broken, planner max steps 11, usage-estimated flag off, wall clock not mapped to `provider_timeout`, done event waits for the iterator, run/conversation check removed from `appendMessage`, day budget off, tokens not added per call, output room omitted from the estimate, invalid tool args not escalated. Survivors are findings L1 to L3. The copy and its `node_modules` junction are deleted; the repo working tree was not touched.

## Spec conformance (design 7.3, 7.7, 7.9, 4.2; acceptance lines)
All acceptance lines are met. Checked in code and by the mutations above:
- Run row written first (`run.ts:155`), tokens added after every call in one transaction with the `model_calls` rows (`runs-repo.ts:recordModelCalls`), discarded usage counted as `error` rows, `usage_estimated` set, `steps` = replies received.
- Step limits 10/3/2 per tier (`tiers.ts`); a tier-up resets the step count of the new tier.
- First unusable reply: sent back, same tier. Second in a row: up one tier. Planner: `failed` / `schema_failed` with a fixed notice and committed commands kept.
- Guard order cancel, pause, budget; strict `used + estimate > limit`; per-run then per-day (board time zone, DST handled by PostgreSQL); `budget_exceeded` posts a counts-only notice and keeps committed writes.
- Cancel is checked before the error code (`failureKind`), never retried, never logged as `model call failed`. A transient 200-reply failure is retried once.
- No provider-side state: every call rebuilds the full context from the stored rows.
- Run close states, notices (thread, else board channel, else result only) and the `done` event all work as documented in design 7.3 "As built". The doc bullet matches the code (checked line by line).
- `invalid_state` instead of `budget_exceeded` for a missing, foreign or non-running run row: acceptable. It is an expected failure, it still fails closed before anything is loaded, and a running run over its budget still gets `budget_exceeded`. The decision is recorded.

## Security and privacy
- Logging: the only `log.*` calls in the new code carry run id, tier, code, status, attempts, step and token counts. `bodyPrefix` and the redacted message are `debug` only. Mutation M12 (bodyPrefix at warn) is caught by the logging test. No prompt, reply or tool text reaches any logger call. `logError` receives raw exceptions (L8).
- `requestMessage`: built only in `run.ts:loadRequestMessage` through `requestMessageFromStoredUserMessage`, from the row whose id is `trigger.ref` in the run's own thread (`loadTriggerMessage` joins board, conversation and message id), role `user` and a non-null thread owner. The history replay turns `notice` rows into nothing and the in-memory feedback message is never stored, so model text, tool output, comments and other threads cannot reach it. Mutations M11 and M23 are caught; the tool-result, comment and model-wrote-earlier tests are real end to end.
- Tool arguments: own `__proto__`, `constructor` and `prototype` keys are dropped at every depth before the Zod check; depth over 64 returns `validation_failed`; the handler only ever sees `parsed.data`. See L14 for strictness.
- Registry exemption: `runs-repo.ts` writes only `anson_runs`, `model_calls` and `anson_messages`, every statement takes `board_id` as a parameter and the composite FKs bind run, conversation and board together (`appendMessage` also checks the run belongs to that conversation). The test pins the file and the exact table list, and fails if the writer starts touching another table. The exemption cannot hide a board-data write.
- Run-row check: a handler cannot change `ctx.runId`; a forged actor with a made-up or another board's run id gets `invalid_state` (tested). Handlers are trusted code and could build their own context, but the pipeline check on the run row still holds.
- Grants: no new grants, no DELETE; the delete test covers all four tables.

## Concurrency and correctness
- Model calls are outside every transaction; every `withTx` callback in `runs-repo.ts` only reads and writes rows (safe to re-run after a deadlock).
- Lock order: `appendMessage` takes the conversation row `FOR UPDATE` and no board lock. A command holds the board lock (`FOR NO KEY UPDATE`) and then may touch the conversation. The message insert only takes KEY SHARE on the board row, which does not conflict with `NO KEY UPDATE`, so there is no cycle. `recordModelCalls` and `addRunWrites` only touch `anson_runs` and insert rows; no cycle with the pipeline (which reads the run row without a lock and takes KEY SHARE through the events FK).
- Timers: the wall-clock timer is cleared in `finally`; the combined abort signal is never left armed after the call; the stream iterator is finished in the background and swallowed on error.
- `done`/`error` events end the step at once (mutation M22 caught, 5 s drain vs 3 s bound).
- Reasoning items carry provider id and model and are dropped for any other target, including a model change inside one provider (tested, M6 caught). History trimming repairs tool pairs and always starts at a user turn.

## Migration 0007
- Forward-only, new file; indexes are right (`events (board_id, run_id, id) where run_id is not null`, `proposals (board_id, created_at)`). MATCH SIMPLE leaves person and system events (null `run_id`) unchecked. The key is validated.
- On any database that has only data this codebase can produce, it applies: before P3-20 only tests stamped Anson run ids, and an accepted proposal's events keep the id of the run that proposed them, which has a row through `proposals_run_fkey`. See L11 for the upgrade failure mode.

## Seams
- Context builder: replaceable through `deps.context`; the loop still applies `forTarget` and `repairToolPairs` after it, so a P3-21 builder cannot send foreign reasoning or orphaned tool results by accident. A builder failure (`Result` error) ends the run with its own words as the notice; a throw ends it `internal`.
- Tool registry: pluggable through `deps.tools`. One gap, see L5.

## Findings

### HIGH
None.

### MEDIUM
None.

### LOW

**L1. Test gap: a tier-up does not have to reset the step count.** `run.ts:486` (`this.stepsOnTier = 0`). Mutation: delete that line. All 154 tests still pass. Scenario: triage uses its 2 steps, moves to writer with 2 of 3 used, so the writer gets one step instead of three. Fix: add a test where the writer (after a triage tier-up) needs 3 calls (for example two tool-argument failures then a good reply on the writer tier is still one tier; better: triage fails twice, then writer replies invalid once and valid on the 3rd call) and assert it succeeds on the writer.

**L2. Test gap: the "assigns seq under the lock" test does not prove the lock.** `test/integration/agent-loop.int.test.ts:1760`. Mutation: drop `FOR UPDATE` from `runs-repo.ts:332`. That test still passes because the `anson_messages` insert takes KEY SHARE on the conversation row (foreign key), which conflicts with the test's `FOR UPDATE` holder. The 12-way concurrency test did fail in 2 of 3 mutated runs and passed in the first full mutation run, so it is probabilistic. Fix: hold the row with `FOR NO KEY UPDATE` in the test (does not conflict with the FK's KEY SHARE, does conflict with `FOR UPDATE`), and keep the 12-way test.

**L3. Test gap: `repairToolPairs` in the loop is unexercised.** `run.ts:294`. Mutation: remove it, all tests pass, because the default builder's `trimToFit` already repairs. Scenario: a P3-21 builder that returns the stored history as it is, after a crash between the assistant row (with tool calls) and its tool rows, sends an orphaned call to the provider. Fix: one integration test with a custom `context` builder that returns `[...history, ...transcript]` over a thread whose last assistant turn has no tool rows, asserting the request has no unanswered call.

**L4. The omitted 1250-token trimming window is a P3-03 rule coincidence, not a loop bug, but it is undocumented in the test.** `test/integration/agent-loop.int.test.ts:1363`. I ran 1250 on a copy: the fake reports 632 input tokens, which is within 8 of `floor(1250 / 2) + 2 = 627`, and the calibrated estimate is more than 5% higher, so the half-window rule fires and the run ends `provider_context_overflow` (the loop is doing what the acceptance line says). A real prompt landing within 8 tokens of half the window has the same fate, so the rule can discard one good reply in a few hundred. Fix: add a comment at the `it.each` saying why 1250 is absent, and (P3-03 follow-up) consider requiring the rule to fire twice before a run fails.

**L5. Tool seam: the allowed set is fixed for the run.** `run.ts:249`, `tool-exec.ts:57`. `execTool` answers `unknown_tool` for any name not in `task.tools`, and `registry.definitions([...allowed])` is the only way a step learns its tools. REQ-TOOL-08 (a) (a call to an ungranted group grants it and runs) and `request_tools` need mid-run growth. P3-22 can still do it without touching the loop by passing a per-run registry with `task.tools` set to every name, a `definitions()` that returns only the granted set and a `get()` that grants on call, but that is a workaround. Fix: let `ToolRegistry` own the allowed check (an optional `isAllowed(name)` or a per-run `granted()`), or give `ToolContext` a `grant(names)` that the loop honours at the next step. Record the chosen route in decisions.

**L6. A request run may be started on the board channel.** `run.ts:145`. `runTask` checks board and archived state but not `conversation.kind`. A `request` run pointed at the `kind='board'` thread would store its tool results and assistant turns (readable by every member) there, and `loadRequestMessage` would return no request message. The chat service (P3-27) decides this today. Fix: refuse `kind === 'board'` for a `request` trigger, and `chat` runs for a thread whose owner is not the run's requester are P3-27's job; one line of defence here is cheap.

**L7. The result of `closeRun` is ignored.** `run.ts:677`, `runs-repo.ts:closeRun`. If the closing transaction fails (database error) the call returns false, the run row stays `running` (so its id keeps passing the pipeline's run check) and the caller still gets a result saying `failed`/`succeeded`. Fix: on `false` when the row is still `running`, log a warning and retry once; at minimum surface it to `logError`.

**L8. `logError` receives raw exceptions.** `tool-exec.ts:95`, `run.ts:218`. A tool handler that throws a `ZodError` or an error built from model text carries that text into whatever the caller's logger does with it at error level (AGENTS.md: no prompts or model responses at default levels). Fix: document in `RunDeps.logError` that it must redact, or pass `{ name, message }` with a bounded, redacted message and the stack, never `cause` or `issues`.

**L9. A cancelled call is recorded as a `model_calls` error row.** `run.ts:499` (`recordFailure` runs before the cancel check), code `cancelled`, status `error`, zero tokens. Nothing reads the status today, but a later error-rate or provider-health view that counts `status='error'` would count a user cancel as a provider failure, which the carry-over forbids. Fix: skip the zero-token row for a cancel (keep rows only when `discardedUsage` is non-empty).

**L10. An `internal` failure posts no notice.** `run.ts:225` (`end('failed','internal')` with no text), `drive()`. REQ-CHAT-07#1 asks for a notice with the cause for failures, so the person sees only `done {status:'failed'}`. The fixed words can be generic: "Anson hit an unexpected error and stopped. Nothing else was changed." Fix: pass that notice; keep the exception out of it.

**L11. Migration 0007 on a database with an unowned event run id fails startup with no remedy.** `migrations/0007_run_writer.sql:30`. Events are append-only (trigger), so a stray `run_id` cannot be cleared, and the validated key aborts the migration. I found no code path that makes such rows outside tests, and Phase 3 has not shipped, so I rate it LOW. Fix: say so in the migration comment (it half does) and add a migration test that applies 0007 on top of data with events that carry a real run id, so the happy upgrade path is pinned. Also, `events_run_idx` is now redundant with `events_board_run_idx` (extra write cost on every Anson event); drop it in a later migration.

**L12. Two behaviours worth a note in decisions, not code.** (a) The budget check is check-then-act: two runs of one board that check at the same moment can both pass the day budget, so the overshoot is bounded by the number of concurrent runs times one call estimate. (b) A process crash leaves the run `running` for ever, and the pipeline keeps accepting that id; nothing reaps it (the jobs task should close `running` runs older than a bound at start-up).

**L13. Docs drift.** `docs/design.md` section 3.2 (`events` and `proposals` rows) does not list the new foreign key and the two indexes of migration 0007, and the 7.1 file list does not mention `tiers.ts`, `guard.ts`, `history.ts`, `model-call.ts`, `tool-exec.ts`, `tool-registry.ts`, `context-default.ts`, `runs-repo.ts`, `run-types.ts`. CRLF is intact (1572 of 1572 lines). The AGENTS.md additions (a testing rule and a database rule, both CRLF like the rest) are accurate and appropriate.

**L14. `createToolRegistry` does not enforce strict object schemas.** `tool-registry.ts:27`. `ToolSpec.schema` is documented as a strict Zod object but a plain `z.object` silently strips unknown keys instead of returning `validation_failed`. No prototype risk (keys are removed first), but the model gets no feedback on a made-up argument. Fix: P3-22's golden test should assert every schema is strict; or have `createToolRegistry` reject a non-strict object schema.

## Notes on flakiness
The 3 s done-event bound (real time about 100 ms), the 400 ms wall clock with a 4 s cap, and the 300 ms lock wait are comfortable. No timing assertion is tight enough to flake on a slow CI machine, and no test mocks an internal function or uses a snapshot.
