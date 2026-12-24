# P3-07 review B (independent)

Scope: `responses.ts`, `responses.test.ts`, `tool-args.ts`, `test/support/format-contract.ts`, and the edits to `model-client.ts`, `errors.ts`, `chat-completions.ts` and its test, `request.ts`, `types.ts`, `docs/design.md` 9.3. I did not read review A before forming this view.

Run: `npx jest src/server/providers` gives 7 suites and 548 tests, all passing. `eslint` on `src/server/providers` and `format-contract.ts` is clean. `tsc --noEmit -p tsconfig.server.json` is clean. The outbound-HTTP guard passes (the new files use no network API, only `node:crypto`). I did not run mutation tests, because I may only modify my output files.

**Verdict: approved. 0 HIGH, 0 MEDIUM, 8 LOW.**

## What I checked and found sound

- **Body shape against the real Responses API.** All of these match as far as I know the API:
  - `instructions`, `input`, flat `tools` `{type:'function', name, description, parameters, strict:false}`, `text.format {type:'json_schema', name, schema, strict:true}`;
  - `reasoning.effort`, `max_output_tokens`, `store:false`, `include:['reasoning.encrypted_content']`, `prompt_cache_key`, `stream`.
  - Input items use EasyInputMessage `{role, content}`, `function_call {call_id, name, arguments(JSON text)}` and `function_call_output {call_id, output}`.
  - Reasoning items are re-sent verbatim, with `id`, `summary` and `encrypted_content`, which is how the stateless cookbook flow works.
  - `strict:false` on tools is right: the API treats a function tool as strict by default and would reject a non-strict-subset schema.
  - Sending `include` only with a non-`none` effort, and dropping it together with `reasoning`, is consistent.
- **Reply parsing.** Status handling (`failed`, `cancelled`, `queued`, `in_progress`, `incomplete` with `incomplete_details.reason`), refusal parts, `call_id` fallback, and `usage.input_tokens` unchanged with `cached` clamped (D4-L1) are all correct.
- **Probes.** I ran throwaway probes through `tsx`, deleted afterwards:
  - `status:'failed'` with no error gives a fixed message and an empty prefix.
  - An own `__proto__` key in an item is harmless: `type` is read as undefined or from the own property, and the item is stored verbatim.
  - A non-string tool name gives `name:''`, and numeric arguments become the text `"7"`.
  - String token counts give `estimated:true`.
  - An incomplete reply with a truncated call gives `finish:'length'` with raw-string arguments.
- **Privacy.** No error path copies the body. Failures go through `errorInSuccessfulReply`, which reads only the provider's error fields (at most 4 KiB), is redacted, and is cut to 300 characters. `complete()` parses inside a new `registerRequestSecrets` window. Reasoning items and `encrypted_content` appear in no error, no log and no `bodyMentions`. Nothing logs.
- **Hostile replies.** The reply is bounded by `MAX_REPLY_BYTES` (32 MiB) in the HTTP layer. A huge `output` array is one linear pass. Unknown item types are ignored.
- **D4-L2 on the nested key.** The `reasoning` bodyKey and `effortSent` (not ours if `omit_fields` or `extra_body` decides it) are correct. The retry drops `reasoning` and `include` together. Memo keys, the parallel-call guard (the key is set before the handler is awaited) and `clearEffortMemory` work unchanged. A retry racing `close()` is safe: round 2 builds its signal from `shutdownController`, which is already aborted, so it ends as `cancelled` and never as a fresh call.
- **Pass-back errors are not misread as an effort rejection.** The mention list is anchored, so "Item 'rs_1' of type 'reasoning' was provided without its required following item" and "Invalid 'input[2].encrypted_content'" cause no retry, no tier record and no memo. A test pins each of them.
- **Coverage versus `HEAD`.** The cases removed from `chat-completions.test.ts` (D4-L1 usage, the auth variants including no key and extra headers, and the 200-error masking pair) now live in `format-contract.ts` with the same assertions and run for both formats. The contract adds a stand-alone-call check and a tool-loop check. Nothing was lost. The Chat-only cases stayed.
- **Contract strength.** Every case runs through `ModelClient` and the fake server, and the descriptor only maps wire positions (system, limit, schema, tool outputs, effort). Dropping `strict`, the system prompt, tool results, the effort retry or the key masking in either adapter would fail a case. `defineFormatContract` is called from both test files, so `npm test -- src/server/providers/responses` runs it.
- **Acceptance.** Body, tool mapping, exact reasoning items on the second call (asserted at the wire with `JSON.stringify` equality, plus a three-step loop), `usage.input` unchanged, and the shared table are all covered.

## Findings

### LOW-1: a real "Encrypted content is not supported" 400 does not trigger D4-L2
`src/server/providers/responses.ts:35-45` (`EFFORT_MENTIONS`).

Scenario: a non-reasoning model (a writer tier on a chat-only model) is called with effort `low`, so `include:['reasoning.encrypted_content']` is sent. The API's message for this, to the best of my memory, is "Encrypted content is not supported with this model." with `param:'include'`. If the server validates `include` before `reasoning.effort`, the error names neither `reasoning.effort` nor `reasoning.encrypted_content` (only `include`), so no retry happens and the call fails hard until an admin sets the flag by hand. Message and validation order are from memory, not verified, which is why this is LOW. The existing include test uses an invented "Invalid value: 'reasoning.encrypted_content'" wording.

Fix: add the anchored phrase `encrypted content is not supported` (lower case) to `EFFORT_MENTIONS` and to the `NAMING` table in the test. Do **not** add bare `encrypted content`. The real pass-back error "The encrypted content … could not be verified" (organisation mismatch) contains it, and that must stay a non-match. Add that wording to the "does not retry" table.

### LOW-2: no way back from a pass-back rejection, and reasoning items carry no origin
`src/server/providers/responses.ts:62-72` (`passbackItems`), design 9.2 (`reasoning: unknown[]`).

Scenario: history is rebuilt from the DB, so the same stored `reasoning` items are replayed on every later turn. If a server refuses them, every turn of that conversation fails with the same 400. Triggers:
- the admin rotates the key or changes the organisation (the real "encrypted content … could not be verified" error);
- the tier is mapped to another provider or model;
- the P3-20 tier-up moves a run from the triage provider to a different provider;
- the "required following item" error, which the author flags as unverified for items sent without `fc_`/`msg_` ids.

`D4-L2` correctly ignores these errors, so nothing recovers.

No rewrite is forced, but it is a carry-over:
- **P3-20** should store the provider and model (or a hash of them) beside the stored reasoning and drop the items when the target differs.
- Optionally the adapter or client could retry once without reasoning items on a 400 that names `encrypted_content` or "required following item" and then not remember anything.
- The live-provider eval should cover this, and the interleaved case from the author's L3.

### LOW-3: `max_output_tokens` below 16
`src/server/providers/responses.ts:129` (`body.max_output_tokens = request.maxOutputTokens`).

The real API rejects values under 16. P3-10's `probeContext` is specified with `max_output_tokens: 1`, which would 400 on the Responses format. The fake server will not catch it.

Fix: either clamp to `Math.max(16, …)` in this adapter (a format limit belongs to the format), or note it in the P3-10 task. With a clamp, `usage.output` can exceed 1, which the probe does not read.

### LOW-4: `buildResponsesBody` throws on a malformed `reasoning` value
`src/server/providers/responses.ts:66-68` (`passbackItems`).

`items.filter` throws a `TypeError` when `message.reasoning` is not an array. I reproduced this with `reasoning: 'x'`. The TypeScript type forbids it, but P3-20 rebuilds history from `jsonb`, where it can happen, and the rule is to throw only for bugs. A non-array should yield `[]`.

Fix: `Array.isArray(items) ? … : []`, with a test.

### LOW-5: a Responses stream reader will have to re-serialise the final object
`src/server/providers/responses.ts:174` (`parseResponsesReply(text)`).

P3-08 sees `response.completed` as an object and would have to `JSON.stringify` it to reuse the parsing. The parsing is already done on `json`.

Fix: split out `parseResponsesObject(json: unknown, rawForErrors: string)` (text only for `errorInSuccessfulReply`) and export it. The seams are otherwise fine: `readStream` is optional on the adapter, `stream:true` is built, and no `stream_options` are sent. For P3-09, `BodyFieldSpec` with bodyKey `text` fits the Responses `text` object. The design says P3-09 will add a `BodyOptions` flag, not a rewrite.

### LOW-6: `include` is sent even when `omit_fields` removes `reasoning`
`src/server/providers/responses.ts:139-145`.

If an admin lists `reasoning` in `omit_fields` (to keep a model from seeing the field) the body still carries `include`, which a model that does not reason can refuse. This is a configuration corner and the admin can also omit `include`, so it is only worth a one-line note in the design.

### LOW-7: a mention substring can match a different parameter
`src/server/providers/responses.ts:35-45`.

`parameter: reasoning` matches "Unknown parameter: reasoning_summary". The effect is a retry without the effort and a tier flagged unsupported, from an error that is about another field. It needs a provider that rejects a field the built body does not send, and the `reasoning` key in `extra_body` already disables the retry. It would be neater to end that mention with a boundary (for example `parameter: reasoning` followed by a quote, `.` or end of text), if `findMentions` supports it.

### LOW-8: P3-20 notes
- `function_call_output` with no matching `function_call` is refused by the API ("No tool call found for function call output"). Context trimming must drop a call and its result together.
- Raw `toolCalls[].arguments` come from provider JSON, so an own `__proto__` key survives. The Zod-validated copy is safe, but it is a thing to avoid `Object.assign` on.
- A `status:'failed'` reply with a transient server error code is `provider_error` and is not retried by the HTTP layer, because it came in a 200. The loop's single same-tier retry covers it.

## Not found

No leak, no broken acceptance criterion, no required behaviour or test missing. The docs/design.md 9.3 text matches the code.
