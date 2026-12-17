# P1-19 review A (first-run setup code, setup admin, wizard progress)

Verdict: approved. 0 high, 0 medium, 3 low.

## Verification run

- `npm run verify`: pass (lint, typecheck, 45 suites / 753 tests with coverage over the 80% threshold, build).
- `npx jest --selectProjects integration`: 12 suites, 228 tests, pass. `npx jest test/integration/setup test/integration/auth`: pass.
- `npm run check:test-leftovers`: "No test leftovers."
- Probe test (deleted afterwards), run through `buildApp` against the shared test cluster:
  - 10 parallel requests from ONE IP with a valid code and distinct usernames gave `201,404,404,404,404,429x5`, with exactly one human user. Four parallel requests from four IPs gave one 201 and three 404.
  - A malformed JSON body that contains the code returns 400 and the debug-level log stream never contains the code.
  - A garbage `anson_sid` / `__Host-anson_sid` cookie on the pre-session POST does not break setup (201).
  - Extra field `role`, a prototype-pollution key, `text/plain` and a form body are all refused without creating a user (404/415 after the admin existed). Username `Anson` gives 422, so the Anson row cannot be shadowed.
- Real built server (`dist/server/main.js`) against a throwaway embedded cluster under `.anson-dev` at `LOG_LEVEL=warn`:
  - It printed exactly `Anson setup code: G3ZM-NJ9W (open /setup)` on stdout and nothing else on stdout or stderr.
  - A wrong code gave 403. The lower-case code gave 201. A second request gave 404. The code appears in no other output file.
  - Restarting after the admin existed printed no code.
  - Cluster and server were stopped and `.anson-dev/p119review` removed; no postgres or server process is left.

## Checks against the brief

- Code format and entropy: 8 symbols from the Crockford alphabet via `crypto.randomInt(32)` (no modulo bias), shown `XXXX-XXXX` (`setup-code.ts:5-14`). The design keeps it in memory only, so there is no secrets-file or hash-at-rest storage. The compare is a SHA-256 of both sides with `timingSafeEqual` (`:51-53`). `toJSON` is redacted. `reveal()` is called only from `main.ts`.
- Printed by `printSetupCode` through a direct `process.stdout.write` after `listen` (`main.ts:92-93`), and only when no human user exists at start. After an admin exists, or after a restart, the old code is not valid. A restart makes a new code; `main.ts` makes none when a human exists.
- `GET /api/setup/status` returns only `{needsSetup}` with `no-store` (`setup.ts:93`).
- Order on POST: 404 once a human exists, then 403 for a wrong, missing or non-string code with one fixed body, then 422, then Argon2 outside the lock, then one transaction with `pg_advisory_xact_lock`, a re-check, the insert, the audit row, the wizard row and the session (`setup.ts:100-165`). The loser gets 404, as probed.
- The new user is `kind='human'`, `role='admin'`, with an argon2id hash (m=19456, t=2, p=1). The username is trimmed, lower-cased and matched against `[a-z0-9._-]{3,32}`. The email is optional, with `''` stored as NULL. The password is not trimmed and is checked at 10 to 128 by `hashPassword`.
- The audit row `setup.admin_created` holds only `{userId}`, with the new admin as actor, in the same transaction.
- Wizard GET and PUT are not marked public, so the session hook gives 401 with no session. A non-admin gets 403. PUT needs CSRF. State is normalised on read and write; `step` is derived by the server.
- The route-table assertions in `auth.int.test.ts` now include `POST /api/setup/admin` and `PUT /api/setup/wizard` in the unsafe set, and `/api/setup/admin` in the pre-session set. They pass against the real route table.

## Findings

### LOW-1 The setup rate limit counts every request that reaches the route
`src/server/api/setup.ts:98` (`routeLimit('setupAdmin')`, applied in `rate-limit.ts` preHandler).
A correct-code request that fails field validation (422), or a request after the admin exists (404), uses one of the 5 slots. The 6th request is 429 even with the right code, and after an admin exists it is 429 instead of the 404 that REQ-ACC-01#6 says for "whatever code is sent". Design 5.3 states "5 per 15 min per IP" and 6 says "wrong attempts are counted", so this is defensible and the decision is recorded and tested. Optional fix: do not count 422 responses or requests that find an existing admin (check `humanExists` before the limiter, or give the limiter a "failed only" mode).

### LOW-2 `matches()` ignores everything after the 64th input character
`src/server/auth/setup-code.ts:51`. `canonical(input.slice(0, 64))` runs before hyphens and spaces are removed, so `"K7QM3X9D" + 56 spaces + "junk"` matches. It gives no advantage to someone who does not know the code. Fix: reject when `input.length > 64` instead of slicing, or slice after `canonical`.

### LOW-3 A 422 reveals that the code was right
`src/server/api/setup.ts:107-119`. Because the code is checked before the field checks, a 422 (not 403) confirms a correct guess. This follows the decided order (code first so wrong callers learn nothing about validation) and the per-IP limit bounds guessing (40-bit code, 5 tries per 15 min). No change required; noted so the reasoning is on record.

No high or medium findings. No `any`, no `import.meta`, named exports only, and the decisions in `docs/decisions.md` match the code.
