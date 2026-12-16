# P1-08 review: embedded Postgres harness and `npm run dev:db`

Verdict: approved (0 HIGH, 0 MEDIUM, 6 LOW). Reviewed on Windows 11, Node 22.16.0. Node 24 and Linux could not be run here.

## Verification run
- `npx jest test/integration/embedded-pg`: 3/3 pass (about 4 s).
- `npm run typecheck`: pass.
- `npm run verify` run three times. Run 1 failed in `src/server/logging.test.ts` (P1-07 file, being revised in parallel; out of scope). Runs 2 and 3 passed (87 tests, lint, typecheck, coverage 99.6% lines, build). Both included the integration project (`jest --listTests` shows the int test).
- After every run `Get-Process postgres` returned 0 and `.anson-dev/` held only `pg`. `pg` is the persistent dev dir from the coder's manual `dev:db` runs, and it is gitignored.
- CI path: started `npm run dev:db` in the background, ran `DATABASE_URL=<printed url> npx jest --selectProjects integration`, and it passed (3/3). `globalSetup` returns early when `DATABASE_URL` is set, so no second embedded instance is started for the setup. A second `dev:db` against the live data dir fails with port and pid ("already runs ... port 49436 (pid ...)"), as documented. The background instance was then stopped with `pg_ctl stop`, and 0 postgres processes remained. Ctrl+C could not be delivered to a detached console here. I covered the signal path with `process.emit('SIGINT')` in a throwaway script, which I deleted. Postgres stopped, the process exited 0, and no postgres process remained.
- Stale-state checks (throwaway scripts, deleted afterwards):
  - A leftover `postmaster.pid` after a stop or kill is removed on the next start (restart took 325 ms).
  - A non-test directory such as `pg-test-abc` is left alone.
  - A `pg-test-999999` dir whose owner is dead is removed.
- Guard test for `transformIgnorePatterns`: with a copy of the jest config that drops `cookie` from the exceptions, `test/support/fastify-inject.test.ts` fails with "Must use import to load ES Module ... light-my-request/node_modules/cookie". With `cookie` present it passes. The guard works.
- `jest src/shared/clock` does not run the integration `globalSetup` (finishes in 0.14 s, no `pg-test-*` dir), so unit-only runs stay fast.

## Design choices
- **require(esm) plus child tsx process:** sound on 22.12+ and 24. `process.getBuiltinModule` needs 22.3+. `createRequire` is rooted at `cwd/package.json`. It worked under Jest's `globalSetup` and under `node --import tsx`. The one gap is `engines.node` (LOW-1).
- **CI path:** `global-setup.ts` uses `DATABASE_URL` when set, and the CI workflow sets it at job level and runs `test:cov`, which includes the integration project. The first test (`exports a working DATABASE_URL`) connects to the service container and checks for PostgreSQL 17. The lifecycle test always starts its own embedded instance, even in CI. That is intended and does not touch `DATABASE_URL`, but it needs the Linux embedded binary and a non-root user. GitHub runners satisfy both.
- **Coverage:** `!**/*.test.{ts,tsx}` is correct and recorded in decisions.md. Scripts are not in `collectCoverageFrom`, which matches design 2.2.
- **Deletion confinement:** every `rmSync` goes through `removeDir`, which calls `assertInside(root, dir)`. It uses `path.relative` and refuses `''`, `..*` and absolute (other-drive) results. The only other deletion is `postmaster.pid`, which sits inside a dir that already passed `assertInside`. `cleanStaleTestDirs` only touches `readdirSync(root)` entries named `pg-test-<int>`. The `process.on('exit')` handler goes through `removeDir` too. I found no way to delete outside the root with the default `.anson-dev`. See LOW-4 for the env override.

## Acceptance criteria
All met. `startEmbeddedPg` picks a free port with retry, uses `pg` or `pg-test-<pid>`, initialises only when `PG_VERSION` is missing, creates `anson`, returns `{ownerUrl, stop()}` (plus `port` and `dir`), and hooks SIGINT, SIGTERM and exit. `dev:db` prints `DATABASE_URL`. The integration test checks PG 17.x, stop, no leftover dir and no live pid. The integration project is added with the 30 s timeout, setup and teardown. `.anson-dev/` is gitignored and the harness ran on Windows.

## Findings
No HIGH. No MEDIUM.

LOW
1. `package.json` `engines.node` is `>=22`, but native `require(esm)` needs 22.12 or later. Use `>=22.12`.
2. The stale cleanup, persistent re-use, explicit `port`, and SIGINT/SIGTERM/exit paths have no automated test. Only lifecycle and "refuse outside" are tested. I checked them manually (see above).
3. The lifecycle test uses `.anson-dev/pg-itest-<jestWorkerPid>`. If the child is killed on timeout, that dir and its postgres are orphaned, and `cleanStaleTestDirs` only matches the `pg-test-` prefix, so they are never reaped. Rare, but it would leave a process behind. Use the `pg-test-` prefix or clean up in `finally`.
4. `ANSON_DEV_DIR` is an undocumented override of the root (design uses `ANSON_DATA_DIR`). Confinement is relative to that root. An explicit `dir` with no `PG_VERSION` is recursively removed (`isNew` branch). With the default root this stays in `.anson-dev/`. Document or drop the override.
5. `onSignal` calls `process.exit(0)` after stopping. In the Jest parent process this makes Ctrl+C exit 0 and may pre-empt Jest's own handler. On Windows `pg.stop()` also leaves a stale `postmaster.pid`, which the next start removes.
6. design.md 2.2 still shows the old `transformIgnorePatterns`, `testMatch` and `collectCoverageFrom` snippets. The code now differs: nested `node_modules` handling, `cookie`, the `test/` match, and the test-file exclusion. This is recorded in decisions.md, but the design snippet should be synced.
