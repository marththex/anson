# P3-05 review B: provider HTTP client (proxy, CA, timeouts, retries, error codes)

Verdict: **not approved** (0 HIGH, 1 MEDIUM, 8 LOW). No file in the repository was modified. Probes ran from the session scratchpad (`exp1.ts` to `exp4.ts`, tsx against the real modules and local servers); the int file ran through a temp Jest config that drops globalSetup/globalTeardown. No `verify`, no DB suite. I formed the findings before reading review A, then compared (last section).

## Test results

| Command | Result |
|---|---|
| `npm test -- src/server/providers test/support/test-pki`, run 1 | 4 suites, 205 tests passed |
| same, run 2 | 4 suites, 205 tests passed |
| `test/integration/provider-http.int.test.ts`, temp config, `--detectOpenHandles`, run 1 | 18 passed, no open handles |
| same, run 2 | 18 passed, no open handles |
| `npm run lint` (eslint + prettier) | clean |
| `npm run typecheck` | clean |
| `npm run build` | ok (only the existing chunk-size warning) |

## Findings

### HIGH

None. No secret leak, TLS bypass or non-stopping abort found (see "Angles" below for what was probed).

### MEDIUM

**M1. A malformed proxy URL makes `createProviderTransport` throw, and leaves its proxy secrets registered.**
`src/server/providers/http.ts:158-160` (`registerProxySecrets(...)` then `new EnvHttpProxyAgent(options)`), reached by `createProviderTransportFromEnv` (171) and by anything that feeds `networkConfigFromConfig` (50). `src/server/config.ts:159-162` accepts any text for `HTTPS_PROXY`/`HTTP_PROXY`, so nothing upstream validates it.
Scenario (probe `exp1.ts`): `HTTPS_PROXY=proxy.corp:3128` (host:port without a scheme, a very common typo), `socks5://h:1080` or `http://` make undici throw synchronously (`Invalid URL protocol: the URL must start with http: or https:` / `Invalid URL`). The function is typed `Result<ProviderTransport, ModelError>` and every other configuration failure in the file (unreadable CA, bad certificate) returns `err(provider_error)`, but this one throws. A startup path or a "Test connection" call crashes (or becomes a bare 500) instead of showing "the proxy URL is not valid". Also, `registerProxySecrets` already ran, so the proxy URL and password stay registered in `redact` for the process lifetime (the unregister closures are dropped with the exception).
Fix: build the agent inside `try/catch`, return `err(modelError('provider_error', 'The proxy URL in HTTPS_PROXY/HTTP_PROXY is not valid: use http://host:port or https://host:port'))` (do not echo the value, it may hold a password), and call `registerProxySecrets` only after the agent was constructed (or call the unregister list in the catch). Add a unit test for `proxy.corp:3128`, `socks5://x:1`, and one asserting `redact` no longer masks the URL afterwards.

### LOW

**L1. `cancel()` while a `read()` is pending makes that read return a bogus `provider_error`, not the end.**
`client.ts:536-541` (`cancel`: `finish(); controller.abort()`) against the `catch` at `client.ts:529-534`. Probe `exp3.ts`: first read ok, second `read()` pending, `cancel()` 100 ms later gives `{"ok":false,"error":{"code":"provider_error","message":"Could not reach the provider (network error)"}}`. The docs at 78-81 say later reads return the end; the already-pending read gets an error that looks like a retryable connectivity failure. A caller abort via `request.signal` is handled correctly (returns `cancelled`); this only affects an adapter that calls `cancel()` itself (for example to stop on a terminal event while a read is in flight).
Fix: keep a `cancelledByCaller` flag set in `cancel()`; in the `read()` catch, if it is set return `ok(null)` (or the `cancelled()` error). Test: cancel during a pending read.

**L2. A proxy that refuses the tunnel (407, 403) gives a misleading message and is retried `max_retries` times.**
`errors.ts:247-252` (generic fallback). Probe `exp4.ts` (proxy answers `407` to CONNECT, `maxRetries: 4`): `Could not reach the provider (UND_ERR_ABORTED: Request was cancelled.)`, 5 CONNECTs, `attempts: 5`. "Cancelled" reads as if the user cancelled, a proxy-auth problem is exactly the corporate case REQ-PROV-08 serves, and no retry can fix a 407. The int test only asserts `provider_error` for this case (`provider-http.int.test.ts` "refuses the tunnel").
Fix: undici's tunnel error carries a message `Proxy response (407) !== 200 when HTTP Tunneling` in the cause chain on some versions; match `/proxy response \((\d+)\)/i` in the chain, and also treat `UND_ERR_ABORTED` that is not our own abort as a connection failure with a hint. For 407 return non-retryable "The proxy requires authentication: put user:password in HTTPS_PROXY"; for other refusals "The proxy refused the connection (HTTP N)". Verify what the real chain holds first (the probe shows only `UND_ERR_ABORTED`), and if the status is not recoverable, at least stop calling it "cancelled".

**L3. `networkConfigFromConfig` ignores lower-case proxy variables; `networkConfigFromEnv` honours them.**
`http.ts:50-61` versus `http.ts:34-45`; `config.ts:160-162` reads only `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`. A Docker or Linux host with `https_proxy=...` works on one path and not the other, depending on which one P3-06+ wires. Fix: have `config.ts` accept the lower-case names too (upper wins), or let `networkConfigFromConfig` fall back to `networkConfigFromEnv(env)` for fields the config lacks. Decide one entry point and document it.

**L4. Transport lifecycle: `close()` is not idempotent, and a request after `close()` is retried.**
`http.ts:163-166`. Probe `exp1.ts`: the second `close()` rejects `The client is destroyed`; `send` after close returns `Could not reach the provider (UND_ERR_DESTROYED: The client is destroyed)` after 3 attempts with backoff sleeps. During a shutdown a run in its retry sleep wakes up, retries into a destroyed agent for up to `max_retries` and holds the process. Nothing in `src/server` creates or owns a transport yet (only the guard test imports providers), and the network config is process-level, so one shared transport per process is the right shape and "rebuild on config change" means a restart (design 9.5: "file read at start"). That is fine, but make the contract explicit: (a) make `close()` idempotent (guard with a `closed` promise); (b) classify `UND_ERR_DESTROYED` / `UND_ERR_CLOSED` as non-retryable ("the server is shutting down"); (c) the task that wires it (P3-06 / `ModelClient`) should own `create`/`close` and abort in-flight runs before closing. Record (c) in decisions.

**L5. The cancelled error is a `provider_error` plus a flag, and drops the abort reason.**
`client.ts:163-165`, `errors.ts:35`. Every probe of caller abort (headers wait, TLS handshake that never completes, blackhole connect, `Retry-After` sleep, mid-stream) returned in 200 to 300 ms with `{code:'provider_error', message:'The request was cancelled', cancelled:true}`, `attempts` set, secrets released. Behaviour is right. The risk is downstream: any consumer that switches on `code` alone (retry-once for `provider_error`, "run failed" mapping) will treat a user cancel as a failure unless it knows the flag. The design's code list has no `cancelled`, so the flag is defensible; say so in the decisions file, and in the P3-06/P3-08/run-loop acceptance lines ("check `error.cancelled` first"). `signal.reason` is not preserved (a stop reason such as `budget` or `user` would help the run loop): optionally copy a short string reason into the error when `reason` is a string.

**L6. Message quality.**
- `client.ts:335`: `The provider did not answer within 120000 ms` gives raw milliseconds and no hint. Suggest `... within 120 s. Raise the timeout in the provider settings, or check that the model is loaded.` For the idle stream case say "stopped sending data for N s".
- `errors.ts:249-252`: `Could not reach the provider (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:11434)` repeats the code, shows the provider host and port (acceptable for the person who configured it, and it is not the URL, so no path or query key), and `UND_ERR_CONNECT_TIMEOUT` shows `(attempted address: 10.0.0.1:443, timeout: 10000ms)`. If these reach non-admin chat users, they expose internal addresses. Decide who sees `ModelError.message`; if members do, map the common codes (`ECONNREFUSED`, `ENOTFOUND`, `ETIMEDOUT`, connect timeout) to fixed plain sentences ("The model server refused the connection. Is it running?") and keep the detail for admin-only logs.
- Good: auth (`Provider rejected the credentials (HTTP 401)`), TLS (names `ANSON_CA_BUNDLE`), wrong scheme, invalid URL, unbuildable header, redirect and oversize messages are plain, actionable and leak no URL, header, stack or file path (the CA path appears only for an admin-set file).

**L7. Streaming edge cases the client passes through silently (carry to P3-08).**
`client.ts:488-490, 543`. Probe: a `200` with an empty body returns `ok` and the first `read()` is `null`; a `200` whose first chunk is `{"error":...}` is delivered as data. Neither is a client concern to decide, but P3-08's acceptance does not mention them. Add to P3-08: zero bytes on a 2xx is `provider_bad_output` (or a retryable premature close), and an `error` object at the start of an SSE or JSON body is a provider error. Gzip is fine: undici decompresses and the 32 MiB cap counts decoded bytes (probe: a 200 MiB gzip bomb of 0.2 MB compressed ends in 357 ms with `provider_bad_output`).

**L8. A blocked fetch port gives `network error: bad port`, retried.**
`errors.ts:247-252`. Probe `exp4.ts`: URL `http://127.0.0.1:1/v1` gives `Could not reach the provider (network error: bad port)`. fetch refuses its blocklist of ports (for example 6000, 10080, 6665 to 6669) with a `TypeError`; our code retries it (when `maxRetries>0`) and the text is unhelpful. Classify `TypeError` with message `bad port` as non-retryable: "fetch refuses port N (a browser-blocked port); use another port for the model server".

## Angles asked for

1. **Abort and cancellation.** Probed with a real server, caller abort at 200 to 300 ms each: waiting for headers (`send` and `stream`), TLS handshake that never answers, blackhole connect (10.255.255.1), `Retry-After: 30` sleep with the default sleep, mid-stream (read returns `cancelled` in 0 ms, server sees the response close at once). All return promptly, `cancelled:true`, no retry, and `redact` stops masking afterwards (secrets released). Timeout versus cancel ordering is right (a caller abort wins). Gaps: L1, L5. The abort listener registered after the first chunk misses an abort that lands between fetch resolution and registration (microseconds; the secrets then go on the first `read()` or at GC), not worth a finding.
2. **Concurrency.** 100 concurrent `send` calls on one transport: all ok, 105 connections opened (the agent has no per-origin cap, undici default is unlimited; if P3-06 does not limit concurrency per provider, set `connections` on the agent). `registerSecret` is reference counted and its unregister function is idempotent, so concurrent requests with the same key, a release during another's use and the `FinalizationRegistry` double call are safe (checked in `redact.ts:34-45` and by the post-run probe). One transport per process is right (L4).
3. **Streaming contract.** Backpressure works: with an idle consumer a server flooding 64 KiB chunks had written only 0.5 MB after 1.5 s. Gzip: see L7. Empty body and error-JSON: see L7. Idle timeout resets per chunk, and the first-byte wait is covered by the same timer (quiet stream: `provider_timeout` in 502 ms for a 500 ms limit).
4. **Retry budget.** Timeouts are not retried (decision, matches REQ-PROV-11.2), so the worst case needs every attempt to fail non-timeout and slowly. Realistic bound: each connect failure is capped by undici's 10 s connect timer, sleeps are at most 8 s (30 s with `Retry-After`), so 11 attempts finish in about 2 to 6 minutes, and the caller's abort stops it. The 11 h figure needs 59-minute 5xx replies repeated 11 times. Design 9.5 and REQ-PROV-11 ask for no total deadline; I judge none needed here. The run budget (a later task) is the right place for one.
5. **Error messages.** L2, L6, L8; the rest are good.
6. **Config surface.** Upper and lower case handled in `networkConfigFromEnv` (upper wins, empty counts as unset), not in `networkConfigFromConfig` (L3); a bad proxy URL throws (M1). CA: multiple certificates per file work (regex, each parsed with `X509Certificate`), a relative path is read against the process cwd, a Windows path works (the int test uses `mkdtemp` under `%TEMP%`), `DER` or `TRUSTED CERTIFICATE` files give a clear "no PEM certificate" error. `NODE_EXTRA_CA_CERTS` read by Node at startup plus our explicit list: the default store gets the certificate twice at most, harmless. Note an explicit `ca` replaces any `--use-system-ca`/`--use-openssl-ca` store; it applies only when a bundle is configured, which is the documented behaviour.
7. **Test PKI.** ECDSA P-256 only (no RSA code). DER lengths, minimal INTEGERs, OIDs, keyUsage bits (`keyCertSign` 0x04 with 2 unused bits, `digitalSignature` 0x80 with 7), BasicConstraints (CA critical, leaf empty), SAN (`dNSName` 0x82, `iPAddress` 0x87 with 4 and 16 bytes, `::1` correct) are right, and the generator self-verifies the chain. `UTCTime` is used for both dates: valid for 1950 to 2049 and the dates are now to now+30 days, so the 2050 GeneralizedTime rule is irrelevant (`derUtcTime` would be wrong only if a caller passed a date after 2049; add a one-line guard if the helper is ever reused). Keys exist only in memory; the temp dir with the CA files is removed in `afterAll`.
8. **Other.** The outbound guard allow-list names only `http.ts`, and `client.ts` goes through `providerFetch`, so REQ-SEC-07's "only place" holds today. Redirects are not followed, so the key cannot go to another host. The `AbortSignal.timeout` bound (1 s to 1 h) is enforced by migration 0005, so no `setTimeout` overflow.

## Carry-overs (not findings of this task)

- P3-06 already carries "digits-only header values of 12 or more characters are secrets" (`client.ts:190-195` still treats any digits-only value as trivial); keep it, and keep the adapter passing the key in `ProviderRequest.secrets`.
- Add the L7 text to P3-08 and the `error.cancelled` rule (L5) to P3-06/P3-08 and the run loop.

## Agreement with review A

Read after forming the above. A's three rounds (H1 custom header leak, M1 undici 300 s timers, M2 PKI serial flake, N1 to N4) are fixed in the code I ran, and I agree with A's verdict on those. A did not look at: the malformed proxy URL throw (M1 here), pending-read cancel (L1), proxy refusal message and retries (L2), the lower-case split between the two config entry points (L3), the lifecycle of `close()` (L4), the abort-reason semantics (L5), message wording for non-admin users (L6). A's L5/L7/L8-style items on empty bodies and stream caps overlap my L7 only in part. I disagree with nothing in A; the difference is scope: A approved on the HTTP layer's secrets and retry rules, I hold approval for M1 because a configuration mistake crashes instead of returning a `Result`, which is a cheap fix.

## What to fix for approval

M1 only (try/catch around the agent construction, register proxy secrets after it succeeds, tests). L1 to L5 and L8 are cheap and worth doing in the same round; L6 and L7 can go to the later tasks named above.
