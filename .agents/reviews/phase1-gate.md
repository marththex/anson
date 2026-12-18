# Phase 1 gate

## 1. npm ci (clean node_modules) - PASS (12 s)
## 2. npm run verify x3 - PASS (61 s, 61 s, 61 s)
Each run exit 0: 56 suites passed, 950 tests passed, 2 skipped; coverage 97.81% lines. No hang seen.
## 3. npm run e2e - PASS (12 s); check:test-leftovers: "No test leftovers."
Both setup-wizard specs passed (incl. axe). Screenshots in .agents/screenshots/:
- setup-wizard-setup.png: empty "Set up Anson" form, five labelled fields; fine.
- setup-wizard-setup-wrong-code.png: error summary and inline "setup code is not correct" message, focus on code field; fine.
- setup-wizard-setup-complete.png: "Setup complete", signed in as Una Tester, links to settings; fine.
- setup-wizard-settings-account.png: Settings page with profile, change password, sessions; fine.
- setup-wizard-login.png: "Sign in" form after sign-out; fine.
Styling is plain/unstyled but nothing broken.
## 4. Production deps - PASS
npm ci --omit=dev ok; check:prod-deps: "103 installed packages, none forbidden" (7 s); npm ci restored (exit 0).
## 5. npm run check:quickstart - PASS (1 s): "3 commands ok"
## 6. bash scripts/docker-smoke.sh - PASS (676 s, no hang)
Steps: build image, README quick-start, healthy, setup code in log, setup wizard spec, backup, restore, smoke passed, teardown of anson-smoke only.
## 7. Cleanup - PASS
No containers or smoke volumes remain; no postgres/node/browser processes; check:test-leftovers clean. git status: only docs/progress.md modified, which is an orchestrator edit (current task/phase lines), not from these runs. Logs are in .agents/logs/.
