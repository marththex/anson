# P2-27 review (reviewer a)

Scope: uncommitted `e2e/setup-wizard.spec.ts`, `docs/design.md` §2.6, `.agents/notes/P2-27-decisions.md`.
Verdict: **approve** (0 HIGH, 0 MEDIUM, 5 LOW).

## Commands run
- `npm run e2e` run 1: 15 passed (38 s); `npm run check:test-leftovers`: "No test leftovers."
- `npm run e2e` run 2: 15 passed (39 s); `npm run check:test-leftovers`: "No test leftovers."
- Smoke: fresh `npm run e2e:server --port 3987 --setup-code-file F`, then `ANSON_BASE_URL=http://127.0.0.1:3987 ANSON_SETUP_CODE_FILE=F npx playwright test --project=smoke`: 4 passed (no global-setup server started: `global-setup.ts` returns when `ANSON_BASE_URL` is set).
- Smoke, second fresh server (port 3988), setup code only via `ANSON_SETUP_CODE` (the `docker-smoke.sh` source): 4 passed.
- Re-run against the already-used instance: test 1 fails (`needsSetup` expected true, got false), tests 2-4 report "did not run" (serial). Clear enough, see LOW-4.
- Both CLI servers were stopped with `taskkill /T /F` on their own pid tree only (a hard kill: this left `.anson-dev/e2e-<pid>` and `.anson-dev/pg-test-<pid>`, which I removed; known limitation of a hard kill). Final `check:test-leftovers`: "No test leftovers."; no postgres.exe running.
- `npx eslint e2e`: clean. `npx prettier --check e2e docs/design.md`: clean. `npm run typecheck`: clean.
- Not run: `docker-smoke.sh` (Docker/Compose not exercised); the `docker compose logs` source was checked by reading the regex against the server's real output line `Anson setup code: VJ65-X29V (open /setup)` (`src/server/logging.ts:90`).

## Acceptance
1. Board through the wizard (name, key, columns), invite link, second context, accept, finish on `/b/:key/board`: met (spec:81-170). Admin ends on `/b/WIZ/board` and the spec asserts "Setup complete" is absent. QA column is checked on `/b/WIZ/settings/board` (spec:163-164): met.
2. Passes as `chromium`; works against `ANSON_BASE_URL` (smoke): met, both setup-code sources run. axe (light and dark) and screenshots on board step, invite step, link dialog, invite-accept: met.
3. Resume after closing the browser: met (see LOW-1 for a strengthening).
4. Carry-over (labels, ends on board, "Setup complete" only on skip, spec and design updated): met. Deviations judged:
   - Skip path only in `src/web/pages/SetupWizard.test.tsx`: justified. A fresh instance can finish setup once, and the Docker smoke instance is the same. The unit test at line 220 really clicks "Skip for now", asserts `heading 'Setup complete'` and the PUT body `{done:['admin'], skipped:['board','invite']}`; "Skip and finish" (invite step) is asserted at lines 147/161/188. Recorded in the notes and design.
   - Board-step button is "Skip for now" (`StepBoard.tsx:24`); "Skip and finish" is the invite step's button when no link was made (`StepInvite.tsx`). The design text now says so. Justified.
   - Invited user lands on `/`: matches `InviteAccept.tsx:151` (`navigate('/')`). Justified and recorded.
   - QA column checked in board settings: justified (Board page shows no columns until a sprint is active).

## Findings (all LOW)
- LOW-1 `e2e/setup-wizard.spec.ts:117-127` (resume): the resume is real (new context, no cookie, no sessionStorage, first unfinished step), but the spec never reads `GET /api/setup/wizard`. `Setup.tsx` has a self-heal path (board exists, step 3 unsaved: save and go to step 4), so a bug where the first context's `PUT /api/setup/wizard` did not persist would still show "Invite people". Fix: after signing in in the new context, `const w = await page.request.get('/api/setup/wizard')` and expect `done` to contain `admin` and `board` before opening `/setup`. design §2.6 claims "progress is the server's GET /api/setup/wizard" which the spec only implies.
- LOW-2 `spec:152-153`: the accepted guest is checked only as "Sign out visible and not on /invite/". Fix: `await expect(guest.page).toHaveURL('/')` (matches the recorded decision) and ideally open `/b/WIZ/board` as the guest to prove the board role was granted (REQ-ACC-05 board-scoped invite). Display name in the header would prove the right account.
- LOW-3 `docs/design.md:199` says axe runs on "the board"; the spec only takes a screenshot of the board (`spec:161`). Fix: drop "the board" from the axe list or add `axeBothSchemes` after `spec:159`.
- LOW-4 `spec:35-44, 49-50`: (a) `docker compose logs anson` takes the first match, while `docker-smoke.sh` takes `tail -1`; after a restart the first code is stale (smoke itself uses the env var, so no impact there). Fix: take the last match. (b) On a reused instance the failure is `expected true, got false` with no hint; add a message, e.g. `expect(..., 'instance already set up: use a fresh server').toBe(true)`.
- LOW-5 Information, no fix required: the invite-link screenshot (`.agents/screenshots/setup-wizard-invite-link.png`) shows a live-at-the-time invite token, and `trace: 'retain-on-failure'` traces in `test-results/` record the setup code and passwords in request bodies. Both folders are gitignored, the token is consumed by the spec a few lines later, and the instances are throwaway, so this is not a leak. The spec never logs the setup code or passwords (`console.*` is not used; error text contains no secret).

## Other checks
- No fixed sleeps or `waitForTimeout`; all waits are web-first `expect` assertions. Serial mode: after a failure later tests are skipped and reported "did not run" (retries 0 in `playwright.config.ts`); each test closes its contexts in `finally`.
- Request volume: roughly 60 requests per run; far below the 300 per minute limit.
- The invite link is read from the dialog's `Link` field and only its pathname is used, so it also works behind a proxy/Caddy origin. Accept happens in a separate context.
- design.md: only §2.6 lines 198-199 changed (4 changed lines in the diff); text otherwise matches the UI (labels, step counts, button texts, Wizard.tsx skip behavior).
