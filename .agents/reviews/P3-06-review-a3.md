# P3-06 delta review A (after fix rounds 2–4)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 3 LOW). I found no regression against my earlier findings (H1, M1, L1–L6 of rounds 1–2 still hold).

## What I checked

- **`npx jest src/server/providers`**: 6 suites, 422 tests pass. `eslint`, `prettier --check` and `tsc --noEmit` (server and test configs) are clean.
- **Provider text escaping redaction:**
  - Non-2xx and network errors are built in `http.send`/`http.stream` while the request secrets are registered.
  - `complete()` parses in its own window (`registerRequestSecrets(httpRequest)`; I probed this in round 2).
  - `stream()` now holds `registerRequestSecrets(sent)` around the whole `readStream` iteration, and passes `request` to the reader. A test pins that the secrets stay registered until the reader is done. The unregister runs in `finally` before `source.cancel()`.
  - The D4-L2 retry path adds no new text: the first error is dropped, and the handler only gets the tier.
  - `mentions` carries only the fixed needle words, not body text.
  - The 200 `{error}` classification reads `providerErrorText`, which is capped at 4 KiB and read from the error fields only (including `metadata.raw`, parsed one level deep). A JSON body with none of those fields gives `''`, so an echoed request never counts. The resulting `bodyPrefix` is redacted and bounded, and the message is fixed.
  - The bad-output paths still use fixed messages with no body.
  - `bodyPrefix` is documented as sensitive (design §9.5 and the type comment).
- **Memo under concurrency:**
  - `effortUnsupported.set(key)` happens before the `await recordUnsupported`, so parallel calls that fail the same way record the tier once and each still retries without the field. A call that starts later skips the field and does not re-record.
  - The value-only memo is keyed per effort value.
  - The memo is per (normalised URL, path, model, tier); a test covers separation across models and tiers.
  - Growth is bounded by the number of providers × tiers × 4 efforts.
  - `clearEffortMemory(scope?)` normalises the URL and path the same way as the memo key. Its tests cover all, one provider/model/tier, and URL-only (which also forgets rejected values).
  - The memo wins over a stored `reasoningEffortSupported: true` until restart or `clearEffortMemory`. This is documented, and P3-11 carries the task "call `clearEffortMemory` on every provider/tier update and re-enable" in `plan.json`.
- **`close()`:** a call that is mid-retry ends `cancelled` after one request and one handler call (tested). A call after close fails non-cancelled. The drain timeout stays bounded, and `recordUnsupported` runs inside the in-flight window. `Promise.all([app.close(), models.close()])` has no ordering problem (checked in round 2).
- **Ordered parameter-or-value rule:**
  - A strong cue means `parameter`; the effort token or the word "value" means `value`; a weak cue means `parameter`; otherwise `value`. This leans toward not recording.
  - The table test (`parameter or value: the ordered rule`) uses real-looking provider messages, and the metadata.raw cases, nested-field format and `extra_body`/`omit_fields` cases each have a test.
  - Both outcomes retry exactly once. 401, 403, 408, 429, 5xx and cancels never do.
- **Smaller changes:**
  - `timeoutMs` validation rejects NaN, 0, negative, above one hour and Infinity before anything else (tested, both limits accepted).
  - `prompt_tokens: 0` gives estimated usage.
  - Tool-call ids without an id are unique per reply.
  - `FormatAdapter.effort` is read from the adapter in `request.ts`/`model-client.ts`, and the nested-field adapter test passes.
- **Tests are meaningful.** They run against a real fake HTTP server, assert request counts and bodies on the wire, and several assert the absence of a leak. No test calls a real model.

## LOW (no action required for approval)

- **L1. A prompt echoed in an unrelated 400 can flip the tier flag.** A provider that echoes user text in `error.message` (for example "invalid JSON near ...") can be made, by a card or comment that contains "reasoning_effort ... unrecognized", to produce a `parameter` classification. The tier is then recorded as not supporting effort (DB write, plus the memo) until an admin clears it. The harm is limited to one tier's reasoning effort and is reversible. Mitigation if wanted: record the tier only when `error.param`/`error.code` names the field, or when the message is short.
- **L2. Stale comment.** In `recordUnsupported`, "the next call asks again" is no longer true: the memo is set before the handler runs, so a handler that fails is not retried until restart, and the DB flag stays false-negative. On restart the field is learned again at the cost of one extra 400. Fix the comment, or clear the memo entry when the handler throws.
- **L3. Abandoned stream window.** If a consumer walks away from `stream()` without `return()`, the new `registerRequestSecrets(sent)` window (and the generator) is never released, because the `finally` never runs. The registry then keeps that call's secret strings for the life of the process. This is harmless for privacy (it only over-redacts) but is a small leak. The `FinalizationRegistry` that `client.ts` uses for abandoned streams could cover this window too. Also the timeout validation message says "1 to 3600 seconds" while the check starts at 1 ms; cosmetic.
