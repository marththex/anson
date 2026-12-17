# P1-14 review A, round 2 (integration harness)

Verdict: approved. 0 HIGH, 0 MEDIUM, 3 LOW.

## What I ran (machine otherwise idle)
- `npx jest --selectProjects integration`, embedded Postgres, 3 runs in a row: 8 suites / 100 tests passed each time. Jest time 15.9 s, 15.8 s, 15.6 s (about 23 s wall). `npm run check:test-leftovers` after each run: "No test leftovers."
- External path: started `dev:db`, ran the integration project twice with `DATABASE_URL` pointing at it: 100/100 passed (17.5 s, 18.5 s), leftovers check with `DATABASE_URL` clean (no `anson_template`, no `t_*`). Then stopped it with `pg_ctl stop -m fast` and killed the tsx parents; no postgres process remains.
- Dev cluster durability unchanged: `pg_settings` on `dev:db` shows fsync, synchronous_commit and full_page_writes all `on`. `scripts/dev-db.ts` calls `startEmbeddedPg({ persistent: true })` with no `relaxedDurability`; only `test/support/global-setup.ts` and `scripts/scratch-pg.ts` set it.
- `npm run lint`: clean. `npm run typecheck`: clean. Unit project: 20 suites, 255 passed, 2 skipped. `npm run test:cov`: 28 suites, 355 passed, 97.69% lines (threshold 80%).

## Round 1 MEDIUMs
- A-M1 / B-M3 (drops exceed 30 s, intermittent failures, leaks): fixed. Test clusters run with fsync, synchronous_commit and full_page_writes off. `drop()` now only closes pools; one sweep in global setup (crash leftovers) and teardown (external cluster) drops `t_*`; `dropNow()` exists for the one test that checks dropping. 3 of 3 runs and 2 of 2 external runs were green; the former intermittent timeouts did not recur.
- A-M2 / B-M4 (ALTER ROLE superuser on the shared cluster): fixed. `grep -i "alter role"` shows the superuser-attribute test (`migrate.int.test.ts:581`) and the password changes now live in the "private cluster" describe, which starts `scripts/scratch-pg.ts`. No other test file alters the role. The only shared-cluster role statement left is the migration runner's own idempotent reset, which writes the same password and plain attributes.
- A-M3 / B-M2 (no leftovers check): fixed. `scripts/check-test-leftovers.ts` plus `npm run check:test-leftovers` checks `pg-test-*`, `pg-itest-*` and fixture dirs, postgres processes running from them, and (with `DATABASE_URL`) `anson_template` and `t_*`. It has unit tests (`scripts/check-test-leftovers.test.ts`) and was exercised after every run above.
- B-M1 (no DDL test): fixed. `grants.int.test.ts` has a "no DDL" describe: no CREATE on database or schemas, owns no relation, 42501 on CREATE TABLE/SCHEMA/FUNCTION/VIEW/INDEX, and 42501 on ALTER, DISABLE TRIGGER, CREATE TRIGGER and DROP for every table.
- Round 1 LOWs also addressed: sequential `createTestDb` in `test-db.int` (L1), column-level UPDATE check and any-schema coverage (B-L1), design-3.5 append-only name guard (B-L2), external cluster must be throwaway (decisions.md), `devRoot()` used for fixture dirs (A-L3).

## Remaining findings
- LOW L1. `test/support/db.ts` `drop()` only closes pools, while the acceptance text says `createTestDb()` returns `drop()` (dropping the database). The change is recorded in docs/decisions.md and `dropNow()` provides the real drop, so it is deliberate; consider naming the pool-closing method `close()` and keeping `drop()` as the real drop in a later cleanup. Fix: rename only if wanted; no behavior change required.
- LOW L2. On an external cluster, a parallel second run against the same cluster has its `t_*` databases dropped by the other run's setup sweep (`test/support/global-setup.ts:36`, `test/support/sweep.ts`). Documented in decisions.md as unsupported; no code change needed, optionally restrict the setup sweep to databases older than the run start.
- LOW L3. AGENTS.md (Testing rules / Commands) does not mention `createTestDb()`, `test/support/db-constants.ts` or `npm run check:test-leftovers`. Add one line each when the orchestrator next edits AGENTS.md.
