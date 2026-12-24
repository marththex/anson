# P3-10 re-review A (fix round 1)

Reviewer A, 2026-12-23. **Verdict: not approved. 0 HIGH, 1 MEDIUM (a regression from the L1 fix), 3 LOW.**
The earlier M1, M2 and L1 to L9 are all fixed and tested, but the L1 fix opens a new problem (N1).

Run: `npx jest src/server/providers` passes (12 suites, 1236 tests). I re-ran mutations on a throw-away
copy in the OS temp dir (deleted, junction removed first, repo untouched). All 16 were caught:
- pass ratio 0.5 and 0.95, and `ceil` instead of `floor` for the threshold;
- the `clearEffortMemory` call;
- the `provider_bad_output` rule in `endsTest`;
- the `inconclusive` rule for a cut-short tool check, and the `conclusive` rule for stored capabilities;
- both L3 carry rules;
- `bySetting` in the test and the `schemaBySetting` stamp in the client;
- the 2M cap, the `partial` rule, the safe-integer check;
- the test time budget and `timedOut`.

## Earlier findings: status

| Finding | Status |
|---|---|
| M1 threshold | Fixed. `probeThreshold(size) = floor(0.9 x size + 1e-9)`; boundary tests; 0.5, 0.95 and `ceil` all fail tests. See N3 on the wording. |
| M2 effort memory | Fixed. The two-run test fails when `clearEffortMemory` is removed. |
| L1 `endsTest` | Fixed for the length case, but it causes N1. |
| L2 false warning | Fixed. A cut-short tool check is `inconclusive` with no `warn` and no capability. |
| L3 carry | Correct, with one remark (below). |
| L4 `schemaBySetting` | Fixed; plumbing checked, see below. |
| L5 cap, `ok:false` | Fixed, but the cap breaks the step-down for huge windows (N2). |
| L6 partial | Fixed. A caller `size` or capped pass gives `ok:true` with no `step` and no `detectedContext`. |
| L7 time bound | Fixed. `timeBudgetMs` defaults to 5 min for the test and for `runTierTests`; `timedOut` replaces `cancelled`. |
| L8, L9 | Fixed. |

**L3 carry rule: correct.**
- In the shared test, schema mode, tool reliability, streaming and `detectedContext` (same window only) are carried.
- `reasoningEffortSupported` is carried for `supported` and `by_setting`, which hold for any effort. `unsupported` and `value_rejected` are carried only to tiers with the same effort. The others get `status:'unknown'` and no `reasoningEffortSupported` update.
- Carrying `true` can re-enable a tier whose effort the model rejects. That tier is flagged again on its next real call by the client's fallback, so it heals itself. This is acceptable.

**`schemaBySetting` plumbing: no side effects on ordinary calls.**
- `stamped` adds the field only when the request had a schema (`schemaMode` defined) and settings decided the schema field.
- Calls without a schema are unchanged. Nothing is remembered or recorded, and the memo and handler paths are not touched.
- Stream `done` uses the same `info`. All existing model-client and format-contract tests pass.

**M1 floor versus the design:** see N3. It is a wording gap only.

## Findings

### MEDIUM

**N1. A reply that is not JSON at all (wrong base URL, login page, proxy) no longer ends the test, so wrong capabilities are stored** (test-connection.ts `endsTest`, about line 150; regression from the L1 fix)
- Scenario (reproduced). Every call returns HTTP 200 with `<html>login</html>`. The plain call fails with `provider_bad_output` ("The provider reply is not valid JSON"), but now no short-circuit happens. Seven requests are made and the report has:
  - `capabilities: { toolCallsReliable: false, jsonSchemaMode: 'failed' }`;
  - tool check `ok:false, passed 0` and schema `failed`, both conclusive.
- P3-11 persists `capabilities`, so a mistyped URL writes "tool calls unreliable" and "schema failed" onto the provider. Before the fix, this case skipped everything.
- The L1 problem was only the length case, where the reply was valid but the model used its whole output limit.
- Fix: end the test (and make a trial inconclusive) for `provider_bad_output` unless it is a usable-but-cut reply: `error.code === 'provider_bad_output' && error.finish !== 'length'`.
  - Alternatively, decide on the plain call only: a plain `bad_output` without `finish:'length'` ends the test.
- Add a test with a 200 HTML body (`errorReply`-style `{status:200, body:'<html>…'}`) expecting skipped checks, `capabilities` `{}`, and one request.

### LOW

**N2. The 2M cap removes the step-down for windows above about 2.7M** (probe.ts, the steps `.map(... Math.min(..., MAX_PROBE_TOKENS)).filter(step.size < report.requested)`)
- Reproduced: a 10,000,000 setting with a real 1,000,000-token server. The first probe is 2,000,000 tokens and is cut. All other steps are capped to 2,000,000 and filtered out, so the probe stops after 1 call with `detectedContext:null` and "under 25% of the context_window setting (2,500,000 tokens)".
- The result is `ok:false` with no lower bound, and a stored one is cleared. Fix: when capped, derive the steps from the capped size (for example 100%, 75%, 50% and 25% of the first size), or set the warning text to say the probe was capped.
- Rare in practice (the setting must be above 2.7M).

**N3. The pass line is `floor(0.9 x size)`, but the design says "at least 90%"** (probe.ts `probeThreshold`; design 9.7 item 5 and REQ-PROV-12)
- For a size such as 15 (0.9 x 15 = 13.5), a report of 13 (86.7%) passes. The difference is under one token, so it is harmless.
- Fix: add "(rounded down to a whole token)" to design 9.7 item 5. Nothing else needs to change. The coder's reading of the rule I gave is fine.

**N4. Small leftovers**
- test-connection.ts: a stray doc comment ("Longest all the tests of the mapping may take together…") sits in `TierTestOptions` above `probe`. It describes `timeBudgetMs`, which is inherited from `ConnectionTestOptions`.
- design 9.7 does not state `MAX_PROBE_TOKENS` next to the cost warning text. The summary says the warning is in the design, and a grep finds it. Add one sentence on the 2M cap, so the UI text and the cap agree.
