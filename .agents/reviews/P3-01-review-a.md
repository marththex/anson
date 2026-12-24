# P3-01 review (a)

Verdict: approved. 0 HIGH, 0 MEDIUM, 4 LOW.

Scope: `git diff docs/design.md docs/requirements.md docs/progress.md`. It touches 16 lines of design.md, 3 of requirements.md and 1 of progress.md. I found no unrelated edits.

## Acceptance
1. D4-M1 is met.
   - design 9.7 item 5 (design.md:984), 7.5 "Effective window" (design.md:772), 9.5 signal (1) (design.md:957) and REQ-PROV-12#3 (requirements.md:588) all say: never store the truncated count, a truncating Ollama reports about window/2 + 2, step down to 75/50/25% each minus the margin with a 90% pass, store the first passing size as "at least N".
   - Both the plan verify command and `prettier --check` pass.
   - 8,194 now appears only as the truncated report of a 16,384 server (9.7 item 5) and in the power-of-two rule example (9.5, REQ-PROV-12#3).
2. D4-L1 is met. design.md:957 says `usage.input` equals `prompt_tokens` or `input_tokens` unchanged, `usage.cached` is informational only, and adding applies only to an adapter that reports cached tokens outside the input count (none supported).
3. D4-L2 is met.
   - design 7.3 (design.md:667), 9.7 item 7 (design.md:986) and the `model_tiers` table (design.md:234, `reasoning_effort_supported bool null`) now store the flag per tier.
   - REQ-PROV-04#3 (requirements.md:549) is updated too.
   - The `model_providers.capabilities` list no longer carries `reasoningEffortUnsupported`.
   - `grep reasoningEffortUnsupported` matches only the sentence that says it is moved.
4. D4-L3 is met.
   - The margin is `max(256, 3% of the window)` in 9.7 item 5, the 2.5 preflight (design.md:181), the summary table (design.md:1541), REQ-PROV-12#3 and REQ-TEST-04#1 (requirements.md:1017).
   - "16-token template overhead ... for one template only" is stated in 9.7 and 2.5.
   - No `− 64` is left in design.md or requirements.md. One stale one remains in the historical log, decisions.md:59.
5. The progress.md known-issues line (progress.md:39) is added, and it says the code follows in P3-04, P3-06 and P3-10. The old open-issue lines (D4-M1 at 37, D4-L1 to D4-L3 at 38) are left unchanged, so the file now has an "open" entry and a "fixed in docs" entry for the same finding. This is acceptable because the acceptance line asks for an added line.

## Math (each number checked)
- Margin: 3% of 16,384 = 491.52, which is above 256, so the margin is 492 (rounded up or to nearest). 16,384 − 492 = 15,892. The template adds 16, so 15,908 < 16,384 fits. The 90% pass line is 14,303. Correct.
- Step sizes for a 32,768 setting: the margin is 983.04, so 984. 100%: 31,784. 75%: 24,576 − 984 = 23,592. 50%: 16,384 − 984 = 15,400. 25%: 8,192 − 984 = 7,208.
- A 16,384 server truncates the first two probes (it reports 8,194, below 90%). The 50% probe of 15,400 + 16 = 15,416 fits and passes, so it stores 15,400 or 16,384. Both lie in the expected 12,000 to 16,384.
- Truncated report: window/2 + 2 = 8,194 for 16,384. This agrees with the D4 table and plan.md:948.
- "At most four calls" = the first probe plus three step-downs. Correct.

## Contradiction grep
No remaining contradictions in design.md or requirements.md.
- `detected_context`: every site agrees.
- `cached` / `usage.input`: design.md:928 (`input = total prompt tokens, cached ones included`) is true for both formats and consistent with the new text. It is not a contradiction (see L2).
- `probeContext` sites: 181, 903, 984, 1541, REQ-PROV-12#3 and REQ-TEST-04#1 all use the same function and margin.

## Coder addition (no step passes: store nothing, warn "under 25% of the setting")
Sensible, and consistent with REQ-PROV-12 and REQ-PROV-09, where the probe only warns. A value below 25% has no useful lower bound. The runtime ratio and power-of-two rules still catch truncation. It is not contradicted by the UI text (the "Probe again" button and the warning are generic). See L3 and L4 for the small gaps.

## Findings (all LOW)
- L1: design.md:957. The new sentence starts with a lowercase "for" after "three signals.". Capitalize it.
- L2: design.md:984 (and 7.5, design.md:772) says "that size is stored" and "first passing size". It does not say whether this is the prompt size sent (for example 15,400) or the step size (16,384). The sent size is the true lower bound, since the step size can overstate the window by up to the margin. Both satisfy the 12,000 to 16,384 test. Say "the number of tokens sent in the passing probe (or its `usage.input`)". Related: design.md:974 `contextProbe: { requested; reported; ok; warn? }` has no field for the stored value or the step reached. P3-10 and the UI ("shows `detected_context` as at least N") will have to invent one. Consider adding `detected?: number`.
- L3: design.md:984. The no-step-passes branch does not state `ok:false`, and it does not say whether an older stored `detected_context` is kept or cleared. A stale value would be kept, because the text says "nothing is stored" and only a passing probe clears. Recommend: keep it, or clear it, but say which.
- L4: The plan's P3-10 text (plan.md:1048) says the warning tells the user to "set `context_window` to about the first passing size". The design warning (design.md:984) says "Raise OLLAMA_CONTEXT_LENGTH (32768 or more) or lower context_window" and gives no number for `context_window`. This is fine, and arguably better (the D4 review said "to about N" misled), but the coder of P3-10 sees two wordings. Also decisions.md:59 still says `context_window − 64`. That entry is a dated historical record and line 75 supersedes it.

Also unspecified (not needed): rounding of 3% (ceil vs nearest gives 492 either way for the default), and whether the preflight runs the step-down (design.md:181 only needs the first call).
