# P3-25 review A (round 1): sub-task tools

Verdict: **NOT approved** (1 HIGH, 1 MEDIUM, 6 LOW).

Scope reviewed: `src/shared/anson/schemas.ts`, `src/server/anson/tasks/writer.ts`, `src/server/anson/tools/subtasks.ts` and its unit test, `test/integration/subtask-tools.int.test.ts`, the edits to `tools/index.ts`, `tools/read.ts`, `runs-repo.ts`, `docs/design.md`, `.agents/notes/P3-25-decisions.md`.

Checks run: `npm run verify` passed (exit 0; 183 suites, 6464 tests passed, 2 skipped; lint, typecheck, build clean). `npm run check:test-leftovers`: "No test leftovers." Experiments ran in a copy outside the repo (`.../scratchpad/mut-p325-a-7f3k`, with extra tests appended to a copy of the integration file); the repo was not modified except for this review and the verdict file. No process was left running.

## HIGH

### H1. The per-run token budget can be bypassed through sub-task tools (REQ-AUTO-12, design 7.7)
`src/server/anson/tasks/writer.ts:124-146` (`runSubtask`) and `src/server/anson/run.ts:~408` (child guard reads only the child's own row).

The child run gets its own full per-run budget (`boards.budget_run_tokens`) because its guard reads `runUsed` from the child's own `anson_runs` row (0 at start). The caller's remaining budget is never checked before the child starts. The child's tokens are added to the caller's row only after the child ends (`addRunUsage`). In `run.ts` `onReply`, the tool calls of one reply run one after another (up to 128 per reply, `MAX_TOOL_CALLS_PER_REPLY`) with no budget check between them. The caller's guard runs only at the top of the next step.

Failure scenario, reproduced against the real code with the fake model server: board `budget_run_tokens = 6000`, caller run already at 5,900 used, each sub-task reply reports 5,500 tokens. Three `draft_story_text` calls in the same step all returned `done`, and the caller's row ended at 22,400 tokens on a 6,000 budget (3.7x). One call alone already overshoots by up to a full run budget (a child may make up to 6 calls over three tiers), not "the known small overshoot". With several sub-task calls in a step the overshoot is N x run budget; only the day budget (checked per child call) stops it. After that the caller is stopped at its next guard, and its writes fail with `budget_exceeded` (`checkRunBudget`), but the money is spent.

Fix (any one of these): (a) before starting the child, read the caller's `runUsed` and limit (`loadGuardInputs`) and return `budget_exceeded` if the caller has no room; (b) give the child the caller's remaining budget instead of a fresh one, e.g. a `RunDeps`/`TaskSpec` field `parentRunId` so the child guard uses `callerUsed + childUsed` against the limit, and have `persistRows` add each call's tokens to the caller row immediately (not once at the end), so the next sub-task call in the same step sees them. Add integration tests: caller at the limit gets `budget_exceeded` and no model call; two sequential sub-task calls where the first exhausts the budget make the second refuse; the day budget path.

## MEDIUM

### M1. A failed sub-task posts a "Anson stopped" notice to the shared board channel
`src/server/anson/run.ts:~946` (`postNotice`, `own ?? loadBoardChannelId`) reached through `writer.ts:136` (`runTask` with no `conversationId`).

A child run has no conversation, so every notice its `end()` writes goes to the board channel, which every member reads. Reproduced: a `draft_story_text` that fails on all tiers added a `notice` row to the board channel with "The model kept answering in a format Anson could not use, even on the most capable model, so Anson stopped." although the caller's chat run was still alive and gets the tool error and can recover. The same happens for `budget_exceeded` (text with limit and used counts), `paused`, `tier_unavailable`, `context_too_large` and provider errors. A private chat thus leaks failure noise (and budget numbers) to the whole team, and the notice is wrong (the run did not stop).
Fix: a `TaskSpec`/`RunDeps` flag (for example `silent: true`, or `notices: false`) that makes `end()` skip `postNotice` and `emit` for child runs; add an integration test that a failing sub-task adds no `anson_messages` row (with a board channel present in the fixture; the current fixture has none, which is why the suite does not see this).

## LOW

- **L1. Caller's in-memory usage excludes sub-task tokens.** `RunDriver.counters.usage` (returned as `RunResult.tokensIn/Out`, logged in `run ended`) does not include what `addRunUsage` wrote to the row, so the result and the log disagree with `anson_runs` once a sub-task ran. Fix: have the tool context carry a callback that adds to the driver's counters, or reload the row at `end()`.
- **L2. `context_too_large` does not tier up** (`writer.ts:subtaskContext`). An `extract_tasks` text of 20,000 characters on a small triage window fails with `model_unavailable` ("do not retry") although the writer/planner tier may fit. The decision note records the no-trim choice, but moving up a tier is the loop's rule for unusable input. Consider trying the next tier before failing; at least add a test for the path (none exists).
- **L3. Reader tests missing for the sub-task tools.** Behavior is correct (verified: inactive user gives `forbidden` and no model call, via `reading`), but no test in `subtask-tools.int.test.ts` covers a removed reader, a `request` run with a null reader, or a Viewer. Add them so a later change to `reading` cannot silently open the model tools.
- **L4. Parent lookup is raw SQL in the tool layer** (`subtasks.ts`, `SELECT title, type FROM items WHERE board_id = $1 AND key = $2`) instead of the shared query layer (`findItemId`/`getItemDetail`) that design 7.4 "One query layer" says handlers use, and it does not exclude archived items. Board scoping is correct. Use the shared function.
- **L5. Wiring carry-over is only implicit.** Without `createSubtaskHandlers` as `extra`, the three model tools answer `not_available` (safe, tested). The design "As built" says so, but neither `docs/decisions.md` nor the notes file names P3-27 (the chat service builds the production registry) as the place that must pass them, and no later plan task is tagged. Add one line to the decisions/notes for the orchestrator (P3-27 must call `createAnsonToolRegistry(createSubtaskHandlers({client, tiers, calibration}))`, and standup/risk/retro/report/sprint-end tasks too).
- **L6. Test quality notes.** The plan's verify command (`npm test -- src/server/anson/tools/subtasks`) runs only the unit file (schemas and wiring); the fake-LLM cases the acceptance names (valid, retry, tier-up, bound) are in the integration project, which `npm run verify` does run: acceptable, but say so in the notes. The "never logs" unit test greps source text for `logger.x(` and `tools:`, which is weak (it would miss `deps.logger?.info`); the behavioral assertions (`toolNames` empty, one user message) are the real proof. No snapshots, no internal mocks, fake model server only: good.

## Checked and fine

- **Day/board accounting:** the child's `model_calls` rows count once toward the day (`loadGuardInputs` sums `model_calls`); `addRunUsage` moves only the run row, so there is no double count. `addRunUsage` is one atomic `UPDATE ... SET x = x + $n WHERE board_id AND id` on the caller's run and board, safe next to `recordModelCalls`; no lock beyond the one row, so lock order is unaffected. The caller's `anson_runs` write stays in `runs-repo.ts`; `writer.ts` writes no SQL.
- **Isolation:** one fixed system prompt, one user message, no tools (`toolNames` is `[]` in every integration case), no conversation, no memory or team notes; brief, pasted text, parent title and facts are inside `<untrusted>` with escaped closing tags (tested with an injection); model output returns as `UserText` with a `subtask:` source.
- **Validation/retry/tier-up:** `StoryDraft` (title 200, 3 to 8 criteria, points literal union, 10 labels), `ExtractedTasks` (25 tasks, bounded strings), `SummaryText` (6000). One retry with the error text, then up one tier, then `schema_failed` at the planner (tested for 2 and 9 criteria). Failures return fixed messages; a provider 500 with an echo text did not leak (tested).
- **Child run rows:** trigger `event`, ref `run:<caller>`; statuses `succeeded`/`failed`/`cancelled` close correctly; cancel mid-flight (reproduced with a delayed reply) gives a `cancelled` child row and a `cancelled` tool error; no `running` child rows remained after the whole suite.
- **Board scope:** `parentKey` and `check_story_style` keys are looked up on `ctx.boardId`; another board's key gives `not_found` with no model call (tested).
- **Privacy:** nothing in `subtasks.ts`/`writer.ts` logs prompts or replies; the loop's own debug log of `bodyPrefix` is existing behavior at debug level only.

---

# Round 2

Verdict: **APPROVED** (0 HIGH, 0 MEDIUM, 3 LOW).

Checks: `npm run verify` exit 0 (183 suites, 6476 tests passed, 2 skipped; lint, typecheck, build clean). `npm run check:test-leftovers`: "No test leftovers." Experiments and mutations ran in a copy outside the repo (`.../scratchpad/mut-p325-a-r2x9`); the repo was not modified except for this file and the verdict. No process left running.

## Round 1 findings

- **H1 (budget bypass): fixed.** I re-ran my repro (caller at 5,900 of 6,000, three drafts costing 5,500 each): all three now return `budget_exceeded`, zero model requests, caller row stays 5,900. The child's guard reads the caller's row (`run.ts` `loadGuardInputs(..., task.subtaskOf?.runId ?? this.runId, ...)`), and `persistRows` adds each call's tokens to the caller row at once, so a second sub-task in the same step sees the first. Mutation check: pointing the guard back at the child's own run id fails 2 integration tests; removing the per-call `addRunUsage` fails 4. The day budget still holds (test and unchanged guard); the child's `model_calls` rows are counted once for the day.
- **M1 (notice in board channel): fixed.** Repro with a board channel in the fixture: a draft that fails on every tier leaves 0 `anson_messages` rows. `end()` skips `postNotice` and the `notice` event when `subtaskOf` is set. Mutation check: removing the condition fails 1 test.
- **L1 fixed** (`ToolContext.chargeSubtask`; a test through the real loop shows `RunResult` tokens equal the DB row). **L2 fixed** (`context_too_large` retried on `nextTier` as a new child run; fails when no tier fits; both tested). **L3 fixed** (removed reader, request run with no reader, schedule run with no reader and Viewer are tested). **L4 fixed** (`findLiveItemBrief` in `domain/queries.ts`, `board_id` scoped, excludes archived). **L6 fixed** (logger capture test replaces the source grep). **L5** is the orchestrator's carry-over (P3-27 wiring), recorded in the notes.

## Regression checks

- **Guard reading another run's usage:** the id comes from `ctx.runId`, set by the loop, never from tool arguments or model text; `subtaskOf` is a server-side `TaskSpec` field that only `writer.ts` sets. The read is scoped by the child's board (`readerOf` already proved `board.id === ctx.boardId`). I checked that a sub-task call on board A changes nothing on board B. OK.
- **Caller never double-charged:** the caller's own calls go through `recordModelCalls` on its own row; a child call is added to the caller's row once (`addRunUsage` in the child's `persistRows`; the end-of-run add in `writer.ts` is gone). Verified with one 1,000-token sub-task: caller row 1,000, child row 1,000. The caller's in-memory totals get the same amount once via `chargeSubtask`.
- **Nested sub-tasks:** impossible; a structured child has `fixedToolAccess([])`, so it can call no tool.
- **Lock order:** `addRunUsage` is its own short transaction touching only the caller's `anson_runs` row, after the child's `recordModelCalls` transaction has committed; no board or user lock, no nested transaction, so no new edge. `withTx` re-runs are safe (a single additive `UPDATE`).

## Round 2 findings

- **L7 (LOW).** The charge to the caller is a second transaction after `recordModelCalls` (`run.ts` `persistRows`), not the same one. A crash between the two leaves a `model_calls` row and the child's row counted but the caller's row short by one call; the day budget (which sums `model_calls`) is unaffected, and the loss is at most one call. A failure of `addRunUsage` throws and ends the child as `internal`. Acceptable; if wanted, fold the parent `UPDATE` into `recordModelCalls` via an optional `parentRunId`.
- **L8 (LOW).** `chargeSubtask` marks the charge `estimated: false` even if the child's usage was estimated, so the caller's `RunResult.usageEstimated` can understate. Pass the flag through `charge`.
- **L9 (LOW).** Token totals now live on both the child row and the caller row. Nothing sums `anson_runs` tokens across runs today (the budget sums `model_calls`), but a future per-board report that sums `anson_runs` must skip rows whose `trigger_ref` starts with `run:` (or use `model_calls`).
