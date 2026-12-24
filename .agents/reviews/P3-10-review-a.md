# P3-10 review A: Test connection and context probe

Reviewer A, 2026-12-23. Scope: the uncommitted change (probe.ts, test-connection.ts, their tests,
test/support/provider-runtime.ts, `ModelResponse.effort`, design 9.2/9.7).

**Verdict: not approved. 0 HIGH, 2 MEDIUM, 9 LOW.** Both MEDIUMs are missing tests, not wrong behaviour.

Run: `npx jest src/server/providers` gives 12 suites and 1189 tests, all passing. ESLint, Prettier,
`tsc -p tsconfig.server.json` and `tsc -p tsconfig.test.json` are clean on the changed files.
I also ran 25 mutations on a throw-away copy in the OS temp dir (the copy and its junction are
deleted; the repo was not touched). 22 were caught. The survivors are findings M1, M2 and L9 below.

## What I checked and found correct

**Probe algorithm (design 9.7 item 5, D4-M1, D4-L3)**
- Margin `max(256, ceil(3%))`; sizes for a 32,768 setting are 31,784 / 23,592 / 15,400 / 7,208.
- Pass test is `usage.input >= 0.9 x size sent`. Steps are 100/75/50/25.
- Ollama-mimic, 16,384 real window under a 32,768 setting, checked by hand:
  - The first probe reports 8,194, which is below 28,606, so it fails.
  - 23,592 is above the window, so it reports 8,194 and fails.
  - 15,400 + 16 overhead = 15,416 is at least 13,860, so it passes.
  - Stored `detected_context` is 15,400, the size sent, and 15,400 is in 12,000..16,384. `reported` is 8,194 and is never stored.
  - Three calls; warning is `probeCutWarning(15,400)`.
- Equal windows (16,384 / 16,384): one call at 15,892, 15,908 reported, `ok:true`, `detectedContext:null`.
- No step passes: four calls, `ok:false`, `detectedContext:null`, "under 25%" warning with N = floor(window/4).
- Error, cancel, time budget, or no usage reported: no `detectedContext` key, so the stored value is left alone.
- Warning templates are exported constants. A test greps design.md for both. The design text matches the code character for character.
- `provider_context_overflow` counts as a failed size and steps down. A reasoning model's empty `finish:length` reply is read from `discardedUsage`.
- Only `usage.input` is read, and estimated usage is refused.
- The probe makes no logging calls (grep: no `console` or logger in probe.ts or test-connection.ts).
- `maxRetries:0` for the probe's calls, tested. `maxOutputTokens:1` is sent. Responses gets 16, tested for both formats.

**Cost and safety**
- Calls are sequential. The budget uses `AbortSignal.timeout` combined with the caller's signal, passed into the client call. It is honoured mid-call, and the test is not timing-flaky (3 s delay, 120 ms budget, asserts under 2.5 s).
- Padding is `' the'.repeat(n)`. For the DB maximum `context_window` of 10,000,000, the first prompt is 9.7M tokens, a 38.8 MB string. I measured 41 ms and 121 MB RSS including `JSON.stringify`. That is not a memory DoS. See L5 for the cost caveat.

**Test connection**
- Check order and call count match the design: 1 plain + 3x2 tool + 1 schema + 1 stream = 9. The design says "about 8".
- Tool check: `ok = passed > 0`, `warn:'unreliable'` for 1 or 2 (warning text identical to the design, and tested against design.md), `toolCallsReliable = passed === 3`.
- Reasoning items are passed back in the second call; the test covers Responses and the mutation was caught.
- Schema check:
  - native is sent with `forceNativeSchema`; `ModelResponse.schemaMode` is reported;
  - invalid JSON triggers a prompt-only retry; `failed` stores no tier mode;
  - `clearSchemaMemory` is called when native works, and a later plain call sends native again (tested).
- `ModelResponse.effort` is correct for each path I traced in `withFallbacks`:
  - `sent`;
  - `unsupported`, from stored false, memo, or a fresh 4xx and retry;
  - `value_rejected`, including later calls from memo;
  - `by_setting`, for `omit_fields` and `extra_body`;
  - the stream `done` event via `stamped`, and the `off` fallback via `eventsOf` and `complete`.
  Chat Completions sends the field for `none` too, so `none` is not misreported as `by_setting`.
- Streaming: `done.streamFormat` is reported. No format is recorded for an error before format detection. `stream_format: off` is skipped with `ok:true`.
- Routing check is a warning only. Reports contain only provider messages (already redacted) or fixed sentences, never model text (tests assert `MODEL-SAID-THIS` and the key are absent).
- Auth, timeout and no-status (network) short-circuit after the plain call. Tests cover this, one request only.
- Cancel is handled between checks and mid-call.
- `runTierTests`: all tiers on the same provider id and model run once and get a per-tier `tierUpdate`. `detectedContext` is carried only to a tier with the same `context_window`. Different models or providers give one test per tier.
- `detectedContextAfterChange` is correct and tested.

**Carry-overs**
- P3-01 LOWs: `detected` is the size sent, `step` is reported, no pass gives `ok:false` and clears, and the warning shows the number in both text and design. Design 7.5 and 9.7 agree.
- P3-07 L3: tested for both formats.
- P3-09 L10: `schemaMode` is reported and native is retested with `forceNativeSchema`.

**AGENTS.md code rules:** named exports, interfaces, no `any`, `.js` specifiers, no `import.meta`, no Node-24-only APIs, no floating promises.

## Findings

### MEDIUM

**M1. The 90% pass threshold has no boundary test** (probe.ts:22 and :240; probe.test.ts)
- Scenario: changing `PROBE_PASS_RATIO` from 0.9 to 0.5 leaves all 139 tests passing. Every existing case reports either about 100% or about 50% of the size, so no test sits near the threshold.
- Why it matters: "passes when `usage.input` is at least 90% of the requested size" is an explicit acceptance line.
- Fix: add a test with a fake whose `promptTokens` is set to `floor(0.9 x size)` (pass) and `floor(0.9 x size) - 1` (step down), for example through a `where` script on the first request. Alternatively, export `probePasses(reported, size)` and test the boundary directly. Also test that `reported` just under the threshold at the 75% step does not pass.

**M2. The effort retest's `clearEffortMemory` call is not tested** (test-connection.ts:509; test-connection.test.ts "reasoning effort")
- Scenario: delete `options.client.clearEffortMemory(scope)` and all tests pass.
  - The existing "retests a tier flagged unsupported" test only covers the stored DB flag (`reasoningEffortSupported:false`), not the in-process D4-L2 memo.
  - In production a tier that once fell back sets the memo (`effortUnsupported`). Without the clear, a second Test connection would never send the field, would report `unsupported` and `tierUpdate.reasoningEffortSupported:false` again, and the Admin could not re-enable the tier until a restart.
- Why it matters: this is the design 9.7 item 4 mechanism and the new "see and reset" behaviour.
- Fix: run the test once against a server that rejects the field (memo set, `effortRecorded` has `writer`). Then `setScripts(healthy())`, run it again on the same runtime, and expect `status:'supported'`, `tierUpdate.reasoningEffortSupported:true` and the field present on the first request. This mirrors the existing "forgets an earlier fallback" schema test.

### LOW

**L1. A plain-call error without an HTTP status skips every check, not only network errors** (test-connection.ts:137-143, 536)
- `endsTest` uses `error.status === undefined`. `provider_bad_output` (including the length-retry error), a 200 with an error object ("model not found"), and `provider_error` from a bad config also have no status.
- Scenario (reproduced): a reasoning model that uses its whole `maxOutputTokens` on the plain call gives `provider_bad_output` with finish `length` and no status. All of tool, schema and stream show "Not run: the plain call failed." after 2 requests. The design text says only "authentication, timeout or network error".
- The same predicate makes a tool trial that ends in bad_output (reproduced: the length case on the second call) `inconclusive`. The check stops after trial 1 with `passed:0 of 3`, `ok:false`, and no `toolCallsReliable`.
- Fix: end the test only for `provider_auth`, `provider_timeout`, or a status-less `provider_error` that is not a 200-error. For example, exclude `provider_bad_output` and `finish === 'length'` from `endsTest`, so a model that cannot answer in the limit still gets its other checks.

**L2. A cancel after some tool trials passed shows a false "unreliable" warning** (test-connection.ts:329-352, 543)
- Scenario (reproduced): trial 1 passes, the signal aborts, and the loop breaks. The result is `passed:1`, `warn:'unreliable'`, and `TOOL_CALLS_UNRELIABLE_WARNING` in `warnings` on a `cancelled` report. The same happens when a network error ends the loop after 1 or 2 passes. `capabilities` is correctly left unset because `conclusive` is false.
- Fix: set `warn` and push the warning only when `conclusive`. Add a test: abort during trial 2.

**L3. A shared tier test applies the first tier's effort result to every tier** (test-connection.ts:681-685)
- `runTierTests` tests once with `head`'s effort (triage `none`). It copies `reasoningEffortSupported` to writer and planner, which use `low` and `medium`.
- Scenario: a model that rejects `none` with a "parameter not supported" wording, but accepts `low` (REQ-PROV-04 #3, "a model with no off switch"), gets `false` on all three tiers. Reasoning effort is then never sent for writer or planner.
- Fix: copy `reasoningEffortSupported` only to tiers whose `reasoningEffort` equals head's, or test once per distinct effort. At minimum, document it in the `sharedWith` comment and design 9.7.

**L4. A setting-decided prompt-only mode is stored as a learned tier mode** (test-connection.ts:379-380, 551)
- With `omit_fields` or `extra_body` covering the schema key, the client never sends the field and reports `schemaMode:'prompt_only'` even with `forceNativeSchema` (model-client.ts:546-551, "configuration, not something learned").
- The report then says `tierUpdate.jsonSchemaMode:'prompt_only'` and `capabilities.jsonSchemaMode:'prompt_only'`. When the Admin later removes the omit, the tier stays `prompt_only` until another test.
- Fix: when the provider's `omitFields` or `extraBody` decide the schema key, leave `tierUpdate.jsonSchemaMode` unset. Alternatively, have the client mark the mode `by_setting`, as it does for effort.

**L5. `probeContext` has no cap on the prompt, and costs real money on a large-window paid model** (probe.ts:69, 187-193)
- The DB allows `context_window` up to 10M. A 1M-token setting on a paid API sends about 1M input tokens, and up to 4 calls if the first is cut. It stays under 40 MB and 41 ms to build, so this is not a memory risk.
- `size` is unbounded. `probeContext(opts, 1e10)` makes `repeat()` throw `RangeError: Invalid string length` from `callOnce`. That contradicts "never throws".
- Fix: clamp `size` (for example 10M) and `Number.isSafeInteger`. Say in the P3-11 UI text that the probe sends the whole window. Optionally, make the 4-call step-down stop early when `usage.input` is plainly the first-probe count.

**L6. Passing `size` that passes still reports a full-window pass** (probe.ts:240-245)
- A caller-supplied smaller `size` that passes gives `ok:true`, `step:100` and `detectedContext:null` (clear), although only `size` was verified. P3-11 does not use `size`, and the e2e preflight uses the default size.
- Fix: either document it, or set `detectedContext` to leave unset when `size` was given.

**L7. No overall time bound on `runConnectionTest` outside the probe** (test-connection.ts:497)
- Only the probe has `timeBudgetMs`. Nine calls with per-call timeout 120 s and 2 retries can run for many minutes unless P3-11 passes a signal.
- Fix: say so in the P3-11 handoff, or add an optional `timeBudgetMs` that feeds an `AbortSignal.timeout`.

**L8. Design drift** (design 9.7 `ConnectionReport`, test-connection.ts:75)
- `routing` in the design is `{ ok; warn? }`. The code has `ms` as well. Add `ms` to the design line.
- The design says "about 8 small calls". The default test makes 9 (the test asserts 9).
- `docs/decisions.md` has no P3-10 lines yet; they are only in `.agents/notes/P3-10-decisions.md`. The orchestrator folds them in, as for the earlier tasks.

**L9. The `conclusive` rule for stored capabilities has no test** (test-connection.ts:542, 549)
- Removing `if (tool.conclusive)` leaves all tests passing. Nothing asserts that a network or auth drop mid-check leaves `capabilities.toolCallsReliable` absent. The cancel test only asserts that `capabilities` is `{}` when the plain call is cancelled.
- Fix: add a test where a server error without status or a cancel hits during trial 2, with `passed` of 1 or fewer, and assert `capabilities` has no `toolCallsReliable`.

## Notes for P3-11 (the consumer)

- `capabilities` and `tierUpdate` are clear enough to persist. `capabilities.jsonSchemaMode` may be `failed`, but `tierUpdate.jsonSchemaMode` is never `failed`. An absent field means leave, and `detectedContext` `null` means clear. `tierUpdate.tier` is absent for a provider-only test.
- Decide what to persist when `report.cancelled` is true. The partial `capabilities` and `tierUpdate` are truthful (an unconcluded check leaves its field unset), but the plan does not say. I suggest persisting nothing from a cancelled report.
- With three tiers on one provider but different models, `capabilities` from each tier's report would overwrite the others on the provider row. The plan says "absent fields keep old values", so the last tier wins. Say which one, or merge conservatively (`toolCallsReliable` true only if all are true).
- Call `detectedContextAfterChange(stored, before, after)` on every tier update. The report's `tierUpdate.detectedContext` applies after a probe only.
