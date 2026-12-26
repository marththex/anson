# P3-41 review A (round 1)

Verdict: NOT approved (0 HIGH, 1 MEDIUM, 6 LOW).

## Runs
- `npm run build`, then `ANSON_E2E_REQUIRE_OLLAMA=1 ANSON_E2E_BUILD=0 npm run test:e2e:ollama` (whole project): 3 passed in 27 s (canary 2.2 s, draft 9.2 s, test connection 5.7 s). Draft: DEMO-97, 6 criteria, 0 questions.
- Same project with `--repeat-each=2` (Playwright's `--test-list` does not keep a caller's order, so a true reverse order was not possible): 6 passed in 48 s. Round 2 runs canary and draft after the test-connection spec has remapped the tiers to the UI-made provider; both passed (DEMO-98, 7 criteria). No order dependence seen.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean after the runs. `git status` shows only the five expected paths. All processes started were ended.

## MEDIUM

### M1. The "warning when n < 3" check expects one occurrence, but the real UI renders it twice (never exercised: every real run was 3 of 3)
`e2e/ollama/test-connection.spec.ts:82` (also used per tier block, line 207):
`await expect(block.getByText(UNRELIABLE)).toHaveCount(report.toolCall.passed < 3 ? 1 : 0);`
For 1 or 2 of 3 trials the server sets `toolCall.warn = 'unreliable'` AND pushes the same sentence into `report.warnings` (`src/server/providers/test-connection.ts:393` and `:684`). `ConnectionReport.tsx` prints it inline in the Tool call row (line ~131) and again in the `ul[aria-label=Warnings]` list (line ~163). So the real report with n < 3 has two matching elements, `toHaveCount(1)` fails, and the spec fails exactly in the branch the acceptance clause is about ("warning when n < 3"). The unit test (`ModelsTab.test.tsx:603`) hides this because its fixture has `warnings: []`. With qwen3:14b a 2 of 3 result is plausible, so this is a latent flake that Playwright's retries would not cure (it is deterministic for that outcome), and the n < 3 branch has no verified coverage.
Fix: assert the warning is shown (`toBeVisible` on `.first()`, or `toHaveCount` of at least 1) when n < 3, and scope to the Tool call row for the inline one (`block.locator('li', { hasText: 'Tool call:' })`) and the Warnings list (`getByRole('list', { name: 'Warnings' })`) for the second; keep `toHaveCount(0)` for n = 3. Optionally also cover it once with a quick check against a synthetic 2-of-3 report (the fake-model e2e project is the place).

## LOW

### L1. Only the first Anson-created item is checked; an epic or task first fails a run that did create a story
`e2e/ollama/draft-story.spec.ts:119-132`. `created[0]` is used and `item.type` must be `story`. If the model first creates an epic or a task, or creates two items, the spec fails although "a new story by Anson exists". The `after` cursor and ordering are right (feed is newest first, `after` keeps id > cursor, the spec reverses to oldest first, and `latestEventId` is read after `autonomy.setLevel`). Fix: fetch the items for all `created` events and pick the first with type `story` (fail with a clear message if none; log the count of other items).

### L2. A run that errors, or creates a pending proposal, is read as a clarifying question
`draft-story.spec.ts:102-111`. Detection is "no `item.created` by Anson after the run ends". Cannot give a false pass (a story is still required), but a provider error, budget stop or proposal costs up to 2 extra replies (240 s each) and ends with the unhelpful "Anson created a story" assertion. Suggest recording the run outcome/the last assistant message kind (structure only) in the annotation and failing fast when the run ended in error, or at least when the new messages carry no text.

### L3. 900 s per-spec timeout contradicts P3-40's "180 s per spec", and stale comments remain
`test-connection.spec.ts:13`, `draft-story.spec.ts:17`. The override is defensible (three real tests on a CPU host exceed 180 s; real runs took 6-8 s) and it is recorded in the decision note, but `e2e/ollama/support.ts:59` still says "the spec timeout (180 s) is the real limit" and `test-connection.spec.ts:107` says the spec timeout is the real limit for the 170 s provider timeout. With `retries: 2` a hung spec now takes up to 45 min. Suggest: keep the override but fix the comments, put the decision in `docs/decisions.md` (the orchestrator merges the note), and consider lowering to what the inner budgets need (draft: 3 x 240 s; connection: 2 x 420 s + the API call is the largest) or put the longer default in `playwright.ollama.config.ts` as a documented change to P3-40's setting.

### L4. The canary keeps its own copies of the helpers
`e2e/ollama/canary.spec.ts:25-47` duplicates `assistantMessages`, `usedTokens` and the known-ids logic now in `support.ts`, and uses a different, weaker end-of-run check (150 s poll, then Stop button with the default 5 s expect timeout, which can fail for a tool-calling run). The note says this was deliberate. Recommend switching the canary to `knownAssistantIds` / `waitForFinishedRun` / `usedTokens` so there is one definition (small follow-up).

### L5. State left behind for later specs in the same run
Draft leaves Autopilot and `draft_story=auto` set and a new story on DEMO; test-connection leaves the tiers on its UI provider (with the learned `jsonSchemaMode`) and the canary's "Ollama (e2e)" provider orphaned. Alphabetical order puts draft before test-connection and nothing here breaks (verified with the repeat run), but P3-42 specs must set their own mode/level and must not assume the provider name. Worth one line in the decision note.

### L6. The UI-vs-API comparison and the template carry-over are weaker than they read (acceptable)
- UI vs `POST .../test`: comparing the rendered report with the exact response the UI received is a real check (not tautological: it verifies the rendering of every field), and the independent POST compared by ok flags, `of`, schema mode, stream format and a `passed` in 1..3 consistent with its warning is a reasonable reading for a nondeterministic model. `passed` and `ms` are not compared, which is the right call. Pressing "Test connection for triage" in the tier form is the tier-mapping test (one POST `/api/admin/tiers/test`, three reports) and matches the requirement.
- Template carry-over: the evidence is "the model called the create tool on the first turn". That shows the instructions were followed for this model and run, not that the merged block was treated as data in other cases. The progress line says so only in the notes file; fine, but the wording "no template problem observed" is the correct claim, not more.

## Other checks (no finding)
- Logging: the only output is `draft-story: <key> questions= replies= criteria= titleLength= storiesCreated=`; no prompts or model text.
- `docs/progress.md`: one added bullet (line 23), nothing else changed. It contains first-person remarks ("spec bugs of mine"); tidy if wished.
- Specs are independent: each uses `openOwner` (connectOllama is a no-op when a model is connected) and creates data under unique names; Playwright retries re-create a provider with a new random name without conflict.
- `support.ts` now imports `expect` at runtime; global setup imports the same module, and the project run shows this is fine.

# Round 2

Verdict: APPROVED (0 HIGH, 0 MEDIUM, 2 LOW).

## Runs
- `npx jest src/web/features/settings/ConnectionReport.test.tsx`: 2 passed.
- `ANSON_E2E_REQUIRE_OLLAMA=1 ANSON_E2E_BUILD=0 npm run test:e2e:ollama` (whole project, dist from round 1, no src change since): 3 passed in 36 s, no retries (canary 2.2 s, draft 11.2 s with DEMO-97, 5 criteria, 0 questions; test connection 5.7 s).
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean. The `git status` paths are the expected ones. I started no lingering processes; my probe script was removed.

## M1: fixed, and I checked the e2e assertion against a 2-of-3 report
The new spec logic is `block.locator('li', { hasText: 'Tool call:' })` for the row and `block.getByRole('list', { name: 'Warnings' })` for the list, each asserting the warning is visible when n < 3, and `block.getByText(UNRELIABLE)` count 0 at 3 of 3. The coordinator asked whether this agrees with the RTL test. The RTL test renders the real `ConnectionReport` with a server-shaped fixture (`warn: 'unreliable'` plus the sentence in `warnings`) and shows the row and the Warnings list (`ul[aria-label=Warnings]`) each hold the text (2 matches in all), and none at 3 of 3. To prove the Playwright locators resolve against that structure, I ran a throwaway Edge page with the same DOM the component produces: `toolRow` matched 1 li, `toolRow.getByText(UNRELIABLE)` 1 (a text node directly in the li; Playwright's text engine includes the scoped root), `getByRole('list', { name: 'Warnings' }).getByText(...)` 1, and the old `block.getByText` 2 (the round 1 failure). So the e2e assertion passes on a 2-of-3 report. The fixture's plain/streaming parts also match the spec's other checks. The extra `report.warnings` check in the spec matches the server (`test-connection.ts:684`).

## L1 to L5: fixed
- L1: the spec reads every created item and takes the first `story`; the failure message lists the types. Good.
- L2: with no item created it fails on a new pending proposal (`GET .../proposals?status=pending`, compared with a count taken before the send) or on a last new message with no text or `partial`; only a run that ended with text counts as a clarifying question. The loop and the replies cap are unchanged. Accepted.
- L3: the comments in `support.ts` and `test-connection.spec.ts` now mention the 900 s override (the `docs/decisions.md` entry is the coordinator's).
- L4: the canary uses `knownAssistantIds`, `waitForFinishedRun` (150 s) and `usedTokens`; the duplicates are gone; it passed.
- L5: `resetAnsonState` sets the mode and levels and resumes Anson; the draft spec uses it; works on the shared app.

## Remaining LOW (not blocking)
1. `.agents/notes/P3-41-decisions.md` entry 6 still says "the canary keeps its own copies" and entry 1's comment text is outdated next to the L4 entry; the later entries supersede them. Fix when the notes are merged into `docs/decisions.md`.
2. `docs/progress.md` P3-41 line still quotes the pre-fix timings and says nothing about round 2 (runs of 28 and 31 s versus 36 s now); the figures are still true as a record of the green runs, but an update with the final run would be tidier. The comment lines in `support.ts` and `test-connection.spec.ts` that mention the 900 s override are over 100 columns (Prettier does not reflow comments, lint passes).
