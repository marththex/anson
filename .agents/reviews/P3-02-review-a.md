# P3-02 review A: fake LLM server for tests

Reviewer: a. Scope: `test/support/fake-llm.ts`, `test/support/fake-llm-scripts.ts`, `test/integration/fake-llm.int.test.ts`, `scripts/e2e-server.ts`, `.agents/notes/P3-02-decisions.md`.

**Verdict: not approved. 0 HIGH, 1 MEDIUM, 13 LOW.** The MEDIUM is a one-line fix in the Responses output builder.

## Commands run

| Command | Result |
|---|---|
| `npx jest test/integration/fake-llm` x3 | 48/48 pass each time (about 0.85 s) |
| `npx jest test/integration/fake-llm --detectOpenHandles` | 48/48 pass, no open-handle report |
| `npm run e2e:server -- --self-test` | ok (rebuilds app) |
| `npm run e2e:server -- --self-test --no-build --fake-llm-port 57513` (flag is `--fake-llm-port`, env `ANSON_E2E_FAKE_LLM_PORT`) | ok |
| Scratch script (scratchpad, not in repo) calling `startE2eServer` with that port | `fakeLlmUrl http://127.0.0.1:57513/v1`; POST `/v1/chat/completions` returned 200 with "Fake model reply."; after `stop()` the port refused connections |
| `npm run check:test-leftovers` | "No test leftovers." (after the self-tests and after the Playwright run) |
| eslint on the 4 changed files | clean |
| prettier --check on the 4 changed files | clean |
| `npm run typecheck` | clean |
| `npx jest scripts/dev-support` | 17/17 pass |
| `npx playwright test e2e/setup-wizard.spec.ts` (`ANSON_E2E_BUILD=0`) | 4/4 pass, so Playwright's loader resolves the new `scripts/e2e-server.ts` -> `test/support/fake-llm.js` import |

`npm run verify` was not run, as instructed. The built-in `--self-test` does not probe the fake or check that its port is freed. I checked both with the scratch script.

## Scratch probes (against the real code)

- **Use counts:** `times:1` script answers once, then 500. After `reset()` it answers again (`requests.length` 1, `index` 0). `setScripts` also resets use counts.
- **Body size:** a 100 MB request body was read and recorded. There is no limit.
- **Bad bodies:** an empty body and invalid JSON both get 400 `invalid_request_error` with "request body is not valid JSON". A `[]` body is accepted and goes to matching.
- **Binding:** loopback only. A connection to `::1` is refused.
- **`stop()`:** returns in about 1 ms with a client that sent half a body and stalled.
- **Reasoning-only length reply:** see M1.

## Findings

### MEDIUM

**M1. Responses reply with reasoning only and `finish: 'length'` carries an empty `message` item** (`fake-llm.ts:365`, condition `r.text !== '' || r.toolCalls.length === 0`).
Scenario: the design's length case (9.5 "Length finishes", REQ-PROV-11.3). A reasoning model spends its output tokens. The scripted reply is `{reasoning:[{text:'t'}], finish:'length'}`. Verified output:

```
[{"type":"reasoning",...},{"type":"message","status":"completed","content":[{"type":"output_text","text":""}]}]
```

The real API in this case returns `status:"incomplete"` with only the reasoning item in `output`, and no message item. An adapter that reads `output.find(message).content[0].text` passes against the fake and throws in production on exactly the case the design retries with doubled `max_output_tokens`. The Chat Completions side is right: `content:""`, `finish_reason:"length"`.
Fix: push the message item only when `r.text !== ''`, or when there is nothing else in the output (no reasoning and no tool calls). This applies to the JSON body and to the stream frames, which both go through `responsesItems`. Add a test for the reasoning-only length reply (JSON and SSE) that asserts `output.map(type)` equals `['reasoning']`.

### LOW

**L1. Chat stream chunks never carry `usage: null`** (`fake-llm.ts:320-345`). With `stream_options.include_usage`, real servers put `"usage": null` on every non-final chunk and the usage on a final chunk with `choices: []`. The fake omits the key until the last chunk. An adapter that does `'usage' in chunk` or `chunk.usage !== undefined` would behave differently in production. Fix: when `includeUsage`, add `usage: null` to the per-delta chunks.

**L2. Stream framing is always the friendly form** (`fake-llm.ts:331-342`, `serializeFrame` 562-566, `chunkString`).
- A tool call is always sent as an opening delta (`id`, `name`, `arguments:""`) followed by argument pieces, and always with `index`. Ollama and vLLM style servers send name and full arguments in one delta, and some omit `index` or `id`.
- Each frame is written in its own `res.write`. The fake never splits a frame across writes, never uses `\r\n`, never sends `:` comment lines or multi-line `data:`.
- Design 9.4 lists exactly these (CRLF, multi-line data, comments, NDJSON buffered across chunks). P3-08 can test them only with synthetic strings.
- Fix (optional, small): reply options `toolCallStyle: 'single'`, `splitFrames: true` (write each frame in two halves with a `setImmediate` or short delay), `eol: '\r\n'`, `keepAliveComments: true`. Otherwise record in `decisions.md` that P3-08 covers these with unit strings.

**L3. Responses stream and status details differ from the real API** (`fake-llm.ts:409-503`).
- No `response.in_progress` event after `response.created`.
- The reasoning item in `response.output_item.added` already has `encrypted_content` (line 421 spreads `item`). The real API sends it only on `output_item.done` and in `response.completed`. An adapter that reads it from `added` would pass here and get nothing in production.
- `finish: 'filtered'` yields `status: completed` with `incomplete_details: null` (line 405). Real: `incomplete` with `{reason:'content_filter'}`.
- No `response.failed` or `error` event for an in-stream failure.

**L4. Ollama native streaming differs from real Ollama** (`fake-llm.ts:513-560`). `thinking` is emitted only on the final non-done frame (`withTools` is false for text frames). Real Ollama streams thinking tokens first, then content. Tool calls come as an extra `done:false` frame, which matches. Fix: emit thinking pieces as `message.thinking` frames before the content frames.

**L5. An unmatched request is a 500, which real clients retry** (`fake-llm.ts:844-853`). Design 9.5 retries 5xx with exponential backoff, so a missing script shows up as seconds of retries, several `unmatched` records, and a final `provider_error` whose body prefix is cut at 300 characters. A 4xx has its own hazards: the 400 schema fallback (9.3) triggers if the message mentions "schema". The decision is defensible, but nothing makes a test fail on it. The notes file says "fails loudly", and the test file never asserts `fake.unmatched` is empty in `afterEach`. Fix: add a `failOnUnmatched` option (default true) under which `stop()` rejects with the `unmatched` descriptions, or export `assertNoUnmatched()`, and use it in the suite's `afterEach`.

**L6. No request body size limit** (`readBody`, `fake-llm.ts:575-582`). Verified: 100 MB accepted and recorded. It is loopback test code, but a runaway test then grows memory without bound. Fix: cap at, say, 32 MB, destroy the request and answer 413.

**L7. Small API and doc gaps** (`fake-llm.ts:896-909`).
- `addScript` can only append, so it can never override an earlier catch-all. The first-match-wins order is asserted by a test but not documented on `FakeLlm.addScript`.
- `reset()` keeps scripts and the window, but restarts `requests.length` at 0, so request ids (`call_0_0`, `chatcmpl_fake_0`) repeat across a reset. The doc comment says only "requests and use counts".
- Fix: document both, and optionally add `addScript(script, {first: true})`.

**L8. Error defaults are generic** (`fake-llm.ts:706-712`). `code` is `String(status)` (for example `"429"`). Real bodies use `code: 'rate_limit_exceeded'`, `'invalid_api_key'`, `'context_length_exceeded'`, or null. Scripts can override with `body`, so this is only a default. An adapter that maps `error.code` can be tested only with explicit bodies. Suggest a `code` option on `FakeLlmError` and a few helpers (`contextOverflowReply`, `authErrorReply`).

**L9. No `GET /v1/models`** (`fake-llm.ts:786`). Anything that lists models answers 404 with `fake_llm_not_found`. Likely needed by P3-10 or the e2e flow. Fine to defer; mention it in the notes.

**L10. e2e wiring is easy to misread** (`scripts/e2e-server.ts:36-47`, `scripts/dev-support.ts:78`, header comment on line 4).
- `startE2eFakeLlm(undefined)` returns undefined, so no e2e run has a fake unless a port is passed (`e2e/global-setup.ts` passes `undefined`). Design 2.4 says the e2e server has a fake LLM on a second port, and the `dev-support.ts` comment still says "undefined means a free one when it exists".
- The READY JSON key `fakeLlmUrl` holds the `/v1` base, while `FakeLlm.url` is the origin.
- Fix: say in the JSDoc and the notes that a fake exists only when a port is given, update the `dev-support.ts` comment, and either rename the key (`fakeLlmBaseUrl`) or document it.

**L11. Reset test does not check what its name claims** (`fake-llm.int.test.ts:763-773`). It asserts `requests` and `unmatched` are empty after `reset()`. Nothing asserts that use counts (`times`, reply lists) restart after `reset()` or `setScripts()`, which is the cross-test leak risk. I checked manually that it works. Add a test with `times:1` and a two-reply list, call `reset()`, and expect the first reply again.

**L12. Several accepted behaviours are exercised but not asserted** (`fake-llm.int.test.ts`).
- The default error body shape `{error:{message,type,code}}` is asserted only for `message` (469-474). The 429 default `type: 'rate_limit_error'` is never checked.
- The invalid JSON test asserts the status 400 only, not the clear message (495).
- The length finish on Responses (429-435) asserts only the last event type, not `status:'incomplete'`, `incomplete_details.reason`, or usage.
- `disconnectAfter: 0` is tested only for a JSON body. The stream case (headers never flushed, so the client sees a reset before any response) and the NDJSON and Ollama endpoints are not tested.
- Ollama: no test for `done_reason`, `eval_count`, `stream:false` tool calls, or truncation on the streaming path.
- A small Ollama-mimic `/v1/responses` boundary case: `window+1` is tested only for the Responses format and `window` exactly only for Chat.

**L13. Test timing details** (`fake-llm.int.test.ts:526-546, 559-560`). The `<1500` ms bound against a 150 ms abort and the `>=100`, `>=150` lower bounds are safe margins (the lower bounds sit well under the configured delays), so I do not expect flakes. The `stop()` test polls up to 1 s for two requests to arrive, then asserts `toHaveLength(2)`. On a very loaded runner that could fail. Fix: poll up to 5 s. Three runs plus a `--detectOpenHandles` run were stable.

## Checks that passed (evidence)

1. **Protocol fidelity.**
   - Chat non-stream: `choices[0].message` has `content` (null when empty and tool calls exist) and `tool_calls[]` with `id`, `type:'function'`, `function{name, arguments:string}`. `finish_reason` is `stop`, `tool_calls`, `length` or `content_filter`. Usage has `prompt_tokens`, `completion_tokens`, `total_tokens` and `prompt_tokens_details.cached_tokens`. All correct.
   - Chat stream: first chunk `{role, content:''}`, deltas with `index`-keyed `tool_calls`, a finish chunk with `delta:{}`, a usage chunk with `choices:[]` only when `stream_options.include_usage` is true, then `data: [DONE]` (see L1, L2).
   - Responses non-stream: `output[]` with reasoning, message and function_call items (`call_id`, string `arguments`). `encrypted_content` appears only with `include: ['reasoning.encrypted_content']`. `status` and `incomplete_details` are correct, except the cases in M1 and L3. Usage has `input_tokens`, `output_tokens` and `input_tokens_details.cached_tokens`.
   - Responses stream: typed events named by `event:` with a matching `type`, increasing `sequence_number`, no `[DONE]`, and `response.completed` carrying the full response with usage. `response.incomplete` is sent for length.
   - Ollama `/api/chat`: `message`, `done`, `done_reason`, `prompt_eval_count`, `eval_count`, `tool_calls[].function.arguments` as an object. NDJSON by default, JSON with `stream:false` (L4).
   - Errors: `{error:{message,type,code}}`, `Retry-After` as seconds or an HTTP date (L8).
2. **Ollama mimic.**
   - `ollamaReportedPromptTokens` is `floor(window/2)+2`. The tests assert 8194, 4098 and 2050, on Chat, Responses, and `/api/chat`.
   - The condition is `promptTokens > window`, so a prompt exactly at the window reports the real count. This is the right boundary: Ollama truncates when the prompt is longer than `num_ctx`, and D4-M1 says "exceeds". It is covered by a test.
   - The counter is `countTokens` (default `ceil(chars/4)`, documented, replaceable), and it is independent of P3-03. A repeated " the" prompt counts as one token each, which matches design 9.7's probe arithmetic. `cached_tokens` is clamped to the reported prompt count.
   - `reply.usage.promptTokens` overrides truncation, so "capped `prompt_tokens`" fake cases (design 9.5) are possible.
3. **Matching determinism.** First match wins in array order. `times` stops a script from matching and falls through to the next. A reply list advances per match and its last entry repeats. A reply factory gets the use count. All are tested, and the behaviour was probed by hand. Unmatched requests get a 500 `fake_llm_unmatched` naming index, path, format, tools, tool-result count and last user text, and are recorded in `unmatched` (L5). `reset()` and `setScripts()` zero use counts (probed; test gap L11).
4. **Robustness.**
   - `stop()` aborts a shared `AbortController` (which ends hung and delayed handlers), destroys every tracked socket, closes the server, and is idempotent. Verified with hung and delayed requests, and with a client stalled mid-body (about 1 ms).
   - `--detectOpenHandles` is clean.
   - `disconnectAfter` destroys the socket: after N stream frames, or after half a JSON body with a full `Content-Length`. The client's `res.json()` rejects.
   - The server binds `127.0.0.1` only (IPv6 refused).
   - Malformed JSON gives a 400 with a clear message.
   - No body limit (L6).
5. **Boundaries.**
   - `tsconfig.test.json` includes `test/**` and `scripts/**`, so the import typechecks.
   - ESLint passes with no restricted-import hit.
   - `tsconfig.server.json` includes only `src/server` and `src/shared`, so the fake is not in the production build. `dist/` has no fake-llm output.
   - `.dockerignore` excludes `test` and `scripts`.
   - The fake uses only `node:` built-ins, so `check:prod-deps` is unaffected.
   - No outbound network calls: the only network use is the loopback listener.
   - Playwright loading was confirmed by the 4-spec run.
6. **Test quality.** 48 tests assert wire shapes, reassembled stream content, usage numbers, recorded bodies, the pass-back of reasoning items in the next request, matching and mimic numbers, and `stop()` behaviour. No snapshots. The only sleeps are the short delays that the delay tests need. Gaps are in L11 to L13.

## Required for approval

Fix M1 and add its test. The LOW items can go into later tasks' acceptance criteria as carry-overs: L1, L2 and L3 to P3-06 to P3-08, L5 and L9 to P3-10, and L10 to the first e2e task that uses the fake.
