# P1-15 review, round 2: Fastify app skeleton, errors, health, static SPA, serve/migrate entry

Reviewer: independent. Scope: uncommitted changes (app.ts, api/errors.ts, api/health.ts, db/runtime-url.ts, main.ts, package.json, AGENTS.md, docs/decisions.md and their tests).

## Verification run
- `npm run verify`: passes (28 suites, 355 passed, 2 skipped (not P1-15), coverage over threshold, build ok).
- `npx jest --selectProjects integration` twice in a row: 8 suites, 100 tests, passing both times. `npm run check:test-leftovers`: "No test leftovers" (before and after the manual run).
- Manual: throwaway embedded cluster (scripts/scratch-pg.ts). `npm run migrate` (1 applied), again (0 applied, 1 already applied). `npm start` with only `DATABASE_URL`: `/api/health` 200 `{"ok":true,"version":"0.0.1"}`, `/` serves the SPA index, unknown `/api/nope` is JSON 404 `not_found` with requestId, malformed JSON is 400 `validation_failed`. Also `node dist/server/main.js migrate` and `serve` with the compose-style passwordless `ANSON_DATABASE_URL=postgres://anson_app@host/anson`: health 200. The scratch cluster and all node/postgres processes I started were stopped; nothing of mine is left running.

## Round 1 findings
- H1 (passwordless `ANSON_DATABASE_URL`): fixed. `runtimeDatabaseUrl` fills user and password from the secrets file; three unit cases in `runtime-url.test.ts` and the spawned `serve` in `main-entry.int.test.ts` cover it; I reproduced the compose case by hand.
- M1 (no test of main.ts subcommands): fixed. `test/integration/main-entry.int.test.ts` spawns unknown command, `seed-demo`, serve-when-behind (exit 1 with the migrate hint), and migrate then serve with a passwordless URL.
- M2 (real `@fastify/static` not exercised): fixed. The plugin is imported normally and `app.test.ts` serves real temp-dir files; decisions.md corrected.
- L1 (bad URL body), L2 (health query timeout), L4 (`npm start` in AGENTS.md): fixed and tested (bad URL test; 4 s race timer). L3 (warning if serving as a non-`anson_app` user) was optional and is not done; acceptable.

## HIGH
None.

## MEDIUM
None.

## LOW

### L1. The `content-disposition` stub can be replaced by a Jest allowlist entry
`src/server/app.test.ts:15` and `test/integration/health.int.test.ts:11` both `jest.mock('content-disposition', ...)`. The package (v3.1.0, `"type": "module"`) is ESM-only, but `jest.config.mjs` is no longer owned by another task, so the right fix is to add it to the `transformIgnorePatterns` allowlist in `jest.config.mjs:17` (for example `(d3-[^/]+|internmap|delaunator|robust-predicates|cookie|content-disposition)`; same mechanism already used for `cookie`) and delete both stubs. The stub is duplicated, hides the real module from every test that imports `app.ts` (which loads `@fastify/static` on import), and the decisions.md entry ("config owned elsewhere") is now stale; update it after the change.

### L2. Client error logged at error level with a wrong status
For malformed JSON the log shows `{"level":50,...,"status":200,"errorName":"FastifyError","errorCode":"FST_ERR_CTP_INVALID_JSON_BODY","msg":"request error"}` followed by the real request line with status 400. A 4xx caused by the client is logged at error level, and the `status` on the error line is 200 because the reply status is not set yet in `onError`. No secret or body text is logged, so it is only noise. Fix in `src/server/logging.ts`: log 4xx errors at warn (or info) and take the status from `error.statusCode`.

### L3. `webRoot` is not checked at startup
`serve` passes `dist/web` unconditionally; if the web build is missing, `@fastify/static` fails inside `app.register`/`listen` with a plugin error rather than a clear message. Optional: check `dist/web/index.html` exists in `main.ts` and print `web build not found; run npm run build`.

## Checked and fine
Request id accept/generate/echo including error bodies; `internal` bodies carry only code and request id (also for thrown bugs, tested with a secret in the message and in the query string); every `ErrorCode` mapped via `httpStatusFor`; 413 and 400 JSON; health 200/503 (behind, missing table, unreachable DB, probe throws) and Host-independent; `serve` exits 1 with `database is behind; run the migrate service`; `seed-demo` and unknown command exit 1; SPA fallback limited to non-`/api` GET/HEAD; `serve` connects as `anson_app`; compose `migrate` command (`node dist/server/main.js migrate`) works against the built output; AGENTS.md and decisions.md updated.
