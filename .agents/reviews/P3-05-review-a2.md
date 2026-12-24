# P3-05 review A, round 2

Verdict: **not approved** (0 HIGH, 1 MEDIUM, 4 LOW). H1, M1 and M2 and L1-L11 are fixed as the coder says. The "overflow at any status" change introduced one new MEDIUM, N1. No file was modified; probes ran from the scratchpad.

## Test results

| Command | Result |
|---|---|
| `npm test -- src/server/providers test/support/test-pki`, run 1 | 4 suites, 185 tests passed (3.7 s) |
| same, run 2 | 4 suites, 185 tests passed (3.6 s) |
| provider-http int file, temp config without DB globalSetup, `--detectOpenHandles`, run 1 | 18 passed (0.9 s), no open handle report |
| same, run 2 | 18 passed (0.8 s) |
| 3 more loops of `http.test` + `test-pki` and the int file | 109/109 and 18/18 every time |
| `eslint`, `prettier --check` on the 9 files | clean |
| `npm run typecheck`, `npm run build` | clean, built |

No `npm run verify` and no DB suite was run.

## Verification of the round-1 findings (probes re-run)

- **H1 fixed.** `x-auth-token: KEY-CUSTOM-HEADER-123456` with a server echoing it: `bodyPrefix` now shows `echo key=[redacted] more`. A `Token <key>` value in `x-foo` is also masked (the part after the space). `client.ts:172-197`.
- **M1 fixed.** `buildAgentOptions` sets `headersTimeout: 0` and `bodyTimeout: 0` (`http.ts:135-136`); `UND_ERR_HEADERS_TIMEOUT` and `UND_ERR_BODY_TIMEOUT` give `provider_timeout`, not retried (`errors.ts:150, 201-210`). The 300 s undici timers can no longer pre-empt `timeout_ms`. I could not run a 300 s request; the evidence is the options and the unit tests. `UND_ERR_CONNECT_TIMEOUT` staying a retryable `provider_error` is the right call: undici's connect timer is 10 s and means the host is unreachable (like ECONNREFUSED), not a slow model. After the retries are used the user sees "Could not reach the provider (UND_ERR_CONNECT_TIMEOUT...)", which is accurate.
- **M2 fixed.** `randomSerial` uses `randomBytes` with the first byte in 0x40-0x7f (`test-pki.ts:92-96`), `derInteger` is minimal. With `Math.random` mocked to the old failing values nothing breaks (0 failures); 300 real `createTestPki()` calls gave 0 failures; the new `test-pki.test.ts` covers 5000 serials and 200 PKIs. Validity is a day back to 30 days ahead.
- **L1** `fetch` header `TypeError` now gives "The request could not be built ..." with 1 attempt (probe). **L2** `ERR_SSL_WRONG_VERSION_NUMBER` gives the scheme-mismatch message, not retried. **L3** a throwing `observe` no longer rejects (probe with an observer that throws on every event). **L4** `maxRetries` is clamped to 0-10 (NaN gives 0) and a delay below 100 ms is raised. **L7** `cancel()` clears `pending`. **L8** the 32 MiB cap is a running total for streams (`client.ts:457-505`) and the limits are in the decisions file. **L9** 3xx body cancelled; secrets released on end, cancel, abort and via `FinalizationRegistry` (the registered held value is the `unregister` closure, which does not reference the stream, so collection works). **L10** https-proxy, malformed-PEM and `defaultSleep` tests exist (18 int tests, up from 16). **L11** the idle test now uses 1 s with 40 ms chunks and passed in every loop.
- **L5/L6** see N1 and the guard review below.

## New findings

### MEDIUM

**N1. Overflow detection at any status turns rate limits into non-retried "context overflow", which breaks the 429 and 5xx retry rule.**
`errors.ts:105-107` (`status >= 400`), `errors.ts:86-87` (`too large`) and `87` (`too many tokens`), and `client.ts:343` (`retryable = isRetryableStatus(status) && code !== 'provider_context_overflow'`).
Before the change only 400, 413 and 422 could be overflow, so 408, 429 and 5xx always followed REQ-PROV-11.1. Now any pattern hit on a 429 or 5xx cancels the retry and reports an overflow (which chat answers with a context notice and truncation). Probe results (`classifyHttpError`):
- `429 "too many tokens in the current window"` gives `provider_context_overflow`;
- `400 "Rate limit reached: too many tokens per minute"` gives `provider_context_overflow` (this one was already wrong in round 1);
- `502 "upstream: too many tokens per minute rate limit"` gives `provider_context_overflow`;
- `500 "Request too large for model: input is too long for TPM"` gives `provider_context_overflow`.
OpenAI's own tokens-per-minute 429 reads "Request too large for gpt-4 ... on tokens per min (TPM)" and matches `request ... too large`, so a retryable throttle becomes a permanent overflow. The 500 cases that merely mention "context" are fine (`context deadline exceeded`, `context canceled`, `context length parameter invalid` all stay `provider_error`), so the "any status" idea is sound for the Ollama/llama.cpp 500; the problem is the loose patterns plus 429.
Fix:
1. Never classify 408 or 429 as overflow (`status >= 400 && status !== 408 && status !== 429`).
2. Drop the bare `too many (?:input )?tokens` pattern or require an overflow qualifier, and make the `too long/large` pattern skip bodies that mention a rate: `!/\b(?:per (?:min|minute|day|second)|tpm|rpm|rate limit)\b/i`.
3. Add tests: a 429 "Request too large ... tokens per min (TPM)" is retried and a 400 "too many tokens per minute" is `provider_error`.

### LOW

**N2. Registering every non-deny-listed header value over-redacts common short values, process-wide while the request is in flight.** `client.ts:186-192` with `MIN_SECRET_LENGTH` 4 in `security/redact.ts`. Probe: headers `x-flag: true`, `anthropic-version: 2023-06-01`, `x-fmt: json` turned the error body into `stream is [redacted] and format [redacted], version [redacted]`; and an unrelated `redact('status: true')` during an in-flight request returned `status: [redacted]` because the registry is global. `redact` is used only for display and log text (health check, migrate, errors), so nothing functional breaks, and fail-closed is the right trade for H1. Cheap improvement: skip a value that is a case-insensitive `true`, `false`, `null`, `none` or `json`, or any value under 8 characters unless the header name looks like auth (`key`, `token`, `auth`, `secret`), and add `anthropic-version`, `openai-beta` to the deny-list.

**N3. Guard gaps that remain (acceptable for an accidental-change guard; P3-30 should close them).** `outbound-guard.test.ts:53-57, 126-137`. The AST scan is correct and a clear improvement: it catches `globalThis.fetch` aliasing, `['fetch']`, destructuring, regex literals before `fetch`, non-literal `import()`, `require`, `createRequire`, re-exports, `child_process`, and does not flag comments, strings, `repo.fetch(id)` or `import { type X }` (28 flagged and 15 clean cases pass; I re-read the visitor and found no false negative for the listed forms). Not caught: `net` is not in `BANNED_MODULES`, so an aliased namespace (`import n from 'node:net'; n.connect(...)`, `import * as sock from 'node:net'`) passes because only the identifiers `net`, `http`, `https`, `tls` are matched at call sites; only `.ts` and `.tsx` files are scanned (a `.mts` or `.js` file under `src/server` would not be); `typeof fetch` in a type position is flagged (false positive, harmless). Fix: flag any runtime `import ... from 'net'` that is not type-only or limited to helpers such as `isIP` (an allow-list of safe named imports is simpler), and scan `.mts`, `.cts`, `.js`, `.mjs`.

**N4. Node deprecation warning in the int test output.** `DEP0123: Setting the TLS ServerName to an IP address is not permitted` now prints in the int run (not present in round 1), most likely from the new `https://127.0.0.1` proxy test. Harmless on Node 22, but Node may make it an error later; point the proxy and front at `localhost`/set `servername` explicitly, or leave a comment.

**N5. Carried by agreement.** The int file stays in the DB-starting `integration` project (L12) for P3-30 to move; design 9.1's `client.ts`/`ModelClient` naming moves to P3-06.

## Judgement on the focus points

1. **Over-redaction:** `registerSecret` has a minimum length of 4 only. Values such as `true`, `json`, a date or a feature flag do get registered, which is the trade-off recorded in the decisions file; impact is on diagnostics text only (N2).
2. **AST guard:** correct for what it claims; remaining gaps in N3.
3. **Overflow at any status:** a 500 that merely says "context" is not misclassified, but rate-limit wording on 429 and some 5xx is (N1, MEDIUM).
4. **Flakiness:** none seen in 5 unit loops and 5 int loops; the PKI serial bug is gone; the idle test is robust.

## To approve

Fix N1 (and its two tests). N2 to N4 can be folded into P3-06 or P3-30.
