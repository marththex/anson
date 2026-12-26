# P3-39 review A (round 1)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 4 LOW.

## What I ran
- `npx playwright test --project=chromium e2e/setup-wizard.spec.ts`: 7 passed (44 s). Leftovers clean.
- `--repeat-each=2` (ANSON_E2E_BUILD=0): 14 passed. Leftovers clean.
- Full `--project=chromium`: 31 passed (1.2 min). Leftovers clean.
- Smoke: throwaway `tsx scripts/e2e-server.ts --no-build --port 43917 --setup-code-file ... --exit-on-stdin-close` (stdin held by `tail -f /dev/null`, stopped by killing the tail), `ANSON_BASE_URL` + `ANSON_SETUP_CODE_FILE`, `--project=smoke`: 5 passed, 2 skipped (model-skipped second instance, interview), both with the NO_FAKE reason. No local server started by the spec or global-setup. The e2e server exited by itself on stdin close; no `.anson-dev/e2e-*` or `pg-test-*` left, health endpoint down, leftovers clean.
- `--self-test`: ok, leftovers clean. eslint, prettier and `npm run typecheck`: clean.
- axe: I ran a temporary copy of the spec (deleted afterwards, with its screenshots) with an axe helper that prints every violation. 0 violations of any impact (critical, serious, moderate, minor) in light and dark on every axe call: model step with Test report, board, invite, invite dialog, interview start, interview with proposals, home without a model, board after setup, settings, login.
- Screenshots viewed: setup-interview-proposals, setup-model-test-report, setup-wizard-model-skipped-home. They show what the spec asserts (log with question, "asked 1 of 8", three "Proposed by Anson" rows, Needs you link; test report with four passes; Home with "Anson is off" banner and Connect a model link).

## Acceptance coverage
- Step 2 connects the fake, Test connection is asserted (plain, tool 3 of 3, schema, streaming), the fake's request log proves it was called, tiers are mapped and saved, and the flow continues. Good.
- Step 5: the proposals list comes from `GET /boards/:key/proposals?status=pending`, filtered by the run ids of the interview's conversation (StepInterview.tsx:110, :283). So the three rows prove server-side proposals, not client state. The finish test then shows the epic on Home. Good.
- "Skip step 2" run: a second fresh server with no model; asserts "Connect a model" on the board step (and absent when a model is connected), no interview step, then on Home "Anson is off: no model is connected" and the Connect a model link. This meets the acceptance text. axe and a screenshot are taken there.
- Independence: the group is `test.describe.configure({ mode: 'serial' })`. beforeAll starts its own fresh server and afterAll stops it. A retry or a `--repeat-each` pass re-runs beforeAll in a new worker, so it gets a fresh server. Verified by repeat-each=2 (and the coder's 3).
- Hygiene: the second server is stopped in `finally`. afterAll stops the first even after failures. startE2eServer cleans up after its own failed start. Runtime about 45 s.
- Smoke compatibility: global-setup returns at once under ANSON_BASE_URL. `ANSON_E2E_BASE_URL` and `ANSON_SETUP_CODE_FILE` are no longer exported by global-setup, and nothing else reads them (grep: only old notes and docs/decisions history). docker-smoke.sh sets ANSON_BASE_URL and the setup code itself, so it is unaffected.
- fake-llm-setup.ts: the new optional parameter defaults to the old behaviour, so the other specs (31 pass) are unaffected.
- The leftover dirs after taskkill /F: not a new gap. scripts/e2e-server.ts documents that a hard kill leaves dirs which the next start removes and `check:test-leftovers` reports. A graceful stop (stdin close) cleaned up fully in my run.

## Findings

### LOW-1 e2e/setup-wizard.spec.ts:386 and :433: either-label regex hides a label regression
`/^(Finish setup|Skip and finish)$/` accepts both. The label is deterministic from the spec's own actions: StepInvite shows "Skip and finish" when no invite was created in that page (StepInvite.tsx:149), and StepInterview shows "Finish setup" when there are proposals (StepInterview.tsx:395). In the interview test (:386) the invite step has no created invites: always "Skip and finish". In the finish test (:433) in chromium the page resumes on step 5 with three proposals: always "Finish setup"; in smoke it is the invite step: "Skip and finish". A swapped or broken label would pass. Fix: `const finishLabel = fakeUrl !== undefined ? 'Finish setup' : 'Skip and finish'` in the finish test, the exact 'Skip and finish' at :386, and optionally assert the step 5 heading before clicking in the finish test.

### LOW-2 e2e/setup-wizard.spec.ts:445-449: weak server-side check on Home
`page.getByText(EPIC).first()` is not scoped to the Needs you region, and the comment says the proposals "did not touch the board" but nothing asserts it (no check that the Board or Backlog has no epic with that title, no check of the story and memory proposals or of a "Needs you (3)" count). Fix: scope to `getByRole('heading', { name: /Needs you \(3\)/ })` or the region, and assert the Backlog does not list EPIC.

### LOW-3 e2e/setup-wizard.spec.ts:157-200: "every Anson feature off" asserted only through the banner and link
The model-skipped test checks the banner text and the Connect a model link, but not that the chat box and Send are disabled, as chat.spec.ts does for the seeded no-model server. The screenshot also shows the suggested-prompt buttons visible beside text saying prompts are off. Fix: assert the message box is disabled (as chat.spec.ts:163 does). Not required by the acceptance text.

### LOW-4 e2e/setup-wizard.spec.ts:66: serial mode couples unrelated tests
Test 1 (second server) is in the serial group, so if it fails (for example a slow Postgres start), the six independent wizard tests are skipped and their results hidden. Only tests 2-7 depend on each other. Fix: put test 1 in its own `test.describe` outside the serial group, or accept it. Also the AGENTS.md e2e bullet is accurate but now one very long nested-parenthesis sentence; consider splitting it so the "twice for seeded servers" rule is readable.

Notes (no action): decisions are in .agents/notes/P3-39-decisions.md as in previous tasks; the spec still depends on the build done by the seeded server in global-setup (`build: false`), so running with `ANSON_E2E_BUILD=0` and no `dist` fails. This is the same as the other servers already.
