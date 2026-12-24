# P3-10 final delta check A (after fix round 3)

Reviewer A, 2026-12-23. **Verdict: approved. 0 HIGH, 0 MEDIUM, 4 LOW (all optional).**

Run: `npx jest src/server/providers` passes (12 suites, 1337 tests). I ran 24 mutations on the new
rules on a throw-away copy in the OS temp dir (deleted, junction removed first; repo untouched).
22 were caught. The two survivors are L-a and L-d below.

## Delta checked

- **Transient errors (408, 429, 5xx).** `isTransientStatus` is part of `endsTest`. On the plain call it ends the test with `providerBusyMessage`. In a trial or the schema check it is inconclusive. Mutations (rule off, no message, 408 removed, 500 removed from the range) fail 6 to 30 tests. Other 4xx still count as a real answer, and `provider_bad_output` still never ends the test through `endsTest`. HTML bodies still go through `notAModelApi`, and the message no longer has the parenthesis.
- **`lengthRetry`.**
  - Checked in `complete()` and the stream path. Default `undefined` keeps the old behaviour: mutating the default to false-by-default fails 31 tests.
  - The probe sets it on its own config copy (`callOnce`), so the other checks keep the length retry. Dropping it from the probe fails 4 tests, and dropping either client check fails 5 and 1.
  - Ordinary calls are not affected: the field is only read, never written, and there is no side effect on memos, handlers or `effort` and `schemaBySetting` stamping.
  - The old `discardedUsage` branch in the probe is gone. A reasoning reply is read from its own `usage.input`, with exactly one request per size.
- **Probe timeouts.** `probeCallTimeoutMs = min(MAX_TIMEOUT_MS, max(provider timeout, 600 s))` and `boundedTimeoutMs` (NaN, 0, negative, undefined give the default; huge values are cut to 2^31-1). Removing either fails tests.
- **`cause` (cut or rejected).**
  - `allRejected` follows every failed size. A single cut gives `cut`, and a pass after only overflow errors gives `rejected` with the "refused as too long" text. Mutations fail 2 and 15 tests.
  - The new warning templates are compared with design 9.7 by the tests.
- **Schema cut at the limit.** `cutAtLimit` is inconclusive and stores no mode; see L-a for the native branch.
- **`runTierTests`.**
  - Grouping is by (provider id, model) with a `\u0000` separator. Each tier gets a `structuredClone`, and results come back in entry order.
  - A tier with another `context_window` loses `contextProbe`, its warning and `detectedContext`.
  - `sharedWith` is set only for groups of two or more. Unreached groups get a skipped `cancelled` or `timedOut` report. The memory clear is after the cancel check, and removing that check fails 185 tests.
  - All of these mutations are caught except none.
- **`tierUpdateFromProbe`** and the cap-above-limit size error: see L-d.

## Findings (LOW)

**L-a. The native-mode `finish:'length'` early return in `checkJsonSchema` has no test** (test-connection.ts, `if (native.error.finish === 'length') return cutAtLimit(started);`)
- Removing the line passes all 1337 tests. Without it, a native reply cut at the output limit would fall through to the prompt-only retry. If that works, the tier would be recorded as `prompt_only` although native was only cut. The prompt-mode cut branch is tested.
- Fix: one test where the native reply is `finish:length` and the prompt-only reply is valid, expecting `inconclusive:true`, no `tierUpdate.jsonSchemaMode`, and one request.

**L-b. The "under 25%" warning number is the smallest size tried when the first size was capped** (probe.ts, `const quarter = capped ? smallest : ...`)
- For a 10M setting, the warning says "under 25% of the context_window setting (500,000 tokens)". 500,000 is 5% of the setting. The statement "context is under 500,000" is true and informative, but the label "25% of the setting" is wrong for this case. Design 9.7 says N is 25% of the setting.
- Fix: word the capped case differently (for example "under N tokens, the smallest size tried"), or add one design sentence saying N is the smallest size tried when capped.

**L-c. Stale docs on `runConnectionTest`** (test-connection.ts doc comment above `runConnectionTest`)
- It still says only "authentication, timeout or network error" skip the other checks. The code now also skips for a busy provider (408, 429, 5xx) and for a reply that is not a model API. Update the comment.

**L-d. `tierUpdateFromProbe` is not strongly tested** (test-connection.ts)
- Replacing it with `{ detectedContext: report.detectedContext }` (key present with `undefined`) passes all tests, because the comparisons use `toEqual`. P3-11 reads "absent leaves the value", so the key must be absent, not present with `undefined`.
- Fix: assert `not.toHaveProperty('detectedContext')` for a probe with no verdict.
