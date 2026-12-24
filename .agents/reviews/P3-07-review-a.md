# P3-07 review A: Responses adapter with encrypted reasoning pass-back

Verdict: **not approved** (0 HIGH, 1 MEDIUM, 7 LOW). The approval rule is 0 HIGH and 0 MEDIUM, so M1 must be fixed first.

Run: `npx jest src/server/providers` gives 7 suites and 521 tests, all green. eslint and prettier are clean on the changed files. The outbound-HTTP guard test (`outbound-guard.test.ts`) is in that run and passes; the new code uses no `fetch`, `undici` or logging. No DB tests or verify were run.

I also ran throwaway probes and mutations on a copy of the repo in the OS temp dir (deleted afterwards; the repo is untouched).

## Acceptance check

| Line | Result |
|---|---|
| Body: `instructions` non-empty (empty or blank gives `provider_error`), `input`, tools, `text.format` json_schema `strict:true`, `reasoning.effort`, `max_output_tokens`, `store:false`, `include` only with the effort sent and not `none`, `prompt_cache_key` only from `cacheKey` and removable, blocks 4 and 5 are the first user items (not reordered) | Met. Pinned by `buildResponsesBody` tests and by the wire tests. `extra_body` and `omit_fields` are applied afterwards by `applyBodyOverrides` (a wire test checks `extra_body` over the body, then omit last). No `previous_response_id` or conversation id (contract and wire tests). |
| `function_call` to tool calls and `function_call_output` back; reasoning stored in `ModelResponse.reasoning`; second call contains the exact items (fake server) | Met. The test compares `JSON.stringify` of the sent items with the first reply's items, then the whole `input` order. A multi-step test checks `message, reasoning, function_call, function_call_output, reasoning, function_call, function_call_output`. |
| `usage.input = input_tokens`, `cached` informational (D4-L1); the shared table runs on both adapters | Met. `defineFormatContract` is called from both test files with a descriptor that only says where fields sit on the wire. Mutation `input + cached` fails 3 tests. |

## Findings

### MEDIUM

**M1. The D4-L2 mention list over-triggers on pass-back errors that are not about effort.**
`src/server/providers/responses.ts:29-37` (`EFFORT_MENTIONS`, consumed by `effortRejection` in `model-client.ts` ~line 140).

Scenario, reproduced in a probe through the real client and the fake server. The provider answers 400:
- `Item 'rs_123' of type 'reasoning' was provided without its required following item.`, or
- `Invalid 'input[2].encrypted_content': could not be decrypted or verified.`

These are the most likely real Responses errors for a pass-back bug or a stale or foreign encrypted item. They match the bare `'reasoning'` and `encrypted_content` mentions. With no cue words the result is `value`-level (D4-L2 rule 4, "cautious"). The client then:
1. retries once without `reasoning` and `include`, while `input` still carries the reasoning items, so the retry most likely fails with the same error and the call costs two requests; and
2. writes `effortValueRejected` for (provider, model, tier, effort). Every later call of that tier at that effort silently runs with no effort and no encrypted reasoning until restart or `clearEffortMemory`. In the probe the second call went out with no `reasoning` field.

Cue-less wording gets the "cautious" reading by design, which is why the mention list has to be narrow. Neither the effort field nor its value was at fault, so the tier is silently downgraded.

Fix: narrow the mention list to phrases that name the request field, not the item type:
- keep `reasoning.effort`, `reasoning_effort` and `reasoning.encrypted_content`;
- replace the bare `'reasoning'` forms with parameter-anchored phrases such as `parameter: 'reasoning'`, `parameter: "reasoning"`, `parameter: reasoning` and `'reasoning' is not supported` (or accept `param`-field matches only);
- drop bare `encrypted_content`, or accept it only next to `include`.

Add tests that these two messages do not retry, do not call the handler, and leave the next call sending `reasoning`. The tests should also check that `Unknown parameter: 'reasoning'` still triggers (see L1).

### LOW

**L1. Mention-list entries are not covered by tests (mutations survive).**
`responses.ts:29-37`. Removing all three bare quoted forms (`'reasoning'`, `"reasoning"`, `` `reasoning` ``), or `reasoning_effort`, leaves all 90 tests green. The decision note says the bare forms exist to catch "Unknown parameter: 'reasoning'", but no test sends that wording. Add a table test over these wordings, plus the negative cases from M1.

**L2. An assistant turn with reasoning but no text and no calls sends an orphan reasoning item.**
`responses.ts:86-96`. Example: a reply cut by `max_output_tokens` while still reasoning (`finish:'length'`, text empty, reasoning present), or a filtered one, that ends up in history. The API rejects "reasoning ... without its required following item". The test 'sends the reasoning item object itself' pins this orphan form. Fix: send reasoning items only when the turn also has text or calls, and update that test.

**L3. Interleaving of reasoning, text and calls is flattened.**
`responses.ts:86-96`, parse at lines 248-270. `ModelResponse` holds `reasoning[]`, `text` and `toolCalls[]` separately, so an output of `reasoning, function_call, reasoning, function_call` or `reasoning, message, reasoning, function_call` is re-sent as all reasoning, then text, then calls. This is inherent to the canonical type and matches the decision note (design 9.3 now says "before the assistant text and calls of their turn"). Two consecutive reasoning items before one message or call is normal for current models, but a real interleave could trip the pairing check. The adapter cannot be verified without a live API. Record it as a known limit, and give the live-provider eval (a later phase) a case with multi-step parallel calls. Dropping the `fc_` id and `msg_` id is a reasonable choice, but it is also unverified against a real server.

**L4. `error: false` and `error: {}` count as a failed reply.**
`responses.ts:228`. The check is `error !== null && error !== undefined`. A server that sends `"error": false` or an empty object on success gets a hard `provider_error` (probe confirmed). Rare, but cheap to tighten: treat only a non-empty object or a non-empty string as an error, and still treat `status:'failed'` as one.

**L5. Small structure and wording nits.**
- `responses.ts:14` imports `parseToolArguments` from `chat-completions.ts`, so one adapter depends on the other, and `argumentsText` is duplicated from `request.ts`. Move both into a shared module (for example `request.ts`).
- `model-client.ts` still says `The "responses" request format is not available yet.` for a missing adapter. This is cosmetic now that Responses is registered; "is not available" would do.

**L6. A `reasoning` key in `extra_body` silently replaces the effort.**
`applyBodyOverrides` is a shallow merge, so `extra_body: {"reasoning": {"summary": "auto"}}`, which is a common setting, removes `reasoning.effort`, while `include` is still sent. This follows the design ("settings win"), but it is surprising. Add one sentence to design 9.3 or the UI hint: "a `reasoning` object in extra body replaces the whole effort object".

**L7. Test and design hygiene.**
- The `does not retry when omit_fields or extra_body decided the reasoning key` test loops over two setups with manual runtime teardown inside the loop. It works, but `it.each` would be clearer and safer.
- Design 9.3 wording matches the code. The `include` follows the sent effort field, `strict:false` is explained, and the "items without encrypted_content are not re-sent" decision is correct and safe: with `store:false` such an item points at nothing, and real APIs refuse an id-only reasoning item.

## Answers to the specific questions

1. **Body shape.** All as specified. `strict:false` on function tools is right: the Responses API treats function tools as strict by default, and Chat Completions tools carry no `strict`. The design's "`include` when effort != none" is refined to "and the effort field is sent"; design 9.3 was updated to say so. `prompt_cache_key` comes from `ModelRequest.cacheKey` (the caller builds `anson:<boardId>:<tier>`, design 7.5/9.3), is absent otherwise, and is removable via `omit_fields`; the Chat body never sends it (existing tests).
2. **Pass-back.** Order is reasoning, text, calls, then outputs, and is correct for the single and multi-step loops (tests plus mutations: dropping pass-back fails 4 tests, moving reasoning fails 4). The items are sent as the same object. The adapter never logs reasoning and never copies it into an error; parse errors use fixed messages. `ModelResponse.reasoning` holds plain JSON objects (parsed from the reply), so P3-20 and conversation storage can store them as JSONB and rebuild them verbatim. See L2 and L3 for the edge cases.
3. **Parsing.** `output_text` joins across parts and messages; a refusal with nothing else gives `filtered`; function-call arguments are tolerant (raw text kept, empty gives `{}`, object kept; id falls back to `id`, then to a per-reply nonce); `incomplete` maps by reason; `cancelled` is `provider_error` and not a caller cancel; `queued` and `in_progress` are `provider_bad_output`. `status:'failed'` and a 200 `{error}` go through `errorInSuccessfulReply`, and `complete()` parses inside the registered-secrets window. The key is masked (wire test). A failed reply with no error fields gives an empty `bodyPrefix`, so an echoed prompt or encrypted reasoning does not leak (probe). D4-L1 is correct (see above).
4. **D4-L2.** A retry strips both `reasoning` and `include` (test). The memo works as for Chat Completions (the "remembers the outcome" test). The mention list over-triggers: see M1.
5. **Shared contract.** It runs identical cases through `ModelClient` and the fake server for both adapters; only wire-position accessors differ. Nothing was lost from `chat-completions.test.ts`: the D4-L1 usage test, the auth-variant table and the 200-error masking tests moved over with the same assertions, and the contract adds more (tool loop, structured output, length, 401, D4-L2, cancel). Mutations on `responses.ts` (drop `store`, wrong tool output type, `strict:true`, include always, usage sum, failed status handling, refusal, incomplete mapping, cache key, estimated flag) each fail at least one test. The surviving mutations are the mention-list entries (L1).
6. **Code rules.** Named exports only, `interface` for shapes, no `any`, `Result` for expected failures, `.js` import specifiers, no `import.meta`, no Node-24-only APIs, no logging. The outbound-HTTP guard test passes, and no unit test calls an outside service.
