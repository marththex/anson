# P1-13 re-review A (independent), after fix round 1

Verdict: 0 HIGH, 0 MEDIUM, 2 LOW. Approved.

## Verification run
- `npx jest test/integration/migration-0001`: 31/31 pass.
- `npx jest --selectProjects integration`, 3 consecutive foreground runs: 75/75 each. The `embedded-pg` 5000 ms flake did not recur.
- `npx eslint src test jest.config.mjs`: clean. `npm run typecheck`: clean. `jest scripts/check-sql-guard` (P1-10 scan of `migrations/`): 5/5. `prettier --check` on migrations, test, jest.config.mjs and docs/decisions.md: clean.
- `Get-Process postgres`: 0 left. `.anson-dev` holds only `pg`, so the `m0001-fixtures-*` temp dir is removed by afterAll.

## Previous findings
- **A-M1 (fixed):** the test copies only `0001_init.sql` into a temp dir under `.anson-dev` and migrates that. Table, extension and grant assertions no longer depend on later migrations. The DELETE/TRUNCATE text scan still reads the real file, which is right.
- **A-L1 (fixed):** `jest.config.mjs` drops `testTimeout` from the project entry and adds `setupFilesAfterEnv: test/support/integration-setup.ts`, which calls `jest.setTimeout(30_000)`. A setup file is the right mechanism, since Jest ignores `testTimeout` in a project entry. Confirmed by 3 clean runs.
- **A-L3 (fixed):** new tests cover the 32-byte hash CHECKs on sessions, invites and password_resets, the invite `board_role`-needs-`board_id` CHECK (and the unknown role), and the non-argon2id password rejection.
- **A-L4 (fixed, see reviewer B's M1):** `guard_anson_user` (BEFORE UPDATE on users, row level) freezes the Anson row's id, kind, role and password_hash, and refuses a human becoming Anson. It also blocks the owner role. `forbid_anson_login` (BEFORE INSERT OR UPDATE on sessions and password_resets) refuses rows for the Anson user. Both raise `restrict_violation` (23001), and tests cover id, kind, role and hash changes, human-to-Anson, and the Anson session and reset rows. Ordinary updates such as `last_seen_at` on the Anson row still work.
- **A-L2 (resolved by plan change):** the 28P01 retry stays in the test and is still listed in decisions.md, but the P1-14 acceptance criteria in `docs/plan.json` now say a single shared anson_app password source is used, the retry is removed and 3 integration runs pass. That settles it.

## New checks on the fixes
- `password_hash is null or like '$argon2id$%'`: matches the design (`@node-rs/argon2` Argon2id gives PHC strings starting with `$argon2id$`), `$` is not special in LIKE, and it does not block any later feature. Later tests must insert a PHC-shaped hash rather than a placeholder such as `'hash'`.
- The guard triggers use the invoker's privileges. `anson_app` has SELECT on users, so the `forbid_anson_login` lookup works (the test passes as `anson_app`).
- No new DELETE or TRUNCATE text, and no new grants.

## LOW
- L1. `guard_anson_user` freezes id, kind, role and password_hash but not `username`, `is_active` or `display_name` of the Anson row. `anson_app` could rename Anson, which frees the reserved username `anson` for a human, or deactivate it. This is a cosmetic or app-level concern, and the command layer must never expose it. Consider freezing username and is_active in a later migration.
- L2. The decisions entry that documents the 28P01 retry is still marked as the current behaviour. Whoever lands P1-14 should retire it along with the retry.
