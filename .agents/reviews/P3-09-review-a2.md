# P3-09 review A, round 2 (delta check after fix rounds 1 and 2)

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 3 LOW (all new and minor).

Run: `npx jest src/server/providers` passes (10 suites, 1044 tests). ESLint, Prettier and `tsc` (server and test configs) are clean. Read the full `model-client.ts` and the diffs of `types.ts`, `errors.ts`, `structured.ts` and `schema.ts` (cues, name check, key handling).

## Status of my round-1 findings
| Finding | Status |
|---|---|
| LOW-1 omit/extra_body decides the schema field | Fixed. `settingsDecide` (`model-client.ts:535-541`) starts with `sendSchema=false`: the `OUTPUT FORMAT` block goes out from the first request, nothing is recorded or remembered, and `schemaMode` reads `prompt_only`. `forceNativeSchema` does not override it. |
| LOW-2 cancel/shutdown between length attempts | Fixed. `signalFor(request).aborted` is checked before the second attempt in `complete()` (621) and `stream()` (761), and returns `cancelled:true` with the spent usage. `shutdown()` sets `closed` and aborts in the same synchronous step, so the "closed" error cannot be reached first. |
| LOW-3 lost usage | Fixed. `discardedUsage` carries the cut reply (on the retry's response, on both final errors, on `completeStructured` failures); `usage` is never summed, so overflow rules and calibration are unaffected. Numbers only, no text. |
| LOW-4 whitespace before a cut | Fixed (see below). |
| LOW-5 recall and schema name | Fixed. New anchored mentions, and `assertSchemaName` (`^[A-Za-z0-9_-]{1,64}$`) is checked in `withFallbacks`, `schemaPromptBlock` and `completeStructured` before any request, so a name can neither pin the tier nor inject into the prompt block. |
| LOW-6, LOW-8 | Left unchanged with a reason in the notes. Accepted. |
| LOW-7 untyped nodes | Fixed (`z.unknown()`/`z.any()` throw). |

## Delta review
- **Fallback composition and bounds.** Each pass of the `withFallbacks` loop flips `sendReasoningEffort` or `sendSchema`, which can only go from true to false, so a call makes at most 3 requests. A length retry runs the loop once more, so at most 6. The schema `parameter` outcome is remembered and applies in the second round. A `value` outcome (schema content refused) is not remembered, so the second round sends natively again and may take one more 400. That stays inside 6. `forceNativeSchema` plus a `parameter` rejection does not call the handler again if the memory already holds the key; the caller reads `schemaMode` to record. This is documented.
- **Ordered rule.** (1) `SCHEMA_PARAMETER_CUES` records, (2) `SCHEMA_CONTENT_CUES` retries and records nothing, (3) a naming 400 with no reason records. The check needs a schema mention first, so tool-parameter errors ("Invalid schema for function", "tools[0].function.parameters is not valid JSON Schema") do not trigger anything. A tool-side `additionalProperties` complaint does not match either, because that needs a schema mention too. Ollama's "invalid JSON schema in format" is a content cue and no longer pins the dev default tier.
- **Stream whitespace hold** (`stream()` 701-770). Order is kept (held events flush before the next event), `done` and `error` are never held, and a retry is silent. The attempt-1 `done` gets `discardedUsage`, and the attempt-1 `error` is converted for a limit 4xx or given the spent usage. Cancel after `break` is handled. `released` is set by a tool call, an error, or a non-empty-cut `done`, so no held text is lost where a terminal event exists.
- **Doubled-limit 4xx** becomes `provider_bad_output` with `finish:'length'`. Cancel (and 401/403/408/429) are excluded, so cancellation is never relabelled.
- **Privacy.** `ModelError.discardedUsage` and `finish` hold numbers and an enum only. The messages are fixed or built from paths and issue codes. The schema name that goes into the prompt block is validated. Model keys are copied with `defineProperty` and `Object.hasOwn`, so `__proto__`, `constructor` and `toString` in a reply neither change a prototype nor read as schema properties.
- **DoS.** `normalizeValue` stays linear (one branch per union, depth capped at 64). Nothing new is unbounded except the held whitespace (LOW-A).
- **Throwing.** `assertSchemaName` throws out of `complete()` and `stream()` (a caller bug, before any request, documented). In-flight bookkeeping is released through `finally`.

## LOW
### LOW-A Held whitespace is a list of events, not a bounded buffer
`model-client.ts:711-720`. A model that streams only whitespace keeps every event in `held` until real text or the end. It is bounded by the provider's output limit and timeout, and `response.text` already accumulates the same text, so this is a small constant factor. Optional hardening: keep one concatenated string and flush it as one `text` event (the type contract says `text` events only append), or flush after a few KiB.

### LOW-B A schema-content refusal is paid for again on every call
`model-client.ts:573-580`. By design a `value` outcome records and remembers nothing, so a schema that a provider always refuses natively costs one extra 400 per call (and per length-retry round). It is bounded (6 requests worst case), correct, and visible through `schemaMode: 'prompt_only'` on the response. A P3-20 or P3-10 consumer that sees that for a stable schema can pin the schema to prompt mode itself.

### LOW-C `isLimitRejection` relabels any non-auth 4xx on the doubled retry
`model-client.ts:288-297`. A 400 with code `provider_context_overflow` on the second request also becomes `provider_bad_output` with `finish:'length'`. That is the right outcome for a cap error (the first call fit its prompt), and the first usage stays in `discardedUsage`. Noting it so a P3-20 reader does not expect an overflow code from a length-retry failure.
