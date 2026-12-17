# P1-16 review A, round 2 (re-review after fix round 1)

Verification: `npm run verify` exit 0 (37 suites, 597 passed, 2 skipped, build ok; integration project included); `npm run check:test-leftovers` clean; no postgres or server process left; scratch probe script deleted.

## Previous findings
- H1 (encoded `/api` prefix bypass): FIXED. The hook no longer looks at the URL. Probed with a session cookie and no token: `/%61pi/x`, `/api/%78`, `/API/x`, `//api/x`, `/api/./x`, `/api/../api/x`, `/api/x/`, `/api/x%2f`, `/api//x`, `/api/x;a`, `/api%2fx`, unmatched `/nope` and `/a/b/c`, all POST: 403. PUT, PATCH, DELETE: 403. `/%61pi/auth/login`, `/api/auth/%6cogin`, `/api/./auth/login` without Origin: 403. Wrong token 403, right token 200. Encoded-path tests added in `csrf.test.ts` and the integration test.
- M1 (headers missing on 403): FIXED. Host-rule 403, CSRF 403, 404 and framework 400 (`/%`) all carry CSP and X-Frame-Options.
- M2 (named limits untested): FIXED. Table test covers every `LimitName` including `transcribe` and `tokenUse`; the 11th login attempt over one IP+username returned 429 in my probe.

## New angles on the route-config exemption (all pass)
- Config is set only at route registration, never by the client. It is honoured only when method and route pattern are both in `PRE_SESSION_ENDPOINTS`: a POST route `/api/evil` carrying `PRE_SESSION_CONFIG` with a session cookie and no token is still 403.
- A pre-session endpoint reached with a session cookie still needs a same-origin Origin or Referer: no Origin 403, evil Origin 403, good Origin 200 (as designed, no token).
- OPTIONS is exempt but has no handler (404); no CORS headers.

## HIGH
None.

## MEDIUM
None.

## LOW
- L1 (carried over, now more important for P1-18). `csrf.ts`: `csrfTokenFor` is optional and "no session" returns without a check, so (a) a missing `csrfTokenFor` disables the token check, and (b) a pre-session route registered without `PRE_SESSION_CONFIG` and called without a session skips the Origin check entirely (fail open). The tests register the four routes themselves, so nothing yet proves the real P1-18 routes carry the config. P1-18 must wire `csrfTokenFor` and `PRE_SESSION_CONFIG` and add an integration test that walks the real route table (`app.printRoutes`/`onRoute`) and asserts each of the four has the config and each other unsafe route does not.
- L2. `origin.ts:69-70`: an Origin ending in `?` or `#` (`http://localhost:3000?`) is accepted because `URL` reports empty search/hash. Browsers never send it. Compare the string with `given.origin` to tighten.
- L3. The rate limiter runs in `preHandler`, so requests rejected earlier (malformed JSON, 415, oversized body) are not counted. Not a password-guessing path; note in decisions.md.
- L4. `cookies.ts:41`: a plain `anson_sid` cookie is accepted on a Secure instance when no `__Host-` cookie exists (matches REQ-ACC-03#3 "reads both names"). P1-18 should decide whether to ignore it when the request is Secure.
- L5. `ANSON_ALLOWED_HOSTS` entries with a port never match; consider stripping or rejecting a port in `config.ts`.
