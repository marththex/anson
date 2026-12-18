# P1-26 review, round 3 (re-review of fix round 2)

Verdict: HIGH 0, MEDIUM 0, LOW 3. Approved.

## Round 2 findings
- M1 (POSIX server survives a group SIGKILL): fixed. `SpawnOptions.detached` (default true, for dev's `tsx watch`); `ProcessGroup` records which children lead their own group and `killTree(pid, signal, group)` uses `kill(pid)` for the others. The e2e migrate and server children use `detached: false`, so they stay in the caller's group. Tested by a `dev-support.test.ts` case (stop of a non-detached child). I could only run this on Windows; the POSIX branch is verified by reading.
- L4 (`captured` unbounded): fixed (`scripts/e2e-server.ts:132-135` stops appending once the code is found).
- L2 (new test): `scripts/e2e-server.test.ts` now builds `dist/` in `beforeAll` when missing, kills the child in `finally`, and covers both the programmatic API and the entry point.
- L3 (double build): moot with the globalSetup decision; `npm run e2e` can pass `ANSON_E2E_BUILD=0` after its own build, or rely on the build inside `startE2eServer`.

## Verification
- `npm run verify`: pass (55 suites, 948 tests, 35 s total for tests). `npm run check:test-leftovers`: clean. No node or postgres process left; `.anson-dev` holds only `pg` and `secrets.json`.
- With `dist/` deleted, `jest scripts/e2e-server.test.ts scripts/dev-support.test.ts` rebuilt it and passed (19 tests, 16.6 s). With `dist/` present the e2e test file takes about 7 s. No flake in four runs over the two rounds.
- Playwright usage (throwaway project `zz-tmp-pw/`, since deleted): a config with `globalSetup: './global-setup.ts'`, which did `import { startE2eServer } from '../scripts/e2e-server'` (extensionless, ESM, `type: module`), called `startE2eServer({ build: false })`, put `baseUrl` and `setupCodeFile` in `process.env`, and returned `() => server.stop()`. One spec in a worker fetched `/api/health` (200) and read the setup code file (valid code). `npx playwright test` passed, and afterwards no `e2e-<pid>` or `pg-test-<pid>` dir and no processes were left. So the Playwright TS loader resolves the extensionless import and the `.js` specifiers inside the scripts, and `stop()` cleans everything (server, Postgres, data dir, setup code file). Env set in globalSetup reaches workers. `startE2eServer` accepts a partial `E2eArgs`, so P1-27 can pass `{ port, setupCodeFile, build }`.
- No new `any`, no `import.meta`, named exports only.

## LOW

### L1. Postgres signal handlers act inside the Playwright runner
`scripts/embedded-pg.ts:277-279` (`finish`) registers `SIGINT` and `SIGTERM` handlers that stop Postgres and call `process.exit(0)`. In `npm run dev` and the standalone server that is intended. When `startE2eServer()` runs inside the Playwright runner, Ctrl+C or a CI cancel makes the runner exit with code 0 as soon as Postgres is stopped, before Playwright's own interrupt handling (report, other teardown) and with a success exit code. The data dirs are still removed (the `exit` hook), so nothing is left. Fix: add an option `handleSignals?: boolean` (default true) to `startEmbeddedPg`, pass false from `startE2eServer`, and let the caller's teardown call `stop()`. Also, the runner prints embedded-postgres' "SYNCHRONOUS TERMINATION NOTICE" at exit (harmless noise from its `async-exit-hook`).

### L2. Stale comments
`scripts/e2e-server.ts:8-10` still tells Playwright to use `webServer.wait.stdout`; with the globalSetup decision the header should say "call `startE2eServer()` from `globalSetup` and `stop()` from the teardown; the ready line is for the standalone CLI". Same for the `e2e:server` bullet in AGENTS.md if it mentions `webServer`. The `dev-support.test.ts` case named "...and the group kill of a parent takes it too" only tests `group.stop()`; rename it or add a POSIX-only test where a parent is group-killed.

### L3. P1-27 reminders
In `globalSetup`: pass a fixed `setupCodeFile` or read `server.setupCodeFile` from the returned object (as above); make the teardown idempotent and call it even on failure (Playwright does run it); for `npm run e2e` set `ANSON_E2E_BUILD=0` after the explicit build to avoid a second 15 s build.
