# P1-27 re-review (fix round 1)

Verdict: approved (0 high, 0 medium, 4 low).

## Verification run
- `npm run e2e`: 2 passed (about 10 s, builds first). `npm run check:test-leftovers`: "No test leftovers." Five screenshots written under `.agents/screenshots/` with the same stable names as round 0 (setup, setup-wrong-code, setup-complete, settings-account, login).
- `npx playwright test --list --project=chromium` now lists both tests (round 0 L2 fixed: the base-URL check moved into `test.beforeAll`).
- `npm run verify`: passed twice (56 suites, 950 tests, build), no leftovers after. See L4 for one earlier hung run.
- No postgres, node or browser process of mine is left running.

## Fix round 1 checks
- M1 fixed. `.github/workflows/ci.yml` e2e job upload now lists `.agents/screenshots/`, `test-results/`, `playwright-report/`. `docker-smoke.yml` has a new "Upload screenshots and traces" step (`if: !cancelled()`, artifact `smoke-playwright-results`, `.agents/screenshots/` and `test-results/`, `if-no-files-found: ignore`, 14 days).
- Both workflows parse as valid YAML (parsed with the `yaml` package; jobs and steps listed). The `actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2` pin is identical to the existing coverage upload in ci.yml; checkout and setup-node pins are unchanged.
- Removing the e2e job's Build step is safe: the job's later steps are only `npm run e2e` (the server builds in globalSetup via `startE2eServer()`) and the artifact upload. Nothing else in that job reads `dist/`; the `verify` job keeps its own Build step.
- L1 fixed: `makeShot('setup-wizard')` returns `shot(page, name)`. L2 fixed. L3 fixed: the config now also checks the headless shell build. L4 (old, unused variable) fixed: `server` is now local to globalSetup. L5 fixed: AGENTS.md typo and stale `e2e:server` sentence.
- No `any`, no source changes by me.

## Remaining LOW (no fix required)
L1. The "SYNCHRONOUS TERMINATION NOTICE" from embedded-postgres' exit hook still prints at the end of `npm run e2e`. Noise; teardown has already stopped everything.
L2. `src/web/app/SignOut.test.tsx` has no test for the already-ended session (`unauthenticated`) or a double click.
L3. Screenshots are light scheme only; dark is covered by axe.
L4. The first `npm run verify` of this round did not finish in 580 s and was killed by `timeout`, leaving one `.anson-dev/pg-test-<pid>` dir (the next verify removed it; leftovers were clean afterwards). Two further runs passed in about 60 s. The cause is not known; it came from the Jest integration suite, not from the e2e code. Worth watching for a flaky embedded-Postgres start.

## Screenshots (viewed in round 0; unchanged code paths, same names and sizes)
- `setup-wizard-setup.png`: /setup, light, empty form, nothing overlaps.
- `setup-wizard-setup-wrong-code.png`: error summary plus inline error under Setup code, fields keep their values, readable.
- `setup-wizard-setup-complete.png`: "Setup complete", signed in as Una Tester, links, Sign out in header.
- `setup-wizard-settings-account.png`: Settings with display name "Una Tester", password change, sessions list, Sign out in header.
- `setup-wizard-login.png`: "Sign in" form, no Sign out button.
