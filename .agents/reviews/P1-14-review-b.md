# P1-14 review B, round 2

Verdict: approved. HIGH 0, MEDIUM 0, LOW 2.

## Commands run (nothing else was running on the host)
- `npx jest --selectProjects integration`, 3 runs in a row: 8 suites / 100 tests passed each time (Jest time 15.6 s, 15.9 s, 15.9 s; wall about 23 s). `npm run check:test-leftovers` after each run: "No test leftovers."
- `npm run test:cov`: 28 suites passed, 355 tests passed (2 skipped), all files 97.69% lines (above 80%). Leftovers clean afterwards; `.anson-dev/` holds only the persistent `pg`; no postgres.exe process is running.
- `npm run lint`: clean. `npm run typecheck`: clean. Unit and web projects: 20 suites, 255 passed, 2 skipped.

## Round-1 MEDIUMs
- M1 (no DDL test): fixed. `grants.int.test.ts` "anson_app cannot change the schema" asserts no CREATE on the database or any schema, owns no relation, and 42501 on CREATE TABLE/SCHEMA/FUNCTION/VIEW/INDEX and on ALTER, DISABLE TRIGGER, CREATE TRIGGER and DROP for every table.
- M2 (no leftovers script): fixed. `scripts/check-test-leftovers.ts` (+ unit test, `check:test-leftovers` in package.json) checks dirs, postgres processes from harness dirs, and templates/clones on an external DATABASE_URL.
- M3 (integration not stable): fixed. Embedded test clusters use `relaxedDurability` (fsync, synchronous_commit, full_page_writes off); `drop()` only closes pools, one sweep drops clones. Three consecutive green runs, about 16 s each.
- M4 (shared role mutated): fixed. The `alter role ... superuser ...` test now runs in the private-cluster describe. Every shared-cluster `runMigrations` call uses `TEST_APP_PASSWORD`, and the runner serialises role changes with `withRoleLock`.

## Security checks
- Grants test reads the catalog (`pg_class` relkind r/p, all non-system schemas), so every table is covered. It checks DELETE, TRUNCATE, TRIGGER and REFERENCES by privilege and by running the statement (42501), UPDATE on append-only tables and `schema_migrations` at table and column level, and INSERT on `schema_migrations`. A golden-name guard requires the design 3.5 append-only tables to carry `forbid_update_delete()`.
- Sweeps: SQL `like 't\_%'` plus a regex `^t_[a-z0-9_]+$` (or exactly `anson_template`) before each `drop database ... with (force)`; the name is quoted. template0/template1/postgres cannot match. Embedded clusters are simply stopped and their dir removed (`assertInside(devRoot)`). External DATABASE_URL: it drops `t_*` and `anson_template` only, documented as "throwaway cluster" in decisions.md.
- `drop()` (closes pools, idempotent) versus `dropNow()` (closes, then drops, idempotent via shared promise): correct and tested in `test-db.int.test.ts` including double calls.

## Findings
### LOW
- L1. `test/support/global-teardown.ts:9` and `global-setup.ts:35` swallow sweep errors with `.catch(() => undefined)`. An external-cluster sweep failure is only visible later through `check:test-leftovers`. Fix: `console.warn` the error message (no URL).
- L2. An external DATABASE_URL pointing at a real database server would have any database named `t_*` dropped and the `anson_app` password reset. This is documented, but a one-line guard (for example refuse when the URL host is not loopback unless `ANSON_TEST_ALLOW_REMOTE=1`) would stop accidents. Optional.
