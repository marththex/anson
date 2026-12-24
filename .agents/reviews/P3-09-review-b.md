# P3-09 review B (strict schemas, structured-output fallback, length retry)

Verdict: **not approved**. 0 HIGH, 2 MEDIUM, 11 LOW.

`npx jest src/server/providers`: 10 suites, 969 tests pass. I also ran probes from the OS temp dir (deleted afterwards) against `toStrictSchema`, `parseStructuredText`, `extractJson` and a real `ModelClient` over the fake server.

What is solid:
- `toStrictSchema` output for the common Zod shapes is accepted by OpenAI strict mode, Azure, Ollama, vLLM, LM Studio and Groq. The shapes I checked:
  - optional nested object, optional enum (`null` in both `type` and `enum`), optional union, array of objects;
  - discriminated union, nullable, recursion through `$ref:'#'`;
  - `format` allowlist, `additionalProperties:false` and `required` on every object, root must be an object.
- The `SCHEMA_MENTIONS` list gets the real wordings: OpenAI/Azure "Invalid schema for response_format" and "Invalid parameter: 'response_format' of type 'json_schema'…", Groq "…response format `json_schema`", LM Studio "'response_format.type' must be…", Ollama "invalid JSON schema in format". 401/403/408/429 and echoed bodies do not trigger it.
- The fallback loop terminates: each rejection flips a flag that was true, so at most 3 requests, plus at most 2× for the length retry. The stream retry yields exactly one terminal event, and `break` out of the inner `for await` runs the generator's `finally` (`source.cancel()`).
- Error messages carry paths (masked unless identifier-like, cut to 40 characters) and Zod issue codes only. No model text or values reach them.
- JSON extraction is cheap on hostile input: 2M `{`, 200k nested objects, 500k "```a" lines and a 1M-backslash string each took under 40 ms. `balancedObject` is capped at 8 starts.
- The prompt block holds only the caller's schema, which comes from code.
- AGENTS.md code rules are met: named exports, interfaces, no `any`, `.js` specifiers, no `import.meta`.

## MEDIUM

### M1. `omit_fields` or `extra_body` that decides the schema field leaves the schema nowhere
`src/server/providers/model-client.ts:456` (`sendSchema`), `:359` (`promptOnlyRequest` is used only when `sendSchema` is false), `:376-381`.

Scenario:
1. An admin sets `omit_fields: ["response_format"]`. This is the natural manual switch for a provider whose native schema mode is broken.
2. A Responses provider has `extra_body: {"text": {"verbosity": "low"}}`, a common GPT-5 setting. `extra_body` replaces `text` one level deep, so `text.format` is lost.
3. In both cases `sendSchema` stays true, so `adapter.buildBody` gets the request with `responseSchema`.
4. `applyBodyOverrides` then removes or replaces the field.
5. The model gets no schema at all: not native, and no `OUTPUT FORMAT` block.

Probe: Chat provider with `omitFields:['response_format']` and `responseSchema` sent the body `{"model":…,"messages":[system "You are a test assistant.", user],"max_tokens":256,"reasoning_effort":"low"}`. The contract test (`format-contract.ts:645-672`) pins "no schema field" but never checks the prompt.

The model then answers free text or free-form JSON, Zod fails, and the agent loop burns its retry and tier-up.

Fix: in `withFallbacks`, start with `sendSchema = false` when `omitFields.includes(schemaKey) || schemaKey in extraBody`. A request with a schema then always gets it either natively or in the prompt. Add a contract case asserting `inPrompt(...)` for both settings. Do not call the handler for this: it is configuration, not a learned provider limit.

### M2. Usage of discarded attempts is invisible (P3-20 budget, REQ-PROV-11#3)
- `model-client.ts:525-531` (`complete`): the first empty/cut reply is dropped and only `second` is returned. If the second is also cut, `LENGTH_MESSAGE` carries no usage.
- `model-client.ts:608-623` (`stream`): the first `done.response.usage` is swallowed, and the final `error` event has no usage either.
- `structured.ts:159-161`: when parsing or validation fails, `completeStructured` returns `err(...)` and the `ModelResponse` with its usage is gone.

The cut first reply is the most expensive call, since it spent the whole output limit thinking. The agent loop's same-tier retry and tier-up (P3-20, designed around `completeStructured`) are also failed-validation calls. All of it is real spend that the per-run and per-day budgets (`budget_run_tokens`, `budget_day_tokens`) cannot count. Summing usage into `response.usage` is not an option: `usage.input` feeds the ratio, power-of-two and half-window overflow rules and the calibration.

Fix, before P3-20 builds on this:
- Add `retriedUsage?: ModelUsage` (or `attempts: ModelUsage[]`) to `ModelResponse`.
- Add `usage?: ModelUsage` to `ModelError` for `provider_bad_output` from the length retry.
- Add the same to the `error` stream event.
- Make `completeStructured` return the response, or at least its usage, on a parse failure. For example `Result<…, ModelError & { response?: ModelResponse }>`.

## LOW

### L1. A whitespace-only streamed delta is duplicated on the length retry
`model-client.ts:238-242` and `:608-621`. `isEmptyLength` uses `text.trim() === ''`, but a stream that sent `"\n\n"` text deltas (typical for a reasoning model right after `</think>`) and was then cut has already shown the consumer a `text` event. The retried reply is appended after it. The design claim "an empty cut reply has sent no stream event" is false for whitespace.

Fix: either document it, or buffer whitespace-only text events until a non-blank one or `done` arrives. A test with a `"\n"` delta then `finish: length` would pin the behaviour.

### L2. A schema-content 400 marks the whole tier `prompt_only` for good
`model-client.ts:485-491`. OpenAI's "Invalid schema for response_format 'x': …" (a nesting depth over 10, more than 5000 properties, a `{}` node from `z.unknown()`/`z.any()`, a bad name) is about one schema, not provider support. One bad schema, for example one new drafting schema in a later task, silently downgrades every later call on that tier and persists it through the P3-11 handler. The decisions note accepts this trade-off.

Fix options:
- Do not record the tier when the message says "Invalid schema for" and not "not supported", as D4-L2 does for "value" rejections (retry, do not record).
- At minimum, make P3-10's retest the documented way back.

### L3. `z.unknown()`/`z.any()` becomes `{}` and OpenAI strict mode rejects it
`schema.ts:167-173`. The probe produced `anyOf:[{}, {type:'null'}]` for an optional `z.unknown()`. OpenAI wants a `type`/`anyOf`/`$ref` on every node. Combined with L2, this is a silent tier downgrade. Fix: `fail(path, 'an untyped value')` when a node has none of `type`, `anyOf`, `$ref`, `enum` or `const`.

### L4. `normalizeValue` assigns a model-controlled key onto a plain object
`schema.ts:262-266`: `out[key] = entry` with `key === '__proto__'` sets the prototype of `out` to the model's object. It is not global pollution, but the object Zod sees has an attacker-chosen prototype. Probe: `r.polluted === 1` was read through the prototype, and `Object.keys(r)` hid the key, so a `.strict()` schema would not flag it. Zod's default strip drops it today. Fix: skip `__proto__` (also `constructor` and `prototype`), or build `out` with `Object.create(null)` or `Object.defineProperty`.

### L5. `schemaName` is not validated
`structured.ts:23-27` documents `[A-Za-z0-9_-]` but nothing enforces it, and OpenAI also caps it at 64 characters. A bad name gives a 400 naming `json_schema`, so L2 happens. Fix: throw (a bug of the caller) in `completeStructured` and check it in `schemaPromptBlock` too.

### L6. The doubled limit can exceed the model's output cap or the context
`model-client.ts:247-249`. A tier with `max_output_tokens` at the model maximum gets a 4xx ("max_tokens is too large") on the retry. The user then sees a `provider_error` 400 instead of the documented `provider_bad_output`. Fix: when the doubled request fails with a non-auth 4xx, return `LENGTH_MESSAGE` as `provider_bad_output`, or clamp it. The clamp can use `context_window` minus the estimated input.

### L7. Mentions miss vLLM and xgrammar wordings
`schema.ts:307-316`. Examples: vLLM "The provided JSON schema contains features not supported by xgrammar", and "guided_json"/"guided decoding"/"grammar" errors. They contain no listed phrase, so a vLLM 400 is returned as `provider_error` with no prompt-only retry. Adding `guided_json`, `guided decoding`, `xgrammar` and `structured_outputs` is specific enough to stay free of false positives. OpenRouter's "No endpoints found that support …" only matches if the text also says `response_format` or `structured output`. Add a contract case for each wording you rely on.

### L8. `completeStructured` loses the cut information
`structured.ts:131-140`. A reply with `finish:'length'` and partial JSON gives the generic "not valid JSON". The agent loop's retry hint, and any decision to raise the limit, would want "the reply was cut at the output limit". Add that sentence (fixed text) when `response.finish === 'length'`. This is related to M2: the response should travel with the error.

### L9. No test for cancel or `shutdown()` during the length-retry window
A test that aborts `request.signal` (or calls `client.shutdown()`) after the first cut reply, in both `complete()` and `stream()`, should assert a single `cancelled` terminal and no third request. By reading the code, the second round returns a cancelled error or the closed error, but nothing pins it.

### L10. Task fit for P3-10 (Test connection, design 9.7 step 3)
Neither `ModelResponse` nor `ModelResult` says whether a call was answered natively or after the prompt-only fallback. `jsonSchemaMode:'native'` also cannot force a native retry, because the memory wins. The probe has to build its own client with an `onJsonSchemaUnsupported` handler and a `tier` set, then call `clearSchemaMemory`, which is workable but awkward and shares state with the app client. Cheap fix: add `schemaMode: 'native' | 'prompt_only' | 'none'` to `ModelResponse` (or to the call record), and let `ModelCallConfig.jsonSchemaMode` take `'native_retest'` to ignore the memory.

### L11. User-controlled text in the prompt block
No user text enters it today (schemas come from code). `toStrictSchema` keeps `description`, `enum` and `const`, and `schemaPromptBlock` puts the JSON into the system prompt. If a later schema builds `z.enum(columnNames)` or `.describe(boardText)` from board data, user text reaches the system prompt unescaped. Add a one-line rule to AGENTS.md or the design: strict schemas are static, with no board-derived enum values or descriptions. The `JSON.stringify` already prevents breaking out of the JSON itself.

## Checked, no finding
- Tool definitions do not use `toStrictSchema`. Responses tools stay `strict:false` (`responses.ts:162-169`) and Chat tools carry no `strict`.
- P3-11 port, memory and clear semantics are consistent with the effort fallback.
- Stream retry: no `tool_call` or non-whitespace text event can precede an empty cut `done`.
- Exactly one terminal event, including when attempt 1 fails to open.
- `completeStructured` stays correct when `toStrictSchema` throws: it throws before any request, as a caller bug.
- Probe with 500 nested Zod objects overflowed the stack in conversion (Zod or `strictNode` recursion). Schemas come from code, so it is not a security issue.
