# Design review, round 4 (final)

Reviewer: independent design reviewer (did not write the design).
Reviewed: current `docs/requirements.md`, `docs/design.md`, `docs/decisions.md` against `docs/BRIEF.md` and the Definition of done in `docs/ORCHESTRATION.md`.
Round: 4.

Verdict: not approved, by one MEDIUM finding. 0 HIGH, 1 MEDIUM, 3 LOW. All three round-3 MEDIUM and all eight round-3 LOW findings are addressed. The one MEDIUM, D4-M1, is a wrong assumption inside the round-4 fix for the context probe: on the server this project targets, a truncated prompt is reported as half the window, not the window. It does not touch any Definition-of-done flow (the e2e configuration passes the probe), and the fix is a few lines in design 9.7 and REQ-PROV-12#3. I looked for other problems in the round-4 changes and in the parts of the design the earlier rounds touched, and found none at MEDIUM or above.

## Round 3 status

| Round 3 id | Status | What I re-read and checked |
| --- | --- | --- |
| D3-M1 probe size and two probes | Resolved for the e2e configuration; see D4-M1 for what the probe stores | There is now one function, `probeContext`, used by Test connection (9.7 item 5), the e2e preflight (2.5), REQ-PROV-12#3, and REQ-TEST-04#1. It sends one prompt of `context_window − 64` tokens, so a server whose window equals `context_window` passes: measured earlier on this host, 16,300 sent gives 16,316 prompt tokens (passes), and the template adds 16, so 16,320 sent gives about 16,336, under 16,384. The e2e preflight (`ANSON_E2E_CONTEXT − 64`) passes on this host. |
| D3-M2 cached-token gate | Resolved | 9.5 now says `usage.input` is the total prompt tokens including cached, no signal is skipped because cached tokens are reported, and calls that trip a rule are excluded from calibration (7.5.1). The unit tests use a fake that reports large `cached_tokens`. Wording risk in D4-L1. |
| D3-M3 draft fallback vs questions | Resolved | 7.4 rule 3 exempts replies whose last non-empty line ends with `?` or where at least half of the bullet or numbered lines end with `?`; REQ-DRAFT-02#4 now reads "unless Anson asked clarifying questions"; unit tests cover a bullet list of questions and a plain-text story. |
| D3-L1 power-of-two false positives | Resolved | Rule (3) applies only when the estimate is at least 60% of the effective window (9.5, REQ-PROV-12#3). |
| D3-L2 stale `detected_context` | Resolved | Cleared by a passing probe or a change of provider, model, or `context_window`; the UI shows it with a "Probe again" button (7.5, 9.7). |
| D3-L3 text drift | Resolved | REQ-TOOL-03#3, design 16.2 (memory tab), REQ-CMD-01#4 (`proposal.create` and `styleGuide.propose` named), `retro_full` and `tools_unavailable` in 5.4, and the `update_style_guide` keyword removed from 7.6. |
| D3-L4 estimator classification | Resolved | Classified by segment type, tool definitions are tool schemas (`chars/4`), and all fitting and budget checks use `estimate × ratio` (7.5.1, 7.7). |
| D3-L5 build-stage native packages | Resolved | The `deps` stage runs `npm ci --ignore-scripts` (17.2). Nothing in the build or the unit and integration tests needs a lifecycle script: `@node-rs/argon2`, `@swc/core`, `sharp`, and the Vite and rolldown binaries come as prebuilt optional packages. |
| D3-L6 retro cap and facilitator | Resolved | The cap counts non-archived items; `retros.facilitator_id` is not null and falls back to the first Owner, which always exists (3.2, REQ-RETRO-02#7, REQ-RETRO-03#1). |
| D3-L7 `reasoning_effort` on other models | Resolved | A 4xx that names `reasoning_effort` is retried once without it and recorded as `reasoningEffortUnsupported` (7.3, 9.7). Scope of the flag in D4-L2. |
| D3-L8 "directly next to" | Resolved | At most 2 words between "sprint" and the keyword, with "start the sprint", "begin sprint", and "complete sprint" as positive cases (7.6 item 4, REQ-CHAT-09#1(d)). |

## What I ran in round 4

One short measurement, because the new probe fix depends on it. It used Ollama's native API with a smaller `num_ctx` on this host, and I restored the default runner afterwards (`/api/ps` shows 16,384 again).

| Window | Prompt sent | Prompt tokens reported |
| --- | --- | --- |
| 8,192 | 6,000 (fits) | 6,000 |
| 8,192 | 12,000 (too long) | 4,098 |
| 4,096 | 3,000 (fits) | 3,000 |
| 4,096 | 8,000 (too long) | 2,050 |
| 16,384 (earlier rounds) | 16,368, 16,384, 20,000 | 8,194 each time |

So when a prompt exceeds the window, Ollama reports the window divided by two, plus 2. It never reports the window itself.

---

## New findings

### D4-M1 · MEDIUM · The probe stores the truncated count as the window, which is half the real window on Ollama
- Location: design 9.7 item 5 ("a server that silently truncates reports about its real window, for example 8,194 ... store `model_tiers.detected_context = usage.input`"), 7.5 "Effective window", 9.5 signal (1); REQ-PROV-12#3.
- Problem: the probe sends `context_window − 64` tokens and, when `usage.input` is below 90% of that, stores `detected_context = usage.input`. The table above shows that a truncating Ollama reports its window divided by two plus 2 (8,194 for a 16,384 window, 4,098 for 8,192, 2,050 for 4,096), so the stored value is about half the real window. The design's own example, 8,194, is the report from a 16,384-token server, not an 8,192-token one. Effect for the case the probe exists for (the default `context_window` of 32,768 against a smaller server): on a server whose window is 16,384, the probe clamps the effective window to 8,194, `usable` is about 5,300, half of it is 2,660, and the 3,600-token minimum fixed part no longer fits, so chat stops with `context_too_small` on a server that would have run chat at its true window. The warning text then tells the user to lower `context_window` "to about N", which makes it worse. The unit test as specified ("a fake server whose window is half must give `ok:false` with the warning") passes against any fake, because the fake reports whatever number the test author chose.
- Fix: do not treat a truncated count as a window. When the first probe fails, run a short descent at 75%, 50%, and 25% of `context_window` (each minus the margin, pass at 90% as before), stop at the first size that passes, and store that size as `detected_context` with the wording "at least N" (a lower bound within about 25%). That is at most 4 calls, and only on failure. In the unit test make the fake server mimic Ollama (report `window/2 + 2` when the prompt is too long) and assert that a fake with a 16,384 window and a 32,768 setting stores a value between 12,000 and 16,384 (the 50% step), and not 8,194. Update the example text in 9.7 and REQ-PROV-12#3.

---

## LOW

### D4-L1 · LOW · "The adapters add a separately reported cached count" could be read as double counting
- Location: design 9.5 (first sentence of the silent-truncation paragraph).
- Problem: for both supported formats (`chat_completions` and `responses`), `prompt_tokens` or `input_tokens` already includes the cached tokens, and `cached_tokens` is a subset reported in a details object. Adding it again would turn Ollama's truncated 8,194 (with 8,193 cached) into 16,387, which hides the truncation again and inflates the budget.
- Fix: say that for these two formats `usage.input = prompt_tokens | input_tokens` unchanged and `usage.cached` is informational only; the add-on applies only to an adapter for a provider that reports cached tokens outside the input count, and the supported formats have none.

### D4-L2 · LOW · `reasoningEffortUnsupported` is stored per provider, but the setting is per tier
- Location: design 7.3 and 9.7 item 7 (`model_providers.capabilities`), `model_tiers.reasoning_effort`.
- Problem: two tiers on one provider can use different models (for example a small triage model with no reasoning control and a planner that has it). A provider-level flag turns the field off for both.
- Fix: store the flag per tier (a `reasoning_effort_supported` column on `model_tiers`, or a key like `capabilities.reasoning[model]`).

### D4-L3 · LOW · The 64-token probe margin is only measured for one chat template
- Location: design 9.7 item 5 ("measured template overhead is 16 tokens"), 2.5 preflight.
- Problem: the margin of 64 leaves 48 tokens beyond `qwen3:14b`'s measured overhead. Other templates add more (the brief's default model, `gpt-oss:20b`, uses a longer system preamble; I could not measure it because it is not installed on this host), so a probe at `window − 64` can overflow on a server whose window equals the setting and report a false failure.
- Fix: use a margin of `max(256, 3% of the window)` and keep the pass threshold at 90%.
