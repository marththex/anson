# P3-06 review B, round 2

Verdict: **not approved**: 0 HIGH, 1 MEDIUM (new), 4 LOW.
`npx jest src/server/providers`: 6 suites, 394 tests pass. No DB tests, no verify. Probes ran against a local `http` server and were deleted.

## Round 1 findings

| Finding | Status |
|---|---|
| M1 | Fixed. `FormatAdapter.effort = {bodyKey, mentions}`; `effortSent` uses `adapter.effort.bodyKey`. A stub adapter at `reasoning.effort` is tested, including the omit/`extra_body` case. |
| L2 | Mostly fixed. See M2 and the LOW items below. |
| L3 | Fixed. A close-racing-retry test exists. |
| L4 | Fixed. `StreamReaderInput.request` is passed, and the window is held (probe below). The detected-format event is still open, which is P3-08's job. |
| L5–L10 | Fixed (read in the code and run in the tests). |
| L1 | Unchanged by decision; acceptable. |
| A L-b | `errorInSuccessfulReply` now classifies only `providerErrorText` (4 KiB cap). |

L5–L10 detail:
- L5: `stream` is documented as not read.
- L6: `prompt_tokens` of 0 gives `estimated` usage.
- L7: tool-call ids are `call_<nonce>_<i>`.
- L8: a rotation test, and a real `failureKind` test.
- L9: `timeoutMs` validation returns a `Result`.
- L10: a doc comment on `bodyPrefix`, and a design 9.5 clause.

## Redaction window around `readStream` (focus item)

I probed with a real streaming server and the key registered:
- the reader ends after the caller's abort;
- the reader throws;
- the consumer `break`s.

After each exit the key is no longer registered. The code is correct by construction too: no `await` sits between `registerRequestSecrets(sent)` and the `try`, and `finally` runs `unregister()` and then `source.cancel()`.

## D4-L2 classifier: probe with real error formats

Each row is a 400 or 422 for a request with `reasoning_effort: 'none'`. "Retried" is a second request without the field. "Recorded" is a call to the handler.

| Provider body | Retried | Recorded | Right? |
|---|---|---|---|
| OpenAI/Azure "Unrecognized request argument supplied: reasoning_effort" | yes | yes | yes |
| OpenAI `unsupported_parameter` (param set) | yes | yes | yes |
| OpenAI `unsupported_value` (only 'none' rejected) | yes | no | yes (intended) |
| Groq "`reasoning_effort` is not supported with this model" | yes | yes | yes |
| Groq "must be one of low, medium, high" | yes | no | yes |
| FastAPI/Mistral `detail` list with `loc` naming the field | yes | yes | yes |
| LM Studio `{"error": "Unrecognized key(s) …"}` | yes | yes | yes |
| Plain-text body | yes | yes | yes |
| 400 that only echoes the request, naming the field inside an echoed message | no | no | yes (fixes my round-1 L2) |
| **vLLM pydantic `extra_forbidden … input_value='low'`** | yes | **no** | false negative (L-i) |
| **OpenRouter `{"error":{"message":"Provider returned error","metadata":{"raw":"{…reasoning_effort…}"}}}`** | **no** | no | **false negative (M2)** |

## MEDIUM

### M2. A gateway that nests the upstream error is no longer retried (`errors.ts` `providerErrorText`)

`providerErrorText` reads `message`, `param`, `code`, `type`, `detail` and `error` (string or object), but not `error.metadata.raw`. OpenRouter and similar gateways return the upstream message there, as a string that is often JSON.

- **Scenario.** A tier on an OpenRouter route whose upstream model rejects `reasoning_effort` gets a 400 "Provider returned error". The call now fails outright (probe: 1 request, `ok:false`). Round 1 scanned the whole body and retried. This breaks the acceptance line "a 4xx whose body names `reasoning_effort` is retried once without it" for a named provider family.
- **Fix.** Include `error.metadata.raw` in the text: if it is a string, add it, parsing it as JSON and taking the same fields when it parses; and read `metadata.raw` as an object too. Keep the 4 KiB cap. Add a test with the OpenRouter shape.

## LOW

- **L-i. `value` outranks every parameter cue.** The word `value` anywhere in the error fields forces "value rejected", so the tier is never recorded.
  - Pydantic's "Extra inputs are not permitted [type=extra_forbidden, input_value='low']" always contains `input_value`. This is vLLM and other FastAPI servers that forbid extras.
  - The retry still works, and the memo skips only that effort value in this process. But every process restart and every new effort value repeats the 400, and the DB flag is never set.
  - Suggest: the strong cues `extra_forbidden`, `extra inputs`, `unknown parameter`, `unrecognized`, `unsupported_parameter` and `additional properties` decide "parameter" regardless of `value`. Keep the `value` override only for the weak ones (`not supported`, `not permitted`, `unexpected`).
- **L-ii. A rejected value phrased with "not supported" is read as parameter-level.** An example is "`reasoning_effort` `none` is not supported" (Groq-like), with no `value` word. It flags the whole tier unsupported, which is a downgrade for 'high'. This cannot be told apart from the parameter case by wording alone. Accept it, or record only when the sent effort was 'none'. Say which in the decisions.
- **L-iii. The memo has no reset.** It lives for the process and beats an explicit `reasoningEffortSupported: true` from the DB.
  - After an admin fixes the model on the same URL, or re-enables effort, calls keep dropping the field until restart.
  - The key is bounded by admin config, so growth is not a concern, and a new runtime starts empty.
  - Suggest: only trust the memo while `config.reasoningEffortSupported` is not an explicit `true`, or expose `clearEffortMemory(tier?)` for P3-11 to call on a tier or provider PUT.
- **L-iv. Docs lag.** Design 9.5 and REQ-PROV-04#3 still say a 4xx that names the field records `false`. The code now distinguishes parameter wording (recorded) from value wording (retried, not recorded) and reads only the error fields. Add one sentence to design 9.3/9.5 and the decisions.

## Memo, other checks
- The memo key is `baseUrl+path|model|tier`. The model or tier change invalidates it, as it should. An `extra_body`/`omit_fields` change does not need to: those cases never set `effortSent`, so nothing is recorded.
- Parallel calls that fail the same way record once, because the key is added before the await. If the handler throws, the memo stays set and the DB is never updated until the next process; acceptable.
- A restart builds a new client with an empty memo. `close()` does not touch it.
- No unbounded growth in practice: at most 1 + 4 entries per (URL, model, tier).
