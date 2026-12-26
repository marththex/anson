# P3-40 review A (round 1)

Verdict: APPROVED (0 HIGH, 0 MEDIUM, 4 LOW).

## What I ran (logs in the scratchpad)
- `npm run lint`, `npm run typecheck`: exit 0.
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama -- e2e/ollama/canary.spec.ts`: 1 passed (spec 2.2 s). Preflight line: qwen3:14b, context_window 16384, probe requested 15892 / reported 15919.
- Wrong model (`ANSON_E2E_MODEL=nope:1b`): exit 1, "Model "nope:1b" is not available at ... Run: ollama pull nope:1b"; no app started.
- Truncation (`ANSON_E2E_CONTEXT=32768` against the 16384 Ollama): exit 1 with the exact design 2.5 fix text plus "Probe: requested 31784 tokens, server reported 8194; cause: cut; context is at least 15400."
- Unreachable (`OLLAMA_URL=http://127.0.0.1:1/v1`): without REQUIRE the run exits 0 with "1 skipped" and the message; with `ANSON_E2E_REQUIRE_OLLAMA=1` exit 1.
- `npx playwright test --project=chromium`: 31 passed, no preflight, no ollama spec listed (`--list` shows 31 tests, all in the 7 old files). `--project=smoke --list`: 7 tests, only setup-wizard.
- `npm run check:test-leftovers` after each run: "No test leftovers." No node/postgres process left behind. `check:outbound`: ok.
- Full verify not rerun (the change touches no src/ code; coder reports exit 0).

## Acceptance check
- Env defaults (OLLAMA_URL, ANSON_E2E_MODEL qwen3:14b, ANSON_E2E_CONTEXT 16384, REQUIRE) match; workers 1, timeout 180 s, retries 2 in `playwright.ollama.config.ts`. Not in `verify` (package.json) or CI (`.github/workflows/ci.yml` only calls `npm run e2e`; docker-smoke only `test:e2e:smoke`; `scripts/docker-smoke.sh` the same). Jest `testMatch` does not reach `e2e/`.
- Fix sentence in `preflight.ts:16-19` equals design 2.5 (word for word, ends with the second-Ollama command and `OLLAMA_URL=...11435/v1`).
- P3-10 carry-over: honoured. `PROBE_BUDGET_MS` 900 s is passed as `timeBudgetMs`; the preflight provider has `timeoutMs` 120 000, and `probeCallTimeoutMs()` raises each probe call to max(provider, 600 s) = 600 s, bounded by the budget. The 170 000 ms `timeoutMs` set in `support.ts:59` is only for the app's own chat calls (it matches the 180 s spec limit) and does not affect the preflight. Cause (cut/rejected) is printed; probe errors/timeouts/cancels get their own "no verdict" reason, not the fix text.
- `support.ts` matches the task: seeded DEMO via `startE2eServer`, chat_completions, stream auto, no secret, three tiers, context from env, max_output 2048, effort none, demo-alex Owner.
- Process hygiene: preflight runs before the app starts, so a failed preflight starts nothing; the teardown is returned from globalSetup (Playwright runs it on normal end and on SIGINT, same mechanism as the main global-teardown); `startE2eServer` keeps its own exit-hook and stdin safety nets. I could not send a real Ctrl+C from this shell; reasoning only.
- Browser-launch refactor: logic identical to the old inline code (own Chromium if the build and headless shell exist, else CHROMIUM_PATH, else win32 msedge).
- Logging: preflight/global-setup print only model, window, token counts, ms; no prompts or model text; provider has no key. Probe errors are the redacted `report.error`.
- AGENTS.md/design 2.5/decisions are accurate to the code (one config file, `--project=ollama` only works with `-c playwright.ollama.config.ts`; the plan's `files` list names `playwright.config.ts`, deviation is recorded in the decisions note).

## Findings

### LOW-1 The canary does not prove the run finished ok
`e2e/ollama/canary.spec.ts:44-75`. `run.ts` stores the non-partial assistant message (`onReply`, line ~566) before `end()` closes the `anson_runs` row, so the poll can pass while the run is still `running`, and a later failure (for example the draft-fallback reprompt path) would not be seen. No existing read API lists a run that wrote no events: `GET /activity` only lists runs with events (a "hello" run has none), and `/anson/status` has only budget. The one existing read of run status is `POST /api/boards/:key/anson/runs/:id/cancel`, which for a run that is not `running` returns `{runId, status}` without changing anything (but cancels it if it still runs).
Fix: after the answer is stored and the Send button is enabled again (UI idle), call that route with `answer.runId` and assert `status === 'succeeded'`; or read the `done` status of the message stream. Optional: the current checks already prove provider, tiers, sign-in, streaming and a stored real answer, which is what the task asks of the canary.

### LOW-2 Retries reuse the same app and DB, so stale state satisfies the checks
`canary.spec.ts:44-75`. Globalsetup starts one app for all attempts. If attempt 1 stored an answer and failed later, attempt 2's poll finds the old assistant message at once and `usedTokens > 0` is already true from attempt 1's call (the fresh DB has no `model_calls` from seeding or the preflight probe, so on a first attempt the check is isolated; only retries leak).
Fix: read the message ids (or `usedTokens`) before sending and require a new assistant message / a larger `usedTokens` after.

### LOW-3 Dead code in the failed-start path
`e2e/ollama/global-setup.ts:24-31`. `server` is always `undefined` in the `catch` (the assignment is the call that threw), so `await server?.stop()` never runs. It is harmless because `startE2eServer` cleans up after its own failed start (same assumption as `e2e/global-setup.ts`). Fix: drop the try/catch, or keep it and comment that the start cleans up after itself.

### LOW-4 A hung Ollama is reported as unreachable
`preflight.ts:21,37-40`. `GET /models` has a 10 s timeout and a timeout is classified `unreachable`, so an Ollama that accepts the connection but does not answer (for example busy loading a model) skips the run silently unless REQUIRE is set. REQ-TEST-04 says never skip silently when Ollama is up but misconfigured. Fix: treat a timeout (`TimeoutError`) as `bad` ("answered nothing within 10 s") and only connection errors (ECONNREFUSED/ENOTFOUND/fetch failed) as unreachable; or raise the timeout.
