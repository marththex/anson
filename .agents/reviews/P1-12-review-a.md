# P1-12 review A (re-review): migration runner, roles, checksums

Reviewer A, independent. Scope: src/server/db/{migrate,roles,migrations-dir}.ts, migrations-dir.test.ts, test/integration/migrate.int.test.ts, scripts/embedded-pg.ts, scripts/check-sql-guard.test.ts, docs/decisions.md. docs/plan.json ignored as instructed.

## Verification run
- `npx jest test/integration/migrate`: 27/27 pass. `npx jest --selectProjects integration`: 3 suites, 44 tests pass.
- `npx jest scripts src/server/db`: 9 suites, 71 tests pass (includes the SQL guard tests).
- `npx eslint src test scripts`: clean. `npx prettier --check`: clean for the P1-12 files. `npm run typecheck`: clean. A transient typecheck error came from `test/integration/zz-probe.int.test.ts`, which is another reviewer's throwaway probe, not part of P1-12. It was gone on re-run.
- Privilege probe, re-run as `anson_app` (deleted afterwards, `git status` shows only P1-12 files):
  - DELETE and TRUNCATE on tables, views and `schema_migrations` are denied.
  - DROP, ALTER, CREATE INDEX/TRIGGER/FUNCTION, CREATE TABLE/SCHEMA in public, a FOREIGN KEY reference, CREATE ROLE, ALTER ROLE SUPERUSER, SET ROLE postgres, `pg_read_file` and COPY PROGRAM are all denied. Only TEMP tables are allowed.
  - A migration that grants `all` still leaves no DELETE or TRUNCATE.
  - `grant all ... to public` still leaves no DELETE or TRUNCATE.
- Failing-migration probe: 0001 applied with `grant all` on its table and on `schema_migrations`, then 0002 failed. Afterwards `anson_app` is denied DELETE/TRUNCATE on the 0001 table and denied INSERT/UPDATE on `schema_migrations`. This fixes M1. A modified-file abort path also returns the right message.
- Role reset probe: `alter role anson_app superuser inherit createrole` before a re-run is reset to all false (NOINHERIT kept).
- Default-privilege probe: a table with `grant select, insert` rejects UPDATE (this is the design's append-only pattern); a table with no grant rejects UPDATE; a table with an explicit `grant update` allows it. This fixes M2 and matches the orchestrator's deny-by-default decision.
- `Get-Process postgres` after all runs: 0 left.

## Prior findings
- M1 (enforce skipped on failure): fixed. `enforceAppPrivileges` now runs right after `schema_migrations` is created and again on every exit path, including a thrown error. Test "keeps anson_app unable to delete or write schema_migrations after a failed run" covers it.
- M2 (default UPDATE): fixed by deny-by-default. Test "gives a new table SELECT and INSERT only...".
- New in this round: cluster-wide role lock plus retry (an 8-database parallel test), attribute reset, PUBLIC revokes, SCRAM verifier (test asserts no plaintext stored and a login works), UTF-8 checks, BOM stripping, case-insensitive `.sql`, and symlink rejection. All behave as described, with no regressions.

## Acceptance criteria
All met: lock 727274, ensureRoles, schema_migrations, CRLF-normalised checksum, exact modified-file message, gap and out-of-order rejection, a transaction per file with rollback naming the file, summary line, concurrent waiter, restore password reset. No secrets in logs or errors (bound parameters, `redactError`, registered secret, SCRAM verifier in statement text).

## Findings

### HIGH
None.

### MEDIUM
None.

### LOW
- **L1. Stale decision entry.** The second P1-12 decisions entry still says default privileges grant `SELECT, INSERT, UPDATE`, that `enforceAppPrivileges` revokes only `DELETE, TRUNCATE`, and that append-only tables "must still REVOKE UPDATE". Later entries supersede it, but it now contradicts the code. Mark it superseded or edit it.
- **L2. `schema_migrations` still listed in P1-13.** The runner creates it (design 3.5 step 3), but design line 324 and the P1-13 text still list it as a 0001 table. A literal `CREATE TABLE schema_migrations` in 0001 will fail. The orchestrator should reword P1-13.
- **L3. SQL guard blanking is loose.** The `GRANT|REVOKE ... ON` blanking stops at `;` and refuses to cross `DELETE FROM`, but not `TRUNCATE`. `\bON\b` also matches `client.on(`. A `TRUNCATE` that sits after a word `grant` or `revoke` and before an `on`, with no semicolon between, would be missed. This is contrived and the guard is a lint, not a security boundary. Mirror the lookahead for `TRUNCATE` and require the `ON` to be followed by a SQL object keyword or a name.
- **L4. Migration session state is not isolated.** A file that issues its own `COMMIT`, `SET ROLE` or `SET search_path` is not detected, so one-transaction-per-file can break or session state can leak to later files. There is also no `lock_timeout`. Document it, or run `RESET ALL` between files. Privileges are re-enforced after every run, so the security impact is small.
- **L5. Non-ASCII passwords fall back to plaintext in `ALTER ROLE`.** `scramVerifier` returns undefined for non-ASCII or control characters, so the literal password appears in statement text, which server logs record on error. Secrets-file passwords are base64url ASCII, so this is theoretical. Documented in the code comment.

## Verdict
0 HIGH, 0 MEDIUM, 5 LOW: approved.
