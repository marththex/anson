# P1-12 re-review B (security, concurrency, failure modes)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 7.

## Verification run
- `npx jest --selectProjects integration`: 3 suites, 44 tests pass. `npx jest scripts src/server/db`: 9 suites, 71 tests pass.
- `npx eslint src test scripts`, `npm run typecheck` and Prettier: clean.
- Throwaway probes (deleted along with their temp dirs). `Get-Process postgres` = 0 afterwards.

## Previous findings, re-checked

- M1 (role race across databases): FIXED. 8 databases migrated in parallel, 6 rounds on an existing role: 0 failures out of 48 (before: about 50%). 4 more rounds started with the role dropped, so each round created it fresh under contention: 32/32 ok. `withRoleLock` takes key 727275 on the `postgres` database, which is distinct from 727274. Retry covers XX000, 42710, 40001 and 40P01. The repo test "migrates 8 databases ... in parallel" covers it.
- M2 (default UPDATE): FIXED. Defaults are now SELECT and INSERT only, with `revoke update, delete, truncate` run first to drop older default ACLs. Probe: a new table `c` gave s=true, i=true, u=false, d=false.
- M3 (role normalisation): FIXED. `anson_app` was set to SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS INHERIT. After one run it had every one of those off, `rolinherit` false, and `rolcanlogin` true.
- L1 (plaintext in statement text): FIXED. The stored `rolpassword` starts `SCRAM-SHA-256$4096:`, and the ALTER statement carries only the verifier. See the SCRAM check below.
- L2 (PUBLIC DELETE/TRUNCATE): FIXED. With `grant all on pub to public`, `has_table_privilege('anson_app','pub','DELETE')` and `'TRUNCATE'` are now false. TRIGGER and REFERENCES are stripped too.
- L3 (failed run leaves tables writable): FIXED. Enforcement runs right after `schema_migrations` is created, before the migrations, and again after, including after a failure. After a failing 0002: `schema_migrations` INSERT and UPDATE false, DELETE on `a` false even though 0001 had `grant all on a to anson_app`.
- L5 (case) and L6 (BOM): fixed in `migrations-dir.ts` (case-insensitive `.sql`, BOM stripped before execution and hashing).

## SCRAM verifier
Matches the PostgreSQL docs format `SCRAM-SHA-256$<iter>:<salt b64>$<StoredKey b64>:<ServerKey b64>`:
- SaltedPassword is PBKDF2-HMAC-SHA256 over the raw salt, 4096 iterations (the server default), 32 bytes.
- ClientKey = HMAC(SaltedPassword, "Client Key"), StoredKey = SHA-256(ClientKey).
- ServerKey = HMAC(SaltedPassword, "Server Key").
- The salt is 16 random bytes, 24 base64 characters, the same length as the server's own verifier.

Probes: a role created directly with a verifier from `scramVerifier` for a password with space, quotes and a backslash logged in; `anson_app` logs in after migrate with the right password and is rejected with a wrong one. The server accepts the verifier unchanged regardless of `password_encryption`. The verifier is re-salted on every run, which is harmless.

## Remaining LOW

1. A password with non-printable-ASCII characters falls back to a plaintext `ALTER ROLE ... PASSWORD %L` (`scramVerifier` returns undefined). A failing ALTER would then log it. The secrets-file value is generated ASCII, so this is theoretical. A rejection or a documented note would be cleaner.
2. `withRoleLock` is fail-open. If the `postgres` database is unreachable (a managed instance without it, or no CONNECT), the lock is silently skipped and only the retry protects against races. That is acceptable, but log a debug line.
3. Decisions log: the first two P1-12 entries still say defaults are `SELECT, INSERT, UPDATE`, ALTER with plain `%L`, and enforcement "after the migrations". Later entries supersede them, but there is no entry for the 727275 role lock, the SCRAM verifier, the per-run attribute reset or enforcement on failure.
4. A migration file with its own `COMMIT` still breaks atomicity (probe from round 1: partial table, no row, re-run stuck). Document it.
5. Messages still carry a raw `error:` prefix (`migration 0002_b.sql failed: error: division by zero`).
6. PUBLIC keeps TEMP on the database and UPDATE if a migration grants `all` to PUBLIC (probe `pubupd` true), and `pg_advisory_lock` wait has no timeout.
7. SQL guard: `PRIVILEGE_STATEMENT` blanks up to the next `ON` across lines without `;`, and only refuses to cross `DELETE FROM`, not `TRUNCATE`. A contrived `revoke ... truncate t ... on` span could hide a TRUNCATE. The tests only cover the `;` and `DELETE FROM` cases.

## Acceptance criteria
All met (lock 727274, roles, checksum with CRLF normalised, error texts, one transaction per file, summary line, temp-dir tests, concurrent runner, restore password reset). The extra scope (UTF-8 refusal, `scripts/embedded-pg.ts` initdb flags, guard change) is covered by tests and consistent.
