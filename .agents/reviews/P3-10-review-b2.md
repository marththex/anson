# P3-10 re-review B (round 2, after the fix round for M1 and L1-L8)

Run: `npx jest src/server/providers` passes (12 suites, 1337 tests). Code read: probe.ts, test-connection.ts, the `lengthRetry` change in model-client.ts / types.ts, and the new tests. No repo file was changed (my only writes are the two review files).

## Verdict
Approved. 0 HIGH, 0 MEDIUM, 3 LOW (all optional). Every finding from round 1 is fixed and has a test that would fail without the fix.

## Round 1 findings, verified

- **M1 (408/429/5xx).** `isTransientStatus` is part of `endsTest` (test-connection.ts, near the top). On the plain call it ends the test with `providerBusyMessage(status)` and nothing concluded (`capabilities` `{}`, `tierUpdate` only the tier, one request). In `failedTrial` it makes the trial inconclusive, so `checkToolCall` stops, sets `inconclusive`, adds no warning and no `toolCallsReliable`. The schema check treats it as inconclusive (non-`provider_bad_output` branch). Tests run 408, 429, 500, 502 and 503 in both formats, for the plain call, trial 2, three failed trials and the schema check, and assert absence of `toolCallsReliable`, `jsonSchemaMode` and the warning. A 400 or 404 about `tools` is still a real failed trial (the 0-of-3 case keeps `toolCallsReliable: false`), and `provider_bad_output` still never ends the test.
- **L1 (budget).** `boundedTimeoutMs` is used in `probeSignal` and `withBudget`. NaN, 0, a negative and undefined give the default; Infinity and 2^40 are cut to 2^31-1. A test runs those five values through both the test budget and the probe budget and gets a normal result. No throw path is left (`AbortSignal.timeout` only gets the bounded value).
- **L2 (length retry).** `ModelCallConfig.lengthRetry` is checked in `complete()` (`config.lengthRetry === false` returns the first result) and in the stream path (`config.lengthRetry !== false &&` before the retry branch). The default `undefined` keeps the old behaviour: the test "still doubles the limit and asks again by default" sees two requests, and every other client test still passes. The probe builds its own config copy (`callOnce`), so `lengthRetry:false` does not leak into the other checks in `runChecks` (they use `testConfig`). A reasoning-style fake (`text:''`, `finish:'length'`) gives exactly one request on a pass and four on a full step-down; `usage.input` is read from the reply itself. The old `discardedUsage` branch is gone.
- **L3 (cause).** `cause` is `rejected` only when every failed size was a `provider_context_overflow`, and a single cut makes it `cut`. Both none-pass and step-down warnings follow the cause, and the new texts are compared with design 9.7 in the test.
- **L4.** `probeCallTimeoutMs = min(MAX_TIMEOUT_MS, max(provider timeout, 600 s))`, tested with a provider timeout shorter than the reply delay.
- **L5.** A `finish:'length'` schema failure in either mode returns `cutAtLimit` (inconclusive, error names the output limit, no mode stored); native cut returns before the prompt-mode retry.
- **L6.** `runTierTests` groups by `providerId` + model, runs each group once, and builds each tier's report with `structuredClone` (independent `warnings` and `capabilities`, tested by mutating one copy). A tier with another `context_window` loses `contextProbe`, its warning and `detectedContext`. Results come back in entry order. Unreached groups run `runChecks` with the signal already aborted and get a cancelled / timed-out skipped report; tests cover cancel and a 150 ms budget (one request in total). Grouping key uses `\u0000`, so ids cannot collide. The memory clear now happens after the cancel check.
- **L7.** `tierUpdateFromProbe` returns `{detectedContext}` for a number or null, and `{}` when the probe reached no verdict; `runChecks` uses it. The P3-11 carry-overs (clear memory for every tier, merge capabilities conservatively) are in plan.json.
- **L8.** The `step` comment is corrected.
- **A-P1 / A-P2.** `NOT_A_MODEL_API` no longer claims "not valid JSON"; an explicit `size` above the cap is an error (`sizeError`).

## LOW (optional)

1. **A 500 on `tools` ends up inconclusive, not "unsupported".** Some local servers (older llama.cpp without `--jinja`) answer a request with `tools` with HTTP 500. That trial and the check are now inconclusive: `toolCall.ok:false`, `inconclusive:true`, error "Provider returned HTTP 500", nothing stored. That is the safe side (nothing false is stored), but an Admin sees no "does not support tools" verdict. A note in the Models tab help is enough; no code change needed.
2. **`providerBusyMessage` says "try again later" for any 5xx on the plain call**, including a persistent configuration fault (Ollama 500 "model failed to load"). The status is shown, so the Admin can tell; consider "(HTTP N)" only for 500, 501 and 505+. Cosmetic.
3. **The call timeout of 600 s is capped by the 300 s probe budget by default**, so the effective ceiling is 300 s (a slow CPU host reading 30k+ tokens may still end as "ran out of time"). That matches the decision text ("still bounded by the probe's time budget"); P3-40 can pass `timeBudgetMs` if its host is slow.

## Regressions
None found. `lengthRetry` defaults to the old behaviour on `complete` and `stream`; `ModelResponse.effort` / `schemaBySetting` are unchanged; lint and prettier were clean in round 1 and the suite is green.
