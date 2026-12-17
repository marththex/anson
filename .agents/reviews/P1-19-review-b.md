# P1-19 review B

Verdict: approved (0 high, 0 medium, 3 low).

Verified by running:
- `npm run verify` exits 0: 45 suites, 753 passed, 2 skipped. New files are at 100% line coverage.
- `npx jest test/integration/setup` passes (27 tests, including the spawned `main.ts serve` test at LOG_LEVEL=warn).
- `npm run check:test-leftovers` reports no leftovers.
- A throwaway probe test (deleted) exercised malformed JSON, an array body, a null body, text/plain, form-encoded bodies (415), a missing body, extra fields, unicode usernames, short and long passwords, the reserved `anson` username, a non-string email, a full create-admin flow, `GET /api/auth/session` with the returned cookie and CSRF token, wizard PUT and GET variants, login with the new account, a replay after setup, and the audit and `instance_settings` rows. All matched design 5.2, 5.4 and 6.
- No postgres process or server process of mine is left running. The two `node.exe` processes in `tasklist` are service processes I did not start.

## Conformance checked
- API shapes and status codes match. GET status returns `{needsSetup}` and never the code. The 403 for a wrong, missing or non-string code uses one fixed body. Success is 201 with `{user, csrfToken, wizard}`, plus session cookies (`anson_sid`, with the stale `__Host-` cookie cleared). The new cookie and CSRF token work on `/api/auth/session`, and PUT needs the CSRF token. Malformed JSON is 400 and field errors are 422 with paths only. A replay after setup returns 404.
- The setup flow logs the admin in as design 5.3, 6 and REQ-ACC-02#3 say. Check, insert, audit row, wizard row and session are in one transaction under `pg_advisory_xact_lock`. Argon2 runs before the lock. Audit details hold only the user id.
- The log line is `Anson setup code: XXXX-XXXX (open /setup)\n`, written with `process.stdout.write` after `listen`. It matches the sed in `scripts/docker-smoke.sh:83` and the e2e regex in design 2.6. An old code stops working after a restart, and no code is made when a human exists. A half-done setup resumes after login (progress is stored in `instance_settings`, and the test reads it through a new app).
- `src/shared/wizard.ts` imports only zod. There is no `any`, exports are named, and the shared and server boundaries hold.
- The server-derived `step` is sound. Progress "resumes at the first unfinished step" is a pure function of `done` and `skipped`, so it cannot disagree with them. The client's `step` is accepted if it is a valid value and then ignored. A bogus `step` gives 422. For P1-24, the response of every PUT and GET is authoritative.

## Findings

### LOW-1 Rate limit counts every request, not only failed attempts
`src/server/api/setup.ts:96` (`routeLimit('setupAdmin')`), `src/server/security/rate-limit.ts:136` (the shared limiter counts all requests on the route).
AC and REQ-ACC-01#4 say "5 failed attempts". A person who mistypes the form five times (422) is locked out for 15 minutes even with the right code. After setup, the 6th request from one IP is 429 rather than 404 (REQ-ACC-01#6, "404 whatever code is sent"). This is recorded in decisions.md and tested, and the shared limiter cannot tell outcomes apart. Fix if wanted: count only 403 and 422 responses (an `onResponse` increment, or a decrement on 201 and 404). Otherwise, leave it and have P1-24 show the 429 `Retry-After` clearly.

### LOW-2 Lone surrogates pass validation and are stored altered
`src/server/api/setup.ts:28`. `displayName: "\ud800"` returns 201 and echoes `\ud800`, but PostgreSQL stores U+FFFD, so the response and the stored value differ. Fix: add a `well-formed` check (`!/[\ud800-\udfff]/.test(v.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))` or `String.prototype.isWellFormed`, Node 20+) to `noControl`. The same gap exists in the login schema from P1-18.

### LOW-3 One test asserts an implementation detail
`src/server/auth/setup-code.test.ts:65`. The "compares with timingSafeEqual on fixed-size digests" test mocks `node:crypto` and checks call arguments. The behavior tests above it (near misses, long input, clear) already cover correctness. Keep it or drop it, but do not add more tests like this one.

## Notes for later tasks
- The wizard `step` for Phase 1 stays `model` until the UI marks the unshipped steps (model, board, invite, project) as skipped or done. P1-24 must PUT these, or ignore `step` for steps that are not shown. The server cannot know which phase shipped. REQ-ACC-09#3 ("step 5 shows only when a model is connected") is also a UI concern, because the server will derive `project` once the earlier steps are settled.
- With `trustProxy` off, every Docker client shares the bridge IP. The 5 per 15 min limit is therefore global there. This matches the design but is worth a README line.
