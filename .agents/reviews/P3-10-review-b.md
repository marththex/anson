# P3-10 review B (independent)

Scope: uncommitted change for P3-10 (probe.ts, test-connection.ts, their tests, test/support/provider-runtime.ts, the `ModelResponse.effort` / `schemaBySetting` additions in types.ts and model-client.ts, design 9.2 / 9.7). Review A files were not read.

Checks run: `npx jest src/server/providers` (12 suites, 1242 tests, all pass); `eslint` and `prettier --check` on every changed file (clean); `tsc --noEmit -p tsconfig.server.json` (clean). No DB tests, no `verify`. A one-line node probe confirmed `AbortSignal.timeout(NaN | -1 | 2**32 | Infinity)` throws `ERR_OUT_OF_RANGE` (used in finding L1).

## Verdict
0 HIGH, 1 MEDIUM, 8 LOW. Every acceptance line and carry-over (P3-01, P3-07 L3, P3-09 L10) is met. The probe logic, the 90% line, the step-down, the capped size, the cancel and time budget, and the shared-tier carry rules are well built and well tested. The MEDIUM is a false "tools unreliable" verdict stored after a transient HTTP error. The report shape fits P3-11 and P3-31 without a rewrite.

## MEDIUM

### M1. A transient HTTP error in a tool trial is stored as "tool calls unreliable"
- `src/server/providers/test-connection.ts:161-168` (`endsTest`) and `:310-316` (`failedTrial`).
- A trial failure is `inconclusive` only for auth, timeout, status-less (network) and cancel. A 429 (after the client's retries), 408, 500, 502, 503 or 504 has a status, so it is a plain failed trial.
- Scenario: OpenRouter, a free-tier or rate-limited provider, or a proxy that returns 502 for a moment. Trial 1 passes, trials 2 and 3 get 429. The check finishes `conclusive` with `passed = 1`, which sets `warn: 'unreliable'`, adds the "does not make tool calls reliably" warning and stores `capabilities.toolCallsReliable = false`. Three 429s in a row store `false` with `passed 0`. The rate limit says nothing about the model, but it is persisted as a model property, and a fully rate-limited run also leaves the other checks running slowly through the client's backoff.
- The schema check already treats a non-`provider_bad_output` error as inconclusive (`:421-432`), so the tool check is inconsistent with it.
- Fix: in `failedTrial`, mark `inconclusive` for every error that is not a model-behaviour failure. That means anything except `provider_bad_output`, and 4xx statuses other than 408 and 429 (a 400 or 404 about `tools` is a real "does not support tools"). Concretely: `status === undefined || status === 408 || status === 429 || status >= 500 || code === 'provider_auth' || code === 'provider_timeout' || cancelled`. Add the same to `endsTest` for the plain call, so that 429 and 5xx on the plain call end the test (nine slow calls on a throttled key give nothing). Add tests: trial 2 gets 429 gives `inconclusive`, no warning and no `toolCallsReliable`; a 502 on the plain call skips the rest.

## LOW

### L1. `probeContext` can throw on an out-of-range `timeBudgetMs`
- `src/server/providers/probe.ts:192` calls `AbortSignal.timeout(options.timeBudgetMs ?? ...)` with no clamp. `test-connection.ts:675` forwards `options.probe.timeBudgetMs` unclamped (the test's own budget is clamped in `withBudget`, `:567`).
- NaN, a negative, Infinity or a value above 2^32-1 throws `ERR_OUT_OF_RANGE`. That breaks the "never throws or rejects" contract at `probe.ts:201`. The caller is internal, so the risk is small.
- Fix: clamp as `withBudget` does (finite and above 0, else the default; at most 2,147,483,647).

### L2. A reasoning model's "length retry" sends the probe prompt twice, and `calls` and the cost text do not say so
- `model-client.ts` `complete()` (~line 640): a reply with `finish: length`, no text and no tool call is asked again with the limit doubled, the same huge prompt.
- The probe sends `maxOutputTokens: 1` with effort `none`. A model that does not honour `none` (for example gpt-5 or o-series via Chat Completions: a 400 for the value, then the retry without effort, which reasons and spends its 1 token) gives an empty `length` reply. The prompt is then billed twice per probe step. `ContextProbeReport.calls` counts 1, and `PROBE_COST_WARNING` says "up to four".
- `callOnce` correctly reads `discardedUsage[0]`, so the verdict is right; only cost and accounting are off.
- Fix (smallest): word the cost text "up to four, or eight if the model uses its one output token thinking". Better: a `ModelCallConfig` or request flag `noLengthRetry` that the probe sets. If neither is done, say so in `docs/decisions.md`.

### L3. The "cut" warning is wrong for a provider that rejects with an error
- `probe.ts:50, :295`: a first-probe `provider_context_overflow` (OpenAI, Azure, vLLM 400 `max_model_len`, OpenRouter) is treated as a failed size and gets "The server cut the prompt; ... Raise OLLAMA_CONTEXT_LENGTH ...". That server did not cut anything, and the advice names Ollama.
- The step-down value and `detectedContext` are right, and the design fixes this text word for word, so a text change needs a design change.
- Fix: keep the text for a truncation (reported count below 90%). For a rejection use "The server refused the prompt as too long; its context is at least {n} tokens. Set context_window to about {n}." (add to design 9.7 and to the test that compares). Alternatively record `cause: 'cut' | 'rejected'` on the probe report so P3-31 can choose the wording.

### L4. A probe that falls short only because of a slow server gives no hint
- The per-call `provider.timeoutMs` (default 120 s) is not raised for the probe, while `DEFAULT_PROBE_BUDGET_MS` is 300 s. A local model on CPU or a small GPU that needs more than 120 s to read a 30k-token prompt ends the probe with the plain "timed out" error and no verdict (correct, nothing stored).
- Fix: the probe's `config.provider.timeoutMs` could be `max(timeoutMs, budget)`, or the error could say "raise the provider timeout". Doc-level; the Ollama e2e preflight (P3-40) will hit this on slow hosts.

### L5. A schema check cut by the output limit is stored as `jsonSchemaMode: 'failed'`
- `test-connection.ts:421-460`: native and prompt-only both ending in `provider_bad_output` count as a learned `failed`, even when the cause is `finish: 'length'` (a reasoning model against a small `maxOutputTokens`). The tool check already treats the length case separately.
- Fix: if either error has `finish === 'length'`, return `inconclusive: true` with `conclusive: false` and an error that names the output limit. A test is also needed.

### L6. `runTierTests` details
- `:778-808`: only an all-three-the-same mapping tests once. Two tiers on one model plus one on another run three full tests (nine calls each). Group by `providerId + model` and carry within the group (the carry rules already exist).
- `:784`: after the budget ends or a cancel, tiers that were not reached are omitted from the result (no entry). P3-31 would show nothing for them. Return a `cancelled` or `timedOut` skipped report for each, or document it.
- `:792-806`: in the shared case every tier's report is a shallow copy, so `contextProbe` (run for the head's `context_window`), `warnings` and `capabilities` are the same objects, and a tier with a different window still shows the head's probe numbers. Drop `contextProbe` (or add `forContextWindow`) for tiers whose window differs, and copy the arrays.

### L7. Notes for P3-11 and P3-31 (nothing to change in P3-10)
- The effort and schema memory the test clears is scoped to the head tier (`memoryScope(config)` includes `tier`, and the client memos are keyed by tier). With a shared test, the other tiers' in-process "prompt_only" or "unsupported" memory is not cleared by the test, although their `tierUpdate` says `native` or `supported`. P3-11's carry-over (clear both memories on every tier update) covers it; P3-11's test should assert that for the non-tested tiers.
- With two tiers on different models of one provider, each report carries its own `capabilities`; the P3-11 merge rule (review A carry-over) is what keeps the last report from winning.
- A probe-only path ("Probe context size" button, design 9.7 item 5) has no wrapper that turns `ContextProbeReport` into `{contextProbe, warnings, tierUpdate.detectedContext}`; P3-11 must build that from `detectedContext` (a few lines).

### L8. A `step` percentage does not mean "percent of the setting" when the first size was capped
- `probe.ts:103-105, :254-257`: with a window above about 2.7M the steps are 75, 50 and 25% of the capped size, but `step` is documented as a percentage of `context_window`. The stored value is right (the size sent). Say it in the doc comment, or in the UI avoid showing the percent.

## Angle notes (no finding)
1. Real-world: Ollama truncation (window/2 + 2) is caught at the 50% step; a hard-error server (OpenAI, Azure `context_length_exceeded`, vLLM `maximum context length`, LM Studio "context size has been exceeded", llama.cpp "exceeds the available context size", Gemini "exceeds the maximum number of tokens", OpenRouter "maximum context length") all classify as overflow in `errors.ts` and step down. A TPM 429 is excluded by `RATE_LIMIT_WORDING` and stops the probe with an error (no verdict). The 9-call test is cheap (about 12 short calls with the 3 tool trials of 2 calls each); the probe cost is shown (P3-31 carry-over). The tool prompt "Call record_number with n=42." with a tool-result round trip is robust for any tool-capable model; a model that calls the tool again instead of replying is the only known miss, and that is a fair "unreliable".
2. Fitness: the report is typed, JSON-safe and complete (`capabilities`, `tierUpdate` with absent / null / value semantics, `inconclusive`, `cancelled`, `timedOut`, `bySetting`, `sharedWith`). Messages are fixed sentences or the redacted provider status message; the error path never copies a reply body or model text (`parseStructuredText` names only issue codes and paths; `errorInSuccessfulReply` has a fixed message).
3. Robustness: probe prompt is at most 2,000,000 repeated words (8 MB string, one body, at most four sequential calls); `maxRetries: 0`; cancel and budget end an in-flight call; nothing logs. A provider can only misreport usage or tool calls, and the effect is limited to the capability flags of its own provider row (no code path takes an action from them besides choosing a schema mode and warning the Admin). M1 is the one case where an honest transient error produces a false flag.
4. `ModelResponse.effort` / `schemaBySetting`: correct on `complete`, `stream` `done` (`stamped` at the done event), the effort fallback (`effortLeftOut` set before the retry), the schema fallback, and the length retry (the second reply is stamped with its own call's info). `schemaBySetting` is only set when a schema was requested. Ordinary calls only gain the extra `effort` property.
5. Tests: behaviour-based, deterministic (a fake server on loopback, the retry sleep stubbed), mutation-resistant at the 90% boundary and in the two-run effort retest. The only wall-clock tests are the 120-150 ms budgets against a 3 s delayed fake with a 2.5 s ceiling, and the poll-until-request cancel loop; both have wide margins.
6. AGENTS.md: named exports, `interface` for shapes, no `any`, no `import.meta`, `.js` specifiers, no Node-24-only APIs (`AbortSignal.any` and `AbortSignal.timeout` are Node 20+), prettier and eslint clean.
