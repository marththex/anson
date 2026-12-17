# P1-18 review A, round 2 (after fix round 1)

Verdict: 0 high, 0 medium, 2 low. Approved.

Verification run in the foreground: `npm run verify` exit 0 (42 suites, 715 passed, 2 skipped; lint, typecheck, coverage, build). `npx jest test/integration/auth` passes (36 tests). `npm run check:test-leftovers`: no leftovers (also after my probes). The probe file is deleted; no postgres or server process is left.

## Round 1 items

- M1 fixed. `failures.reserve()` (`src/server/api/auth.ts`, after the user lookup, before `verifyPassword`) counts the attempt in one synchronous step. The repo test fires 60 parallel wrong logins from distinct IPs and expects exactly 30 x 401, 30 x 429, 30 calls to verify and one `login_locked` row. My own probe with 200 parallel requests: 30 x 401, 170 x 429.
- L1 fixed. `login-failures.ts` keeps known users (100,000) and typed unknown names (10,000) in separate bounded maps; a unit test checks that names cannot evict a user counter.
- L2 fixed. Tests added for fixation, the planted cookie, and parallel lockout.
- L3 fixed. Login revokes the session the request carried in the same transaction as the new one (`revokeSessionIn`), and a planted cookie is never adopted.

## Reviewer B changes

1. NUL and control characters: a JSON body with a `\u0000` or control character in username or password gives 422 `validation_failed` (repo test) and the body never echoes the password. Raw control characters inside the JSON text are a malformed body, 400, as design 5.4 says. A lone surrogate and an emoji give an ordinary 401, not 500 (probed).
2. Global limit by IP, in `onRequest`, before CSRF and the session lookup. Probed with `trustProxy: ['172.30.77.10']` and a limit of 3:
   - Socket 9.9.9.9 sending a different `X-Forwarded-For` on each request: 401, 401, 401, 429, 429. The header is ignored from an untrusted peer, so rotating spoofed IPs does not help.
   - Via the trusted proxy address with one client: shared bucket, 429 on the fourth.
   - Via the proxy with a spoofed prefix `a.6.6.6, 7.7.7.7`: keyed on the right-most untrusted address (7.7.7.7), so the spoofed prefix is ignored.
   - Via the proxy with five distinct client addresses: all 401, separate buckets.
   - `main.ts` passes `config.trustProxy` (empty by default; Compose sets it to the Caddy address only); `app.ts` forwards it to Fastify. `docker/Caddyfile` uses plain `reverse_proxy`, and Caddy 2 replaces `X-Forwarded-For` from untrusted clients, so behind the bundled Caddy `request.ip` is the real client. Direct mode (Compose binds 127.0.0.1) has all requests from the gateway address, so it is one bucket, which is acceptable for a single-machine setup.
   - Requests refused by the Host rule come before the limiter and are not counted (documented in decisions).

## Findings

### L1 (LOW) Design text and an older decision are now stale
`docs/design.md` 5.3 still says "global 300/min per session or IP", but the code is IP only (recorded in `docs/decisions.md` as a deliberate change). An older P1-18 entry in `docs/decisions.md` still says the counter is "bounded to 10,000 keys" with key `user id or typed text`, and that the 30th failure is the last 401; the fix-round entry supersedes it. Fix: update design.md 5.3 and mark the older entry as superseded.

### L2 (LOW) A team behind one NAT shares 300 requests/min
With IP-only keying, all users behind one office address share the global bucket (SPA polling plus SSE reconnects can use it up). The Caddy setup does recover real client addresses, so only NAT'd groups are affected. Accepted by the coordinator; consider raising the global limit or exempting authenticated GETs later if it shows up in practice.
