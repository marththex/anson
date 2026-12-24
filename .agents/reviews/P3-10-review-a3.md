# P3-10 re-review A, round 3 (fix round 2)

Reviewer A, 2026-12-23. **Verdict: approved. 0 HIGH, 0 MEDIUM, 2 LOW.**

Run: `npx jest src/server/providers` passes (12 suites, 1242 tests). Probes and mutations ran on a
throw-away copy in the OS temp dir (deleted, junction removed first; repo untouched).

## Fixes verified

**N1 (HTML reply).** Reproduced my probe, for both request formats.
- Every call returns HTTP 200 with `<html>login SECRETPAGE</html>`.
- Result: one request, `plain.error` is `NOT_A_MODEL_API`, tool, schema and stream are skipped, `capabilities` is `{}`, and `tierUpdate` is `{}`. The page text is not in the report.
- The length case still behaves as L1 wanted: a plain reply with `finish:length` still runs the other checks (14 requests), and a failed tool trial counts and the other trials continue.
- Mutations: `notAModelApi` returning false, or ending on every `provider_bad_output` including length, each fail 2 tests. Dropping the message override fails 8. Dropping the L1 `endsTest` rule fails 4.

**N2 (capped steps).** A 10M setting against a 1M server, both formats: 4 calls at 2,000,000 / 1,500,000 / 1,000,000 / 500,000. The Ollama-mimic truncates the first three, and 500,000 passes, so `detected` and `detectedContext` are 500,000 with the "at least" warning. A 10M setting against a 5M server passes in one call at 2,000,000 with `ok:true` and no `step` or `detectedContext` (partial). Disabling the capped-step branch fails 4 tests.

**N3 and N4.** Design 9.7 now says "rounded down to a whole token", states `MAX_PROBE_TOKENS` 2,000,000 next to the cost warning, and says a pass at a `size` or at a capped size leaves `detectedContext` absent. The stray comment is gone.

No regressions found: the earlier mutation set (M1, M2, L2, L3, L4, L5, L6, L7) still fails tests, as shown in round 2.

## Findings

### LOW

**P1. The "not a model API" message is used for every non-length `provider_bad_output`** (test-connection.ts `notAModelApi`, the message override)
- The text says "its reply was not valid JSON". That is also shown for other bad-output causes: an empty body, a reply in an unexpected shape, an unfinished Responses reply, "too many tool calls" and "reply too large".
- It is still right to end the test and to say "Check the base URL and the request format", but the parenthesis can be wrong.
- Fix: drop the parenthesis, or keep the original redacted message after the fixed sentence.

**P2. An explicit `size` with a window above the cap takes the window-derived steps, and no test covers it** (probe.ts, `capped = size === undefined && derived > MAX_PROBE_TOKENS`)
- Forcing `capped` for an explicit size passes all tests. Steps for a given `size` are the window-derived ones that are smaller than it, which is sensible, but the branch is untested.
- Fix: one test with `size` and a 10M window.
