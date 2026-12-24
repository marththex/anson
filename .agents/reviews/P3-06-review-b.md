# P3-06 review B (independent)

Verdict: **not approved**: 0 HIGH, 1 MEDIUM, 10 LOW.
`npx jest src/server/providers`: 6 suites, 367 tests pass. `tsc --noEmit -p tsconfig.server.json`, ESLint and Prettier are clean on the changed files. I did not run DB integration tests or `npm run verify`. Throwaway probes ran against a local `http` server and were deleted afterwards.

## What I checked and found sound

- **Design 9.2.** `ModelRequest`, `ModelResponse` and `ModelStreamEvent` match the design field for field. The only additions are the `error` event (design says so in prose), `ModelCallConfig` and `ProviderSettings`.
- **Acceptance lines.**
  - Body builder: system always first and non-empty, tools, `response_format` json_schema strict, token limit, effort, stream plus `stream_options`, `extra_body` merge then `omit_fields` last (also removes what `extra_body` added).
  - Auth table covers Bearer, a custom scheme, an empty scheme and `api-key`, asserted on the wire.
  - Tool-call parsing, D4-L1 with 1800 of 2000 tokens cached, passback field default empty, and no `previous_response_id`/conversation id.
  - Carry-overs: 9.1 names both files; `ProviderRequest.secrets` carries the key and every extra-header value; the 12-digit rule and `UND_ERR_ABORTED` have tests (http.test.ts); `failureKind`/`isCancelled`; one transport per process, wired in `main.ts`.
- **Adversarial probes (all fine).**
  - Reply with `"__proto__"` inside `message` or tool arguments: global `Object.prototype` untouched. zod `looseObject` does not apply it. The tool arguments keep it as an own key.
  - `extra_body` and extra headers containing `__proto__`/`constructor`: stay own data keys, and the body prototype is still `Object.prototype`.
  - CR/LF in an extra-header value, and an empty auth header name: fetch rejects, the error is the fixed "request could not be built" text, and the value is not echoed. No bytes reach the server.
  - 200 `{error}` echoing the key: masked.
  - 300 parallel calls: all succeed once retries absorb the backlog. A 64-call mixed burst (ok, 4xx, abort, abandoned streams) leaves no registered secret after `close()`. While abandoned streams are open the secret stays registered, which is documented.
  - Close during a D4-L2 round with a slow handler: the call ends as `cancelled`, the handler runs once, no second request is sent, `close()` returns in about 50 ms.
  - `AbortSignal.any` against the long-lived shutdown signal: no heap growth on Node 22.16.
- **Rules.** No `any`, no `import.meta`, named exports only, `.js` specifiers, and outbound HTTP only through `http.ts`. The outbound-guard test passes. Nothing logs.

## MEDIUM

### M1. The D4-L2 effort detection is hard-wired to the Chat key, so the `FormatAdapter` seam is not format-agnostic (`model-client.ts` `buildRequest`, about lines 150-165; `types.ts` `FormatAdapter`)

```ts
const effortSent = sendReasoningEffort
  && 'reasoning_effort' in built.value
  && !(provider.omitFields.includes('reasoning_effort') || 'reasoning_effort' in provider.extraBody);
```

- **Scenario.** P3-07's body carries `reasoning: { effort }`, not `reasoning_effort`. With P3-07's adapter plugged in, `effortSent` is always false. `bodyMentions` is never set, the retry never fires, and `model_tiers.reasoning_effort_supported` is never recorded for any Responses provider. REQ-PROV-04#3 and REQ-PROV-02#1 ("one interface backs both formats") require it for both. Nothing fails loudly: P3-07's tests would only notice if they add this case.
- **The same hard-coding blocks P3-09.** It needs a second 4xx fallback (native schema to prompt-only, stored as `json_schema_mode`). That fallback needs a body option (for example `BodyOptions.nativeSchema`), a `ModelCallConfig.jsonSchemaMode`, and a second mention list. `bodyMentions`, `reasoningEffortMentions` and `withEffortFallback` are effort-only today.
- **Fix now (small).** Add to `FormatAdapter`:
  - `readonly effortBodyKey: string` ("reasoning_effort" or "reasoning");
  - a body check such as `effortInBody(body: Record<string, unknown>): boolean`, or an `effortSent` flag returned by `buildBody`;
  - use that key for the omit/`extra_body` checks, and name the mention list per fallback.
- **Then add a model-client test** with a stub adapter whose key is `reasoning`. P3-07 and P3-09 then plug in without touching `model-client.ts`.

## LOW

1. **`store:false` is never sent on Chat Completions.** The plan line reads "`store:false` where supported unless omitted", and REQ-PROV-03#2 says "where the format supports it".
   - Design 9.3 says "only on the Responses format", and the decision is logged. Chat Completions defaults `store` to false at the vendor that has it, so there is no privacy gap.
   - The tests assert `store` is absent, so a later reader taking the plan literally would break them. Confirm the orchestrator accepts the design reading, and say so in docs/decisions.md.
2. **The D4-L2 trigger is a substring match.**
   - `error.mentions` fires on any 4xx whose first 64 KiB contains `reasoning_effort`. This includes a rejected value: a provider that accepts effort but not `'none'` answers "Invalid value for reasoning_effort: none". The tier then permanently stops sending effort, even for 'high'.
   - It also fires on a provider that echoes the request. A user whose card text contains "reasoning_effort" plus an unrelated 400 that echoes input could flip the flag.
   - There is no in-process memo either. With the DB flag not yet reloaded, each parallel call sends the field, gets the 400, retries and calls the handler (N wasted 400s, N handler writes).
   - Suggest: require the mention near an "unsupported/unknown/unrecognized/not permitted" cue, skip the flag when the value is `'none'`, and keep a small in-memory `tier -> false` set in `ModelClient`.
3. **Test gap: D4-L2 retry racing `close()`.** The behaviour is correct (my probe), but untested. Add a test with a gated `onReasoningEffortUnsupported`, call `close()` while it waits, then release it. Expect `cancelled`, one handler call and one server request.
4. **Seam gaps for P3-08 and P3-10.**
   - `StreamReaderInput` has no secrets or `ProviderRequest`, and `withEffortFallback` discards the winning `httpRequest`. The carry-over "hold a `registerRequestSecrets` window for the whole readStream iteration" therefore needs a `model-client.ts` change.
   - `ModelStreamEvent` has no way to report the detected stream format, which Test connection needs ("detected format is reported"). Both are additive but better decided now: return `{request, value}` from the fallback loop and reserve an event or `done` field.
5. **`ModelRequest.stream` is ignored.** `complete()` always sends a whole request and `stream()` always asks for a stream, whatever the flag says. Document it on the field, or drop the field from what callers must set.
6. **`prompt_tokens: 0` counts as real usage** (`chat-completions.ts`, `chatUsage`). It yields `{input:0, estimated:false}`, which under-counts the budget and is ignored by calibration. Treat `prompt_tokens === 0` on a non-empty request as `estimated: true`.
7. **Synthesised tool-call ids `call_${index}` repeat across turns** (`chat-completions.ts`, `parseChatCompletionsReply`). If P3-20 keys stored tool results by id within a run, `call_0` collides. Add a random or per-reply suffix.
8. **Weak tests.**
   - "decrypts extra headers at call time" never changes the row between two calls, so it would pass if credentials were decrypted once at construction. Rotate the secret and assert call 2 uses the new key.
   - The `err() results keep the cancelled flag` test only checks a helper against itself.
9. **Invalid `timeoutMs` makes `complete()` reject instead of returning a `Result`.** `AbortSignal.timeout(NaN | -1 | 2^40)` throws a RangeError (probed), and `0` gives an instant timeout. The DB check (1000..3600000) prevents it for saved rows, but P3-11's unsaved-form Test connection may pass raw values. Clamp or validate in `prepare()`.
10. **`bodyPrefix` of a 200-with-`{error}` can contain echoed prompt text.** I probed this: the prefix held "SECRET PROMPT TEXT…" with the key masked. This matches the 4xx behaviour and design 9.5, but consumers (chat, run notices, logs) must treat `bodyPrefix` as sensitive at default log levels. A one-line doc comment on `ModelError.bodyPrefix` would help P3-10 and P3-20.

## Notes (no action)
- A huge raw (invalid-JSON) tool-argument string is kept as `arguments`, bounded only by the 32 MiB reply cap and `max_tokens`. P3-20 should cap what it stores or replays.
- There is no per-provider concurrency limit. 300 simultaneous calls hit a Windows listen backlog (ECONNREFUSED, absorbed by retries). Not required by the design.
