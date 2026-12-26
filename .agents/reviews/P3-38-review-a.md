# P3-38 review A (round 1)

Verdict: NOT approved (0 HIGH, 1 MEDIUM, 5 LOW).

## What I ran (all green)
- `npx playwright test --project=chromium e2e/chat.spec.ts e2e/autonomy.spec.ts e2e/models-settings.spec.ts`: 11 passed (36 s).
- Full chromium suite: 27 passed (1.0 min).
- `npx tsx scripts/e2e-server.ts --self-test`: ok. After each run `npm run check:test-leftovers` (no leftovers) and `npm run check:outbound` (clean). No postgres processes left.
- `npx jest test/integration/fake-llm.int.test.ts`: 87 passed. eslint and prettier clean on the touched files.
- No `axe ...` moderate/minor lines were printed in either run.
- Screenshots reviewed (settings-models-test-report, panel-changed-since, home-chat-answer): they show what the specs claim.

## Acceptance coverage (verified by reading and by the screenshots)
- Autopilot: the title is polled from `GET /items/:key` (server side) to be the renamed value, then to be the original after "Undo run". Real revert. OK.
- Supervised accept: the title is unchanged before Accept (server read), then changed after. OK.
- "Changed since": the title is changed through `item.update` after the proposal exists, then reload. The card shows the heading and the other person's title, then Overwrite applies. Real conflict. OK.
- Streaming: the draft marker is visible, then the final text replaces it. The chunks are 5 characters at 120 ms, so the draft is on screen for about 1.4 s. OK. The reload check reads the thread back from the server. OK.
- Paused: the model is never called (`fakeRequests()` is empty). No-model state is on the plain seeded app that never gets a model. Ctrl+K runs a direct command with no model and focus returns (Enter and Escape). OK.
- axe on Home (model and none), Settings Models, Autonomy, Memory and the palette, light and dark. Screenshot names match `home-*`, `settings-models-*`.

## Findings

### MEDIUM
M1. `e2e/models-settings.spec.ts:50-57`: "Test connection shows per-check results" is not demonstrated meaningfully.
- The only per-check assertion is a regex that accepts `Passed|Failed|Inconclusive|Skipped` for every check, and only "Plain call" is required to pass.
- The screenshot `settings-models-test-report.png` shows what is actually proven: Tool call "Failed ... 0 of 3 ... did not call the tool", JSON schema "Failed ... not valid JSON", so the saved capabilities say "tool calls not reliable, JSON schema failed".
- Failure scenario: a regression that turns Tool call, JSON schema or Streaming into "Failed" or "Skipped" (or drops the "n of 3 trials passed" or "Mode:" text) still passes the spec.
- Cost to fix is small. The test connection sends fixed prompts (`src/server/providers/test-connection.ts` 288, 339, 426-428, 506): "Call record_number with n=42.", "Reply with the word OK.", "Return a JSON object with title ...".
  - Script the fake before clicking: `{match:{lastUser:'Call record_number',hasToolResults:false}, reply:{toolCalls:[{name:'record_number',arguments:{n:42}}]}}`, `{match:{lastUser:'Call record_number',hasToolResults:true}, reply:{text:'Recorded.'}}`, `{match:{lastUser:'Return a JSON object'}, reply:{json:{title:'Connection test',count:3}}}`, plus the catch-all (plain and stream "OK").
  - Assert exact verdicts: `Plain call: Passed`, `Tool call: Passed ... 3 of 3 trials passed`, `JSON schema: Passed Mode: native`, `Streaming: Passed ... server-sent events`.
  - Add one second test (or a second click) with only the catch-all that asserts Tool call and JSON schema "Failed" with their error text, so a failing check is shown as well.
  - Optional: assert `fakeRequests()` saw the `record_number` tool.

### LOW
L1. `e2e/support/fake-llm-setup.ts:196-199` and `e2e/global-teardown.ts:8`: the send-times file is in `os.tmpdir()`, outside the repo.
- It is removed on a normal teardown, but a killed run (Playwright runs no teardown after a hard kill) leaves it. The leftovers check does not cover it. The effect is harmless because entries older than 60 s are ignored.
- Better: keep it under `.anson-dev/` (gitignored, and the one place the harness already owns). Alternatively keep the counter in the fake's process, e.g. add a control counter route, or have global setup set an env var with a dir under `.anson-dev/e2e-<pid>`, so it dies with the instance.
- Writing to the OS temp dir is acceptable but not preferred.

L2. `e2e/chat.spec.ts:94`: `expect((await fakeRequests()).every((r) => r.matched)).toBe(true)` is vacuously true for an empty list. Also assert `length > 0` (and ideally that a request was seen with the `get_item` tool name).

L3. `e2e/chat.spec.ts:103`: the first `scriptFake` (match "Summarize") in "a suggested prompt is sent as typed" is dead, because it is replaced on line 109. Also `seededUrl();` at line 155 is a stray call whose result is unused, and `test.use({baseURL: process.env.ANSON_E2E_SEEDED_URL})` is evaluated at module load. It works only because workers inherit the env. Drop both or use `seededUrl()` for the baseURL.

L4. `e2e/chat.spec.ts:38` and `e2e/autonomy.spec.ts:36`: `api.command('anson.resume', {}).catch(() => undefined)` swallows every error. Check the board state through the API instead (or only ignore "not paused"), so a broken beforeEach shows up as itself and not as a later timeout.

L5. Decisions are recorded only in `.agents/notes/P3-38-decisions.md`. AGENTS.md says every decision goes to `docs/decisions.md`. Fine if the orchestrator merges it; please make sure it does. The AGENTS.md e2e bullet is otherwise accurate (three `startE2eServer()` calls, env vars). It is a very long single bullet. Check the wording "`e2e/global-teardown.ts` stops it" -> "stops them", and that it mentions the send-times file.

## Checked, no finding
- Processes: three servers and the fake are stopped by teardown and by the setup `catch`; the self-test checks the fake stops answering and that no dirs or Postgres remain. Leftovers clean after every run.
- Security: the control routes exist only when `control: true`, which only `startE2eFakeLlm` passes. The fake binds `127.0.0.1` only. It lives under `test/support`, so `check:outbound` is unaffected (verified). Demo passwords stay random per start and are not printed. The screenshots do not include the login page or passwords. Jest agent-loop tests: the `fake-llm.ts` change is additive and opt-in; the integration suite is green (87 tests).
- Flakiness: workers=1, no fixed sleeps except the rate-limit wait (sleeps only until the oldest send leaves the 60 s window; budget of 16 under the limit of 20). Each test makes its own item and scripts. I did not re-run `--repeat-each`; the coder reports 33 passed.
- Global setup time: the build runs once. The full suite took about 1 min, so three servers are fine.

# Round 2

Verdict: APPROVED (0 HIGH, 0 MEDIUM, 0 LOW).

Run (all green): the three specs 12 passed; the full chromium suite 28 passed (about 1 min); `scripts/e2e-server.ts --self-test` ok; `check:outbound` clean; `check:test-leftovers` clean after each run; eslint and prettier clean on e2e, scripts and test/support; `jest test/integration/fake-llm.int.test.ts -t "remote control"` 2 passed. No Anson temp file remains in the OS temp dir.

- M1 fixed. `e2e/models-settings.spec.ts` scripts `record_number` (call then text), the JSON reply and the catch-all. It asserts Plain Passed, Tool call Passed "3 of 3 trials passed", JSON schema Passed "Mode: native", Streaming Passed "server-sent events", and that `record_number` was offered to the model. A second test with only the catch-all asserts Tool call Failed ("did not call the tool") and JSON schema Failed ("not valid JSON"), with Plain and Streaming Passed.
- L1 fixed. The send budget is now `POST /__fake/send-slot` in the fake (16 per minute, one shared counter). The temp file and the teardown removal are gone, and `git diff` no longer touches `e2e/global-teardown.ts`. `reset` and `PUT scripts` do not clear the counter, which is the right behaviour.
- The send-slot test really exists and runs. It is inside the existing `it('replaces the scripts, lists the requests and resets them')` (the first slot gives waitMs 0, after 16 slots the next waitMs is above 0), so the suite count stays at 7245. No new `it` was added. That is fine.
- L2 fixed (non-empty requests, one offering `get_item`). L3 fixed (dead script, stray `seededUrl()` and module-load `test.use` removed from chat.spec). L4 fixed (`ensureRunning` reads `/anson/status` and resumes only when paused, other errors fail). L5 fixed (the AGENTS.md bullet mentions the send budget).
- Nothing broken: the fake control routes are still opt-in and loopback only, and the other specs still pass.
