# P3-25 decisions (2026-12-25)

- 2026-12-25 | A sub-task is a child `runTask` (structured, no tools) with its own `anson_runs` row, trigger `event`, ref `run:<caller>`. | Reuses the loop's retry, tier-up, `model_calls`, budget guard, pause and cancel instead of duplicating them.
- 2026-12-25 | The caller's run gets the child's tokens added (`addRunUsage` in `runs-repo.ts`). | So the caller's per-run budget counts sub-task spend; the day budget already counts the child's `model_calls`. The child itself has a full per-run budget of its own.
- 2026-12-25 | Model-calling handlers come from `createSubtaskHandlers(deps)` passed as `extra` to `createAnsonToolRegistry`; `check_story_style` is built in as `STYLE_HANDLERS`. | The handlers need the loop's client and tier resolver, which `ToolContext` does not carry; the static registry has no model.
- 2026-12-25 | `reading` and `Reader` are now exported from `read.ts`. | Reuse the read tools' reader check and board scoping for the sub-task tools.
- 2026-12-25 | Tool results use `userText(...)` for every model-written string (draft text, task fields, summary markdown). | The writer saw untrusted text, so its output is untrusted for the planner (REQ-TOOL-05).
- 2026-12-25 | `write_summary` asks for `{markdown}` as structured JSON, not plain text. | Gets Zod validation, native schema mode and the same retry/tier-up path as the other tools.
- 2026-12-25 | Facts of `write_summary` go in as one `<untrusted source="facts:<kind>">` block of JSON. | The facts are model-passed tool data and may carry person-written text.
- 2026-12-25 | Points scale is the fixed `POINTS_SCALE` (no per-board scale exists yet). | Matches the `items_points_check` constraint and `create_item`.
- 2026-12-25 | `parentKey` is looked up on the run's board (`not_found` otherwise) and its title passed wrapped; it is returned beside the draft, not part of the model's schema. | REQ-DRAFT-02 parent is optional and must stay board-scoped.
- 2026-12-25 | `examples` is accepted and ignored. | No style guide or similar-story search exists until Phase 6 (P6-04).
- 2026-12-25 | `check_story_style` returns `{findings: [], checked, note}` and calls no model; every key must be an item of the board. | No guide exists yet; keys are still validated like read tools.
- 2026-12-25 | A sub-task whose text does not fit the tier's window fails as `model_unavailable` (`context_too_large`), with no trimming. | The inputs are bounded by the tool schemas; trimming facts would change them silently.
- 2026-12-25 | Tests: pure parts in `src/server/anson/tools/subtasks.test.ts` (unit); the fake-model-server cases in `test/integration/subtask-tools.int.test.ts` (needs PostgreSQL, like every other loop test). | `runTask` writes `anson_runs` and `model_calls`.
- 2026-12-25 | The number check for summaries is not done in the sub-task. | Design 7.3 puts it in the loop's `finish` for flagged tasks.

## Review A, round 1 fixes (2026-12-25)

- 2026-12-25 | H1: `TaskSpec.subtaskOf {runId, charge}`; the child's guard reads the caller's row (`loadGuardInputs` with the caller's run id), so the caller's per-run limit is the child's limit and a caller with no room gets `budget_exceeded` with no model call. | Closes the per-run budget bypass.
- 2026-12-25 | H1: `persistRows` adds each call's tokens to the caller's row (`addRunUsage`) as it happens; the end-of-run add in `writer.ts` is gone. | A second sub-task in the same reply sees the first's spend; the overshoot is at most one call (the one that was allowed to start). The day budget guard is unchanged.
- 2026-12-25 | M1: `end()` skips `postNotice` and the `notice` event when `subtaskOf` is set. | A failed sub-task must not post into the shared board channel; the caller decides what the person sees.
- 2026-12-25 | L1: `ToolContext.chargeSubtask` adds the child's usage to the loop's `counters.usage`. | `RunResult` and the "run ended" log match the DB row.
- 2026-12-25 | L2: `context_too_large` from a sub-task is retried on `nextTier` (a new child run) before it fails. | Same rule as the loop for unusable input; higher tiers have larger windows.
- 2026-12-25 | L3: Viewers MAY call the sub-task tools (`reading` lets any member read; these tools only produce text for the caller and write nothing). A removed reader and a `request` run with no reader are `forbidden`; a schedule run with no reader reads as the system. Tests cover each. | Follows `readerOf`.
- 2026-12-25 | L4: parent lookup is `findLiveItemBrief` in `domain/queries.ts` and excludes archived items. | One query layer.
- 2026-12-25 | L6: the source-grep logging test is replaced by an integration test that captures logger output (all levels) during a sub-task with an invalid first reply and asserts no brief or reply text appears. The fake-LLM cases are integration tests (run by `npm run verify`); `npm test -- src/server/anson/tools/subtasks` runs only the unit file.
- 2026-12-25 | L5 / carry-over for the orchestrator: production wiring of `createSubtaskHandlers({client, tiers, calibration})` into `createAnsonToolRegistry(...)` belongs to P3-27 (the chat service builds the production registry); the standup, risk, retro, report and sprint-end tasks need it too.
