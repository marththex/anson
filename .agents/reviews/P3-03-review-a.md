# P3-03 review (a): token estimator and per-tier calibration

Scope: uncommitted `src/server/providers/estimate.ts`, `estimate.test.ts`, `.agents/notes/P3-03-decisions.md`.

Verdict: **APPROVE** (0 HIGH, 0 MEDIUM, 6 LOW).

## Commands run

- `npm test -- src/server/providers/estimate`, run twice: 1 suite, 19 tests passed both times (0.15 s).
- `npx eslint` on both files: clean. `npx prettier --check` on both files: clean.
- `npm run typecheck` (server, web, test configs): clean.
- `verify` not run, as instructed.

## Acceptance lines

| Criterion | Result | Evidence |
|---|---|---|
| Deterministic classifier; prose and tool schemas chars/4; JSON and digit-dense (>15%) chars/3 | Met | `estimate.ts:32-45`. The threshold is strictly greater than 0.15 (`:35`, `DIGIT_DENSE_THRESHOLD` `:15`). Tests `:29-35` cover 16% and exactly 15%. Per-segment `ceil`, sum. |
| How a segment is known to be JSON | By `kind` only (`'json'`), as in design 7.5.1 ("JSON data" and tool definitions classified as tool schemas). Digit density only upgrades `prose`. `tool_schema` stays chars/4 even when digit-dense (test `:25`). Acceptable. There is no content sniffing, so callers (P3-21) must tag segments correctly. |
| `estimate x ratio(tier)` | Met | `Calibration.calibrate` (`:100`) and `ratio()`. The truncation checks take the calibrated estimate. |
| Calibration from `usage.input`, cached included | Met | `observe` takes `usageInput` (the full prompt count). It never reads cached tokens. Matches D4-L1 and design 9.5. |
| Truncation-flagged calls excluded | Met | `observe(..., excluded)` (`:101-110`). Test `:94-106` runs `detectTruncation` and then `observe` with `excluded: rule !== null` and asserts the ratio is unchanged. |
| No rule skipped because of `cached_tokens` | Met | `cachedTokens` (`:153`) is never read. Test `:173-199` passes large `cached` values for the half_window, ratio and power_of_two cases. The test is weak by construction, because the field is ignored. It is still the right shape for the fake-server tests in P3-06 and P3-07. |
| Window helpers | Met | `effectiveWindow` (`:125`) and `usable` (`:136`), tested at `:109-126`. |

## Rules against design 9.5 (exact)

Design 9.5 has: (1) context probe (not a pure rule), (2) ratio rule, (3) power-of-two rule. Design 7.5.1 refers to "(2) or (3)". The plan acceptance has a different three-rule numbering: far below, half window + 2, power of two. The code follows the plan names and adds `half_window`, with the order ratio, half_window, power_of_two. The order does not change the outcome, because any non-null result excludes the call.

| Constant | Code | Source |
|---|---|---|
| Ratio threshold 0.7 | `:157` | Design 9.5 (2) and REQ-PROV-12#3: "below 70%". Matches. |
| Ratio min estimate 2,000, strict `>` | `:156`, `:166` | Design 9.5. Matches. Test `:142` covers exactly 2000. |
| Power-of-two tolerance 8, k ≥ 11 | `:158-159`, `:191-193` | Design 9.5 "within 8 tokens of 2^k (k ≥ 11)". Matches. `round(log2)` finds the nearest power. |
| Power-of-two estimate > 5% above usage | `:160`, `:189` | Design 9.5. Matches. |
| Power-of-two estimate ≥ 60% of effective window | `:161`, `:190` | Design 9.5. Matches. |
| Half-window rule: `floor(window/2)+2`, tolerance 8, estimate > 5% above | `:171-182` | **Not in the design or requirements.** The target comes from the plan acceptance and D4-M1. The tolerance 8 and the 5% overshoot are reused from the power-of-two rule. They are recorded only in `.agents/notes/P3-03-decisions.md`, not in `docs/decisions.md`. See L1. |

Design inconsistency found, worth acting on: the design's worked example ("an estimate of 9,000 against a reported 8,194 in a 16,384 window", design 9.5 and REQ-PROV-12#3) cannot fire the power-of-two rule as written. 60% of 16,384 is 9,830, and 9,000 is below it. The ratio rule does not fire either (8,194 is not below 0.7 × 9,000 = 6,300). Only the added `half_window` rule catches the example (test `:146-148`). The coder's addition is therefore needed. The design and requirements should be updated to match (L1).

## Calibration rule

- EMA `0.7·ratio + 0.3·observed`, start 1.0, clamped to 0.7–2.0, per tier, in memory and injectable: this is in design 7.5.1 verbatim (`estimate.ts:51-55`, `:113`).
- **No compounding.** `observed = usageInput / rawEstimate` uses the raw (pre-ratio) estimate (`:112`), so the ratio converges to the real/raw factor. Dividing by the calibrated estimate would drift. Test `:51-58` checks the arithmetic.
- **First call:** ratio 1.0, so `next = 0.7 + 0.3·observed`. This is correct and slow by design. A single wild sample moves the ratio by at most 0.3 × (observed − current) before the clamp.
- Invalid input (NaN, ±Infinity, ≤ 0) is ignored and the previous ratio is returned (`:103-109`), and the test at `:76-83` covers it. `excluded` is ignored too.
- **Store interface** (`:58-61`, synchronous `get`/`set` by tier string): fits design ("in memory, injected for tests"). P3-04's planned `model_tiers` columns have no calibration column, so nothing needs persisting. If persistence is wanted later, a synchronous interface would need a write-behind cache. No change needed now.

## Helpers

- `effectiveWindow = min(contextWindow, detectedContext ?? Infinity)` (`:125-127`). Matches design 7.5.
- `usable = effective − maxOutput − 10%·effective`, floored, clamped at 0 (`:136-138`). The design says "10% margin" without naming the base. Taking 10% of the effective window is the natural reading, and P3-21 states the same formula. It is recorded in the notes. Fine.
- Boundaries tested: `usable(16384, 2048)`, `usable(10000, 1000) = 8000`, output larger than the window gives 0.

## Code quality

Pure functions and in-memory state only, no `any`, named exports only, no `import.meta`, Node 22 safe. The `Result` type is not needed, because nothing here has an expected failure. Invalid observations are ignored.

## Findings

### LOW

- **L1 (`estimate.ts:156-182`, `docs/design.md` 9.5 and 7.5.1, `docs/requirements.md` REQ-PROV-12#3).**
  - The half-window rule and its tolerance (8) and 5% overshoot are invented relative to the design. The notes file records them, but `docs/decisions.md` does not.
  - The design's 9,000 vs 8,194 example contradicts the 60% condition, so it can only be caught by this extra rule.
  - Fix: when merging the notes, add the decision to `docs/decisions.md`, and add a half-window rule to design 9.5 and REQ-PROV-12#3. State it as "within 8 tokens of floor(window/2)+2 and the estimate more than 5% above, without the 60% condition". Change the design 7.5.1 reference to "(2), (3) or the half-window rule". Carry this into P3-07 and P3-20, where `provider_context_overflow` is mapped.
- **L2 (`estimate.ts:125-138`).** `effectiveWindow` and `usable` do not guard against NaN, negative or zero inputs. `usable(NaN, x)` returns NaN (`Math.max(0, NaN)` is NaN). `effectiveWindow(NaN, …)` returns NaN, and a negative `detectedContext` yields a negative window. Fix: treat a non-finite or non-positive `detectedContext` as absent, and return 0 from `usable` when any argument is not finite.
- **L3 (`estimate.ts:73-88`).** `Calibration` has no way to reset a tier. The design clears `detected_context` when the provider, model or `context_window` changes, but a stale ratio from the old model stays until about 10 calls wash it out. Fix: add `reset(tier)` (and a `delete?` on the store), to be called by the tier-change path in P3-04 and P3-08.
- **L4 (`estimate.ts:100`).** `calibrate` returns a fractional number. P3-20 adds `max_output_tokens` and compares budgets, and P3-21 compares with `usable`. Fix: `Math.ceil(rawEstimate * ratio(tier))`, so budgets never under-count. Existing tests that use `toBeCloseTo(1150)` still pass.
- **L5 (`estimate.test.ts`).** Boundary tests are thin in places:
  - ratio rule at estimate 2001 (the first value that fires);
  - half-window tolerance edges (±8 fires, ±9 does not) and the 5% edge (estimate exactly 1.05 × usage does not fire);
  - power-of-two at 2048 (k = 11 positive; only 1024 negative is tested);
  - digit-dense JSON (chars/3 either way);
  - `observe` with Infinity;
  - `usable` with NaN, once L2 is fixed.
- **L6 (`estimate.ts:86`).** `observe(…, { excluded })` makes every caller recompute `detectTruncation(...) !== null` itself, and P3-07 and P3-20 will each repeat that. Optional ergonomics: accept `truncation: TruncationRule | null` or export a small `shouldExclude(check)`. No change is required for approval.

## Fit with later tasks

- P3-20 (`estimate × ratio + max_output_tokens`) needs `estimateTokens`, `calibrate`, and `detectTruncation` followed by `observe`. All are available.
- P3-21 needs `effectiveWindow`, `usable` and `estimateTokens` on per-block segments. All are available (see L2 and L4).
- P3-10 (`probeContext`) does not use this module, apart from `effectiveWindow` for the stored lower bound.
