# P1-18 review B, round 2 (re-review after fix round 1)

Verification: `npm run verify` passes (42 suites, 715 passed, 2 skipped, build ok). `npx jest --selectProjects integration` passes (11 suites, 201 tests). `npm run check:test-leftovers` is clean. A throwaway probe test (deleted afterwards) re-ran my concurrency and malformed-input probes. No process of mine is left running.

Totals: HIGH 0, MEDIUM 0, LOW 3.

## Previous MEDIUMs

- M1 (NUL byte gave 500): fixed. Probe: NUL and other control characters in the username (U+0000, U+001F, tab) and a NUL in the password give 422 `validation_failed`. A lone surrogate and a 1024-character wrong password give 401, 1025 characters gives 422. Tests: `test/integration/auth.int.test.ts` "invalid login input".
- M2 (anonymous flood never counted): fixed. Probe: 350 requests with an unknown cookie from one IP gave 300 x 401 and 50 x 429, and `/api/health` still answered 200 from that IP. The global limit is an `onRequest` hook registered right after the Host rule (`src/server/app.ts`, `src/server/security/rate-limit.ts`), before CSRF and the session lookup, so 401 and 403 count and a limited client costs no database read. `rate-limit.test.ts` covers the CSRF 403 count and that `csrfTokenFor` is not called once limited. Keying by IP only is a design change; `docs/design.md` 5.3 was amended to say "per client IP", which matches the code. The change to `security.int.test.ts` (limit 1 to 4) is sound: the test still checks that a 429 carries the REQ-SEC-02 headers, and the comment states the count correctly (Host rejection and health are not counted).
- M3 (lockout exceeded under concurrency): fixed. `reserve()` counts the attempt synchronously before the Argon2 check. Probe: 120 parallel wrong logins, half by username and half by email spelling, gave 30 x 401 and 90 x 429, and exactly one `login_locked` audit row. A test with 60 parallel attempts exists ("lockout under parallel attempts").

## Previous LOWs

- L1 (map flush): fixed. Known users (100,000) and unknown typed names (10,000) are in separate bounded maps.
- L2 (reuse for P1-19/20/21): fixed. `startSessionCookies(auth, request, reply, session)`, `revokeSessionIn(tx, ...)` and `revokeUserSessions(tx, userId, clock, exceptSessionId?)` exist and are tested ("revokeUserSessions").
- L3 (re-login leaves the old session live): fixed. Probe: 8 parallel re-logins with the same cookie all gave 200 and the old cookie then gave 401; there is a test ("signing in again").
- L4 (401 without `no-store`): fixed in the session hook.
- L5 (tests): fixed for the misnamed variable and the missing parallel, NUL and email-versus-username tests. The timing test keeps its generous tolerance (20 ms or 50 percent), which is acceptable.
- L6 (normalisation): recorded as a decision (passwords used as typed).

## Other probes

20 parallel logins gave 20 independent sessions. 5 parallel logouts plus 5 parallel reads of one session all answered 200 (they all loaded the session before the revoke), and the cookie is refused afterwards. A login with a body missing or with a `text/plain` type gives 422.

## LOW (new)

### L1. Stale decisions entries
`docs/decisions.md` still carries three older entries that contradict the current code:
- The P1-18 entry beginning "the 30-failures-per-hour counter is `auth/login-failures.ts` (in-memory ... bounded to 10,000 keys: expired first, then oldest)" describes the single map and the 30th failure answering 401 and "from the 31st attempt on" 429 via a check-then-record counter. It is superseded by the fix-round entry (`reserve`, two maps) but not marked as such.
- The P1-16 entry at line 155 says one `preHandler` hook applies the global limit (300/min per session or IP).
- The P1-16 fix-round entry at line 161 ("known gaps, accepted. The limiter runs in `preHandler`, so requests rejected earlier ... are not counted") is false for the global limit now.
Fix: append "(superseded by P1-18 fix round 1)" to those three entries, or reword the first sentence of each.

### L2. The global limit is now shared by everyone behind one IP
`src/server/security/rate-limit.ts` keyed by `ip`. Behind NAT or an unconfigured reverse proxy (`ANSON_TRUST_PROXY` empty, so every client shows as the proxy address) all users share 300 requests per minute, which an SPA that polls or reconnects SSE plus several users could reach. The coordinator accepted this; the only action is to make sure the Docker/Caddy docs (P1-xx, 17.3) say that `ANSON_TRUST_PROXY` must be set behind a proxy. No code change.

### L3. A successful login counts toward the reservation, then clears
`src/server/api/auth.ts` (`reserve` before verify, `clear` on success). Correct, but an attacker holding one valid account cannot affect other accounts, while a legitimate user who signs in while 29 attempts from an attacker are in flight can fail with 429 even with the right password. This is the lockout the design already accepts ("anyone can lock out a known username"); no change needed, listed so the docs mention it.

## Checked again and correct

Argon2id parameters, dummy-hash verification on every failure path, session timestamps and sliding (at most hourly write), hook order (Host, global IP limit, CSRF 403, session 401, named limits in preHandler), response shapes against design 5.4, audit rows (ids and counts only), Anson user excluded, route-table test, no `any`, no new dependencies.
