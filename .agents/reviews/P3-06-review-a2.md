# P3-06 re-review A (fix round 1)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 3 LOW). The first round's H1, M1 and L1–L6 are fixed.

## Checks of each fix

- **H1 (key leak in a 200 `{error}` body): fixed.** `ModelClient.complete` now re-opens a redaction window (`registerRequestSecrets(httpRequest)`, exported from `client.ts`) around `adapter.parseReply`. Probe against a real fake HTTP server, through `createModelRuntime`:
  - the key echoed in the body (with scheme, and with an empty scheme) comes back as `[redacted]` in `bodyPrefix`;
  - a short extra-header value (`abc1234`) and a 14-digit one are masked;
  - the error text and code never contain the key.
- **Other paths where provider text reaches an error outside a window:**
  - Non-2xx bodies and network errors are built inside `http.send`/`http.stream` while the secrets are registered, so the D4-L2 retry path is covered (the first error is dropped; the handler gets only the tier).
  - Bad-output paths (empty, not JSON, wrong shape) use fixed messages and no body (tested).
  - The `stream()` fallback goes through `complete()`, so it gets the same window.
  - The real stream reader does not exist yet (P3-08). See L-a.
- **M1: fixed.** `tokenLimitFieldFor(omitFields, extraBody)` returns `max_completion_tokens` when `extra_body` sets it without `max_tokens`, or when `omit_fields` removes `max_tokens` without the newer key. Table-driven tests cover the combinations and the wire body. The body no longer carries both keys.
- **L1:** `tool_calls` or `function_call` with no parsed call gives `stop` (tested). **L4:** the reply reader is lenient (bad `usage`, odd `content`, non-string tool `arguments` are tolerated; a bad usage gives zeros and `estimated: true`; tested).
- **L2:** a 200 `{error}` goes through `classifyHttpError`. Probe results:
  - "maximum context length..." gives `provider_context_overflow`;
  - "Incorrect API key" gives `provider_auth`;
  - the message is fixed and `status` is not set, so the D4-L2 retry cannot trigger on it (handler calls: 0);
  - `error: null` with a valid reply still succeeds;
  - model text such as "invalid api key" in `content` is not classified (only a truthy top-level `error` is).
  - It cannot be spoofed from model output, because the model's text sits under `choices`. The body is provider-controlled either way. The only echo is the 300-character redacted `bodyPrefix`, the same as design 9.5 allows for non-2xx replies.
- **L3:** `shutdown()` waits at most `shutdownTimeoutMs` (default 5000) and clears its timer; a test with an abandoned stream passes. `main.ts` uses `Promise.all([app.close(), models.value.close()])`, then `bridge.stop()`, `pool.end()` and `process.exit(0)`. I found no ordering bug:
  - `models.close()` only aborts and drains model calls, then closes the transport; it touches neither the pool nor the bridge, both of which still close after both promises settle.
  - A request that arrives in between gets the plain "closed" error.
  - If either promise rejects, `exit(1)` runs, as before.
- **L5:** `requestArrived` polling replaces the fixed sleeps. A `close()`-during-active-stream test is added. **L6:** the import was moved and the decision noted (P3-07 must send `store:false` on Responses).

## LOW (no action needed for approval)

- **L-a (for P3-08).** `ProviderStream` releases its secrets when the stream ends (`finish()`) or the caller's signal aborts. A stream reader that builds an error from an in-stream `data: {"error": ...}` event, or from buffered text after the last read, can run outside the window. Have `ModelClient.stream` hold a `registerRequestSecrets` window for the whole `readStream` iteration (it needs the `ProviderRequest`, so `withEffortFallback` must return it), and add an echo test when P3-08 lands.
- **L-b.** `errorInSuccessfulReply` runs `AUTH_WORDING` and `classifyHttpError` on the whole 200 body (up to the 32 MiB reply cap), whereas error bodies elsewhere are bounded to 64 KiB. Slice to about 64 KiB first. `AUTH_WORDING` also matches wording echoed anywhere in the body (for example an error that quotes the prompt), so such a body could be labelled `provider_auth`. This is harmless today. Consider checking only `error.message`/`error.code` when they are strings.
- **L-c.** `tokenLimitFieldFor`: when `extra_body` sets `max_completion_tokens` and `omit_fields` also removes it, the limit is dropped entirely. That is an odd configuration that the admin made explicitly; no change needed.

## Verification

- `npx jest src/server/providers`: 6 suites, 367 tests pass. `eslint`, `prettier --check` and `tsc --noEmit` (server and test configs) are clean.
- Probes ran in the session scratchpad; no repo file was changed except the two review outputs.
