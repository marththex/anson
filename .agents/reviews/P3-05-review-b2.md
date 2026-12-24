# P3-05 review B, round 2

Verdict: **approved** (0 HIGH, 0 MEDIUM, 4 LOW: 1 new, 3 carried). No repository file was modified; probes ran from the scratchpad (`exp1` to `exp5`).

## Test results

| Command | Result |
|---|---|
| `npm test -- src/server/providers test/support/test-pki`, run 1 | 4 suites, 220 tests passed |
| same, run 2 | 4 suites, 220 tests passed |
| int file, temp config without DB globalSetup, `--detectOpenHandles`, run 1 | 21 passed, no open handles |
| same, run 2 | 21 passed, no open handles |
| `npx jest src/server/config` (L3 consumer check) | 21 passed |
| `npm run lint`, `npm run typecheck`, `npm run build` | clean |

No `verify`, no DB suite.

## Fixes checked

- **M1 fixed.** `http.ts:175-218`. Probes: `proxy.corp:3128`, `localhost:3128`, `user:pw@proxy:3128`, `socks5://x:1`, `http://` all return `err(provider_error)` "The proxy URL is not valid (HTTPS_PROXY): use http://host:port or https://host:port." The value is not echoed and nothing stays registered in `redact` after a failed build. A valid proxy with a password is masked while the transport is open and unmasked after `close()`.
- **L1 fixed.** Pending `read()` plus `cancel()` now returns `ok(null)` (was a bogus `provider_error`). Caller-abort paths unchanged: headers wait, handshake, connect, `Retry-After` sleep and mid-stream all still end in 200 to 300 ms with `cancelled:true`.
- **L2 fixed.** A proxy answering 407 to CONNECT gives "The proxy requires authentication (HTTP 407): check the credentials in HTTPS_PROXY…", 1 CONNECT, `attempts: 1` (was 5 retries and "cancelled"). The int file covers 407, 403 and 502.
- **L3 fixed, no consumer broken.** Lower-case now wins, which is what undici does (`env-http-proxy-agent.js:44,51,160`: `http_proxy ?? HTTP_PROXY`, `no_proxy ?? NO_PROXY`), so our explicit strings and undici's own rule no longer disagree. `networkConfigFromConfig` takes the proxy values from `networkConfigFromEnv(env)` first and uses the parsed config only for what the env lacks. `config.ts` is unchanged and its only users of these fields are `http.ts` and `config.test.ts` (21 tests pass). Behaviour change to note: if both `HTTPS_PROXY` and `https_proxy` are set to different values, the lower-case one now wins on both entry points; that is the curl/undici convention.
- **L4 fixed.** Second `close()` resolves; a `send` after close gives "The HTTP client is closed (the server is shutting down)" with `attempts: 1`.
- **L6 fixed (timeouts).** "The provider did not answer within 500 ms (the provider's timeout setting)." and human-unit formatting. Host exposure carried (below).
- **L8 fixed.** `127.0.0.1:1` now gives the non-retryable "This port is blocked by the HTTP client" message.

## Robustness of the proxy-refusal parsing

The text `Proxy response (407) !== 200 when HTTP Tunneling` lives on a `RequestAbortedError` (`UND_ERR_ABORTED`) two levels down the cause chain (`TypeError: fetch failed` > `DOMException "Request was cancelled."` > `RequestAbortedError`), from `undici/lib/dispatcher/proxy-agent.js:202`. The classifier walks the chain, so the position does not matter, and undici is pinned (`^7.30.5`, installed 7.30.5) with an int test per status, so an upgrade that rewords it fails a test rather than silently regressing.

**LOW N1. There is no fallback if the wording changes.** Probe: the same chain without the "Proxy response (N)" text gives `retryable: true`, "Could not reach the provider (UND_ERR_ABORTED: Request was cancelled.)", the old misleading behaviour with retries. `errors.ts` (after the `proxyRefusal` branch): treat `UND_ERR_ABORTED` in the chain, when the caller's signal did not abort (the client already checks that first, `client.ts` `failureFor`), as non-retryable with the generic "The proxy or the connection refused the request: check HTTPS_PROXY, HTTP_PROXY and NO_PROXY" text. One unit case with the text removed.

## Carried (agreed, not blocking)

- L5 cancelled error is `provider_error` plus `cancelled:true`, reason dropped: P3-06/P3-08 and the run loop must check `error.cancelled` first.
- L7 empty 2xx body and `{"error":…}` in a 200: P3-08.
- L6 provider host and port in network messages if non-admins can see them: P3-20 / P3-27.

## Overall

All coder-claimed fixes verified by probe and by test; no regressions found (unit, int, config, lint, typecheck, build all green, twice where asked). Approve.
