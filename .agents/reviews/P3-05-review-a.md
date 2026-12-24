# P3-05 review A: provider HTTP client (proxy, CA, timeouts, retries, error codes)

Reviewer A (security tier, complex). Verdict: **not approved** (1 HIGH, 2 MEDIUM, 12 LOW).

Scope: `src/server/providers/{http,client,errors}.ts`, `http.test.ts`, `outbound-guard.test.ts`, `test/integration/provider-http.int.test.ts`, `test/support/{test-pki,local-network}.ts`, `.agents/notes/P3-05-decisions.md`. Seed files and `phase2-gate.*` ignored. No file in the repository was modified; probe scripts ran from the scratchpad.

## Test results

| Command | Result |
|---|---|
| `npm test -- src/server/providers` (run 1) | 3 suites, 112 tests passed, 2.3 s |
| `npm test -- src/server/providers` (run 2) | 3 suites, 112 tests passed, 2.3 s |
| provider-http int file, temp Jest config without DB globalSetup/teardown (kept `setupFilesAfterEnv`), run 1, `--detectOpenHandles` | 16 passed, 0.9 s, no open handle report |
| same, run 2 | 16 passed, 0.8 s |
| `eslint` and `prettier --check` on the 8 files | clean |
| `npm run typecheck` | clean |
| `npm run build` | OK (only the existing web chunk-size warning) |
| unit coverage of `http.ts`, `client.ts`, `errors.ts` | 90%, 93%, 100% lines |

I did not run `npm run verify` or any DB suite, as instructed.

## Findings

### HIGH

**H1. A key sent in a custom-named auth header is not registered with `redact`, so a provider that echoes it leaks it.**
`src/server/providers/client.ts:158-172` (the filter at 162).
`registerRequestSecrets` registers only the values of headers whose name is in `MASKED_HEADER_NAMES` (`authorization`, `x-api-key`, `api-key`, ...). Design 9.3 lets the admin choose any `auth_header` name, and `auth_scheme` empty sends the raw key. With `auth_header: "X-Auth-Token"` the key is not registered unless every caller also lists it in `ProviderRequest.secrets`. The module is fail-open here.

Reproduced with the fake server (probe, request header `x-auth-token: KEY-CUSTOM-HEADER-123456`, server answers 500 `echo key=KEY-CUSTOM-HEADER-123456 more`): the returned error has `bodyPrefix: {"error":{"message":"echo key=KEY-CUSTOM-HEADER-123456 more"...` unredacted. That string goes to the UI and to Test connection. REQ-PROV-10.2 ("errors never contain them") and the acceptance line "every message passes through `redact`" are not met for this configuration.

The P3-06 acceptance mentions a custom header name "such as `api-key`", which is on the list. Any other name leaks.

Fix: register the value of every request header except a short deny-list of known non-secret names (`content-type`, `accept`, `accept-encoding`, `content-length`, `user-agent`), and also register the part after the first space of each (the scheme split). Keep `secrets` as an extra. Add a test with `x-auth-token` and a raw key whose error body echoes it.

### MEDIUM

**M1. undici's default `headersTimeout` and `bodyTimeout` (300 s) override the configured `timeout_ms`, and their errors are retried.**
`src/server/providers/http.ts:115-129` (no `headersTimeout`/`bodyTimeout` set); classification at `errors.ts:185-190`.
The DB allows `timeout_ms` from 1000 to 3,600,000 (`migrations/0005_providers.sql:91`) and `max_retries` up to 10. undici's defaults are 300 s for both (`node_modules/undici/lib/dispatcher/client.js:262-263`). For a slow local reasoning model with `timeout_ms` of 600 s (non-streaming: no headers until the reply is done; streaming: a long quiet gap):
- the request dies at 300 s with `UND_ERR_HEADERS_TIMEOUT` or `UND_ERR_BODY_TIMEOUT`;
- the client does not see its own timeout fire, so this is not `provider_timeout`;
- `classifyNetworkFailure` treats it as a retryable network error, and the provider gets up to `max_retries + 1` identical 300 s attempts (up to 11 × 5 min with `max_retries` 10), which is what the "no retry storm" intent of the decision on timeouts was meant to prevent.

Reproduced: an `EnvHttpProxyAgent` with `headersTimeout: 100` against a hanging server gives `{"retryable":true, ... "Could not reach the provider (UND_ERR_HEADERS_TIMEOUT: Headers Timeout Error)"}`.

Fix: build the agent with `headersTimeout: 0` and `bodyTimeout: 0` (the client enforces `AbortSignal.timeout` and the idle timer itself), and map `UND_ERR_HEADERS_TIMEOUT`, `UND_ERR_BODY_TIMEOUT` and `UND_ERR_CONNECT_TIMEOUT` consistently to `provider_timeout` without retry, or at least do not retry the first two. Add a test that asserts the agent options (or a 0-timeout request against a delayed fake).

**M2. `test-pki.ts` produces an invalid certificate about once in 256 serials, so the integration test is flaky (about 1.5% of runs).**
`test/support/test-pki.ts:92-97` with `derInteger` at 38-41.
`randomSerial` clears the top bit of byte 0 but can leave it `0x00`. `derInteger` then emits a leading `0x00` followed by a byte below `0x80`, which is a non-minimal DER integer. `new X509Certificate(...)` rejects it (`error:0480006C:PEM routines::no start line`). Probability is 1/128 × 1/2 = 1/256 per serial; `createTestPki()` makes two serials and the int test calls it twice (four serials, about 1.5%).

Reproduced by mocking `Math.random` to return `0` then `16/256`: `createTestPki()` throws. A control with `0` then `0.5625` (0x90) works.

Fix: force a non-zero first byte, for example `bytes[0] = ((bytes[0] ?? 1) & 0x7f) | 0x40`, and use `crypto.randomBytes` instead of `Math.random`.

### LOW

**L1. A configuration error in a header value is retried and reported as "network error".** `errors.ts:185-190`, `client.ts:277`. A pasted key with a smart quote makes `fetch` throw a `TypeError` with no cause; it is classified retryable, `Could not reach the provider (network error)`, and retried `max_retries` times (probe: 3 attempts, delays 580 ms and 1167 ms). Treat a `TypeError` thrown synchronously by header or URL validation (no `cause`, no `code`) as non-retryable with a message such as "The request could not be built (check the key and header values)".

**L2. `ERR_SSL_*` is reported as an untrusted certificate.** `errors.ts:135`. `ERR_SSL_WRONG_VERSION_NUMBER` (an `https://` URL to a plain-HTTP port, a common Ollama mistake) gives "TLS certificate ... is not trusted ... Set ANSON_CA_BUNDLE" (probe). Non-retry is right, the advice is wrong. Split: certificate codes keep the CA hint; other TLS codes say "TLS handshake failed (CODE): check that the URL scheme matches the server".

**L3. A throwing `observe` hook makes `send` and `stream` reject.** `client.ts:224-226`, used at 241/252/256. Probe: `observer boom` rejected the promise instead of returning a `Result`. AGENTS.md says expected failures are `Result`. Wrap the hook call in try/catch.

**L4. Retry loop hardening.** `client.ts:234`. `Math.max(0, Math.floor(NaN))` is `NaN` and `attempt >= NaN` is always false, so a non-finite `maxRetries` retries forever. Clamp to a finite integer (for example `Number.isFinite(n) ? ... : 0`, upper bound 10). Also `Retry-After: 0` (parse gives 0, `client.ts:255`) retries with no pause at all; consider a floor such as the first backoff step.

**L5. Context-overflow detection misses several real messages and statuses.** `errors.ts:77` and `84-93`. Probe results (`provider_error` where `provider_context_overflow` is wanted):
- Gemini OpenAI-compat: "The input token count (N) exceeds the maximum number of tokens allowed (M)";
- LM Studio: "Context size has been exceeded." and "... when context overflows ...";
- a 500 with "prompt too long" (llama.cpp / older Ollama runner errors) because only 400, 413 and 422 are checked.

Caught correctly: OpenAI `context_length_exceeded` and "maximum context length", llama.cpp "exceeds the available context size", Ollama "prompt too long; exceeded max context length", vLLM "Input length (N) exceeds model's maximum context length", Anthropic "prompt is too long", Anthropic-compatible "input length and `max_tokens` exceed context limit", OpenAI Responses "exceeds the context window", Groq/OpenRouter "reduce the length". `max_tokens is too large` correctly stays `provider_error`. Add patterns `exceeds? the maximum number of tokens`, `context (?:size|length) has been exceeded`, `context overflows?`, `exceeded max context length`, and allow 500 when the body matches (the patterns are specific). Design 9.5 lists no wording, so this is not a spec violation; the run-time rules of REQ-PROV-12.3 cover silent truncation.

**L6. The outbound guard is a text scan with known gaps; one is a real bug in `stripComments`.** `outbound-guard.test.ts:29-60` (rules) and `63-90` (`stripComments`). Probes (`outboundViolations`):
- Not caught: `const g = globalThis.fetch; g(u)`, `const { fetch: f } = globalThis`, `globalThis['fetch'](u)`, `import(name)` with a non-literal, `import('node:' + 'http')`, `export { request } from 'node:https'`, `export * from 'node:http'`, `createRequire(...)('node:http')`, `import ... from 'node:child_process'` (spawning `curl`), `const g = fetch; g(u)`.
- Bug: a regex literal containing `//` (for example `/^https?:\/\//`) starts a "comment" in `stripComments`, so `const re = /^https?:\/\//; await fetch(u);` on one line gives no violation.
- False positives: `import { type Dispatcher } from 'undici'` is flagged; any `.fetch(` method (`repo.fetch(id)`) is flagged by the `fetch call` rule.
- Scope is right (all non-test `.ts`/`.tsx` under `src/server`, with a sanity count of more than 30 files and a check that every allow-list entry still has a violation, which is a good guard against a stale entry). It catches accidental additions, not deliberate evasion, and says so.

Fix before P3-30 builds on it: track regex literals or strip comments with the TypeScript scanner (`ts.createScanner`), add `child_process`, `export ... from`, `createRequire`, `globalThis.fetch` aliasing and non-literal `import(`/`require(` as flagged forms, and exempt `import { type X }`.

**L7. `cancel()` leaves the buffered first chunk readable.** `client.ts:428-432` and `453-457`. After `cancel()`, the next `read()` still returns `pending` (probe: a 194-byte chunk), then `null`. Set `pending = undefined` in `cancel()` so a cancelled stream ends at once; the test at `http.test.ts:464-467` only asserts `ok`.

**L8. Undocumented limits and no overall cap on a stream.** `client.ts:36-38`. `MAX_REPLY_BYTES` (32 MiB, `provider_bad_output`) and the 64 KiB error-body read are not in design 9.5 or in `P3-05-decisions.md` (AGENTS.md: record every assumption). Honouring `Retry-After` on 5xx (not only 429) is also unlisted. A streaming reply has no total size limit; each chunk resets the idle timer, so a runaway server can feed the parser without end. Add the decisions lines; the stream cap can wait for P3-08 or the run budget, but name it.

**L9. Small resource leaks on unusual paths.** (a) `client.ts:287-297`: a 3xx reply body is neither read nor cancelled, so the connection stays busy until GC; call `response.body?.cancel()`. (b) `client.ts:358-466`: `stream()` unregisters the request secrets only at `finish()`/`cancel()`, so a consumer that abandons a stream without reading to the end leaves its secrets in the registry for the process lifetime (over-redaction and a slow growth, not a leak). Document that the caller must `cancel()`, or tie the unregister to the request signal too.

**L10. Gaps in test coverage of the CA/proxy surface.** `proxyTls` (an `https://` proxy signed by a corporate CA, the "proxy TLS CA" case) is configured at `http.ts:126` but never exercised; the integration test only uses an `http://` proxy. `defaultSleep` (`client.ts:132-148`, including abort during the wait) is not covered by any test (unit coverage shows lines 132-148 uncovered). An unparseable certificate between `BEGIN` and `END` passes `loadCaCertificates` and fails only at the first TLS connect; validating each with `new X509Certificate(pem)` at load would fail early with the "could not be read" error. Note too that undici sends `https:` requests through `HTTP_PROXY` when `HTTPS_PROXY` is empty (`env-http-proxy-agent.js`, `kHttpsProxyAgent = kHttpProxyAgent`); that differs from curl and should be stated in the docs or the decisions file.

**L11. One timing-sensitive unit test.** `http.test.ts:413-424` uses 60 ms chunks against a 250 ms idle limit. Under a loaded CI runner a 190 ms scheduling stall causes a false timeout. Widen the limit to about 1 s with 100 ms chunks (the assertion is only that total time exceeds the limit).

**L12. Where the int test lives.** `test/integration/provider-http.int.test.ts` matches the plan's verify command (`npx jest test/integration/provider-http`), so I accept it where it is. It needs no database but pays for embedded Postgres plus the template build on every run, and it competes with other DB suites for the cluster. Suggest a `network` Jest project (no globalSetup) in a later task, keeping the same file name pattern so the plan's command still works.

## Answers to the review questions

1. **Security.**
   - Redaction is complete for `Authorization`, `Api-Key`, `X-Api-Key`, `Cookie`, `Proxy-Authorization` and the part after the scheme, but not for custom-named auth headers (H1) and extra-header values unless the caller passes `secrets` (same fix).
   - Proxy credentials: the whole proxy URL, the password and its decoded form are registered for the transport's life (tested with a 407 refusal). The base64 `Proxy-Authorization` value is not registered, but no undici error text carries it.
   - Keys in URL paths: URLs are never copied into errors (the invalid-URL message is fixed text), so a key in a path cannot reach an error.
   - Error causes: only `cause.message` and `code` are used; the thrown top-level message and the stack are dropped, and `ModelError` is a plain object with no stack.
   - Concurrency: the registry is reference-counted (`security/redact.ts`, `registerSecret`), so two concurrent requests with the same key cannot unregister each other; `done` is idempotent per registration. Errors are built (redacted) before `unregister` runs, including the stream `read()` path.
   - `observe` events hold attempt, outcome, status, code, durations only.
   - Redirects: `redirect: 'manual'` (`http.ts:169`), a 307 test asserts one request and no retry, and the error says to use the final URL. Verified.
   - TLS: `rejectUnauthorized` is never set anywhere (grep); failures are non-retried and name `ANSON_CA_BUNDLE` (the `ERR_SSL_*` wording is wrong, L2).
   - CA loading: `[...tls.rootCertificates, ...extra]` is correct for undici `connect.ca`, which replaces the defaults. An unreadable or certificate-less file returns `provider_error` (tested). The same list goes to `proxyTls`. undici merges `connect` into `requestTls` for tunnel targets (checked in `env-http-proxy-agent.js` and proven by the CONNECT test with the CA only in the bundle).
2. **Retry semantics.** Matches design 9.5 and the acceptance: network errors, 408, 429, 5xx retried; `Retry-After` seconds or HTTP date capped at 30 s and replacing the backoff; delay `min(500·2^n + jitter, 8000)` with n from 0 and jitter below 250 ms; `maxRetries` counts retries (`attempts` is retries + 1); other 4xx fail at once with a redacted prefix of at most 300 characters (redacted before cutting); no retry after the first stream chunk; `AbortSignal.timeout` per attempt for non-streaming; the idle timer is re-armed for each `read()`. The timer runs only while a `read()` waits, so a slow consumer cannot cause a false timeout, and a stalled server while the consumer is not reading is noticed at the next `read()` (acceptable; the connection is held until then or `cancel()`).
   - Timeouts not retried: REQ-PROV-11.1 lists "network errors, 408, 429, 5xx", 11.2 says a timeout "aborts the request, and the run gets `provider_timeout`". I agree with the decision. It is only inconsistent in that undici's own connect and headers timeouts are retried as network errors (M1).
3. **Error classification.** 401/403 map to `provider_auth`; overflow detection: see L5; oversize reply limit 32 MiB `provider_bad_output`, not in the design (L8).
4. **Guard.** See L6.
5. **Test infrastructure.** PKI DER is correct apart from the serial (M2). Validity is now − 1 day to now + 30 days, regenerated each run, so no expiry and tolerance for a 1-day skew. UTCTime is fine to 2049. Proxy and TLS front destroy tracked sockets on stop; `--detectOpenHandles` found nothing. Tests are fast (no real backoff sleeps; the injected `sleep` records delays).
6. **API fit.** P3-06 can build requests (headers map, body string, `bodyMentions`, `secrets`) and read `mentions` and `status` from the error for D4-L2. P3-07 and P3-08 get `headers` (content type) and `Uint8Array` chunks; the stream ends with `null` or a final error, as the parsers need. `observe` and `attempts` serve test connection. Using `security/redact.ts` instead of `providers/redact.ts` is fine (one copy). One naming note: design 9.1 calls `client.ts` the `ModelClient` (`complete`/`stream`); here it is the HTTP layer, so the adapters in P3-06 need their own `ModelClient` module and design 9.1 should be updated to match.
7. **Code quality.** Named exports only, no `any` (one `as ChunkReader` cast around the untyped fetch reader, justified), `Result` for expected failures (except L3), only Node 22-safe APIs (`AbortSignal.any`, `AbortSignal.timeout`, `tls.rootCertificates`), timers cleared and abort listeners removed.

## What to fix for approval

H1, M1, M2. The LOW items are safe to fold into later tasks, except L1/L2/L3/L7 which are one-line changes best done now.
