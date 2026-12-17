# P1-13 re-review B (after fix round 1)

Scope: `migrations/0001_init.sql`, `test/integration/migration-0001.int.test.ts`, `test/support/integration-setup.ts`, `jest.config.mjs`, the P1-13 entries in `docs/decisions.md`.

## Verdict

0 HIGH, 0 MEDIUM, 3 LOW. Approved.

## Commands run (all foreground)

- `npx jest test/integration/migration-0001`: 31/31 pass.
- `npx jest scripts/check-sql-guard`: 5/5 pass.
- `npx jest --selectProjects integration`, three runs in a row: 75/75 pass each time, no embedded-pg timeout (the 30 s timeout now comes from `test/support/integration-setup.ts`).
- `prettier --check` (test, migrations, decisions.md, jest.config.mjs): clean. `tsc -p tsconfig.test.json --noEmit`: clean.
- Throwaway probe as `anson_app` on a freshly migrated embedded database (probe file deleted). `Get-Process postgres` afterwards: 0 processes. The probe's temp directory is removed by the harness; the 0001 test removes its fixture directory in `afterAll`.

## Previous findings

- **M1 (Anson identity bypass): fixed.** As `anson_app`, all of these now fail with 23001 "the Anson user cannot be changed": `kind -> human`, `role -> admin`, a password hash, `id` change, and a combined multi-column update. `human -> anson` fails 23001 "a user cannot become Anson". A second `kind='anson'` insert fails on `users_one_anson_key` (23505). `anson_app` cannot drop or disable `users_guard_anson` (must be owner), cannot replace `guard_anson_user()` (no CREATE on `public`), and cannot set `session_replication_role`.
- **L2 (plaintext password hash): fixed.** `users_password_hash_check` rejects `hunter2` (23514) and accepts an argon2id string.
- **L3 (session for Anson): fixed.** Sessions and password resets for the Anson user are rejected on insert and on update (repointing `user_id`) by `forbid_anson_login()`. Rows for a human are accepted.
- **L1 (hour truncation not enforced): still open as LOW.** The task says "by app", so it is not required.
- **L4: unchanged, LOW.** Free-text `audit_log` columns have no length bound; PUBLIC `TEMP` privilege remains.

## Remaining LOW findings

**L1. Session timestamps are not forced to the hour by the database.** `sessions.created_at`, `expires_at`, `idle_expires_at`, `revoked_at` and `users.last_seen_at` accept any `timestamptz` (now() inserts fine). A `CHECK (date_trunc('hour', col) = col)` would enforce the retro-anonymity decision; the design leaves it to the app.

**L5. The Anson row's `username` and `is_active` are still updatable.** As `anson_app`, renaming Anson's username succeeds, after which a human can register the username `anson` (verified). The decisions entry says the name "is reserved by the Anson row through the lower(username) index", which only holds while the row keeps its name. Adding `username` to the fields frozen in `guard_anson_user()` closes it. Deactivating Anson is harmless to security.

**L4. Minor (unchanged).** No length bounds on audit action, target type and target id strings; default PUBLIC `TEMP` privilege on the database.

## Other checks

- Tokens: only 32-byte hashes with unique indexes, expiry columns present. No plaintext password path remains. Audit log is append-only by grants and trigger, owner included. `anson_app` has no DELETE or TRUNCATE anywhere. No IP or user-agent columns (asserted). Case-insensitive username and email indexes tested.
- Tests added for the fixes: guard trigger (parameterised), human-to-Anson, Anson sessions and resets, Argon2id and 32-byte hash CHECKs, `board_role` without `board_id`. The test migrates a temp copy of 0001 only, so later migrations will not break its table, extension and grant assertions.
- The 28P01 reconnect retry is still in `connectApp` and the decisions.md entry describing it is still accurate. `docs/plan.json` now carries a follow-up acceptance item for removing it, so this is tracked elsewhere.
