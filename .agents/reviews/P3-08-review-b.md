# P3-08 review B (independent)

Scope: uncommitted change for P3-08 (stream.ts, adapters' reducers, ModelClient, types, fake LLM, tests, design 9.2/9.4).
Run: `npx jest src/server/providers` passes (830 tests, 8 suites); `--detectOpenHandles` on the stream suite is clean; eslint and prettier on the touched files are clean. No DB tests, no `verify`. Probes were run with `tsx` from the scratchpad and deleted from the repo tree (none were in it).

Verdict: **not approved** (1 HIGH, 0 MEDIUM, 7 LOW). The HIGH is a small, local fix.

All acceptance lines and carry-overs are implemented and tested (auto/forced/off, detected format on `done`/`error`, SSE+NDJSON+whole JSON for both formats, hostile framing matrix on Chat, Responses and Ollama-native, streamError incl. the fake fix with a wire-bytes assertion, cancel flag, empty 2xx, `{error}` bodies, key echo in a late error frame, `parseResponsesObject` in the stream path). The orchestrator's terminal-event rule (Responses completed/incomplete end at once; Chat finish+usage ends, finish alone waits 2 s) is what the code and tests do.

## HIGH

### H1. Chat tool calls keyed by `id` only are matched with a linear scan: quadratic CPU, no cap on call count
`src/server/providers/chat-completions.ts:185` (`call = calls.find((c) => c.id === id)`), `:170` (`calls` unbounded).

Scenario: a hostile or broken endpoint sends `tool_calls` entries with an `id` and no `index` (a legal shape the reducer explicitly supports). Each entry is ~12 bytes (`{"id":"c1"}`), so a few MiB fits under the 32 MiB reply cap. Measured through `readChatCompletionsStream`: 20 000 entries 0.46 s, 60 000 entries 4.9 s (quadratic; 600 000 entries, a 7 MB body, extrapolates to about 8 minutes of pinned event loop, and the 32 MiB cap to hours). The same input keyed by `index` takes 0.2 s for 200 000 entries (Map), so only the id path is affected. It is a synchronous loop inside one chunk, so neither the idle timer nor the abort signal can interrupt it. Separately, nothing limits the number of pending calls: 200 000 unique indexes yield 200 000 `tool_call` events and a 200 000-entry `toolCalls` array handed to the agent loop (P3-20).

Fix: keep a `Map<string, PendingCall>` by id next to `byIndex` (O(1) lookup), and add a cap on distinct calls (for example 128; more fails the stream with `provider_bad_output` "too many tool calls"), with a test that feeds 100 000 id-only entries and finishes in well under a second.

## LOW

### L1. `application/json` label on an SSE body is rejected
`stream.ts:535-550`. With a `json` content-type guess the reader never checks for `data:`/`event:`, so a gateway that labels SSE `application/json` gives `provider_bad_output` "reply is not valid JSON" (probe: body `data: {...}\n\ndata: [DONE]`). Design 9.4 says to sniff only when the label is unhelpful, but a JSON label on a body whose first non-blank bytes are `data:`/`event:`/`:` is self-contradicting, so use the sniff result as an override (the probe already has the head bytes). `text/plain` works today.

### L2. A `finish_reason: "error"` chunk (OpenRouter and others) ends as `done` with `finish: 'error'`, not as an error event
`chat-completions.ts` reducer (`finishReason` stored, `mapFinishReason` maps `error` to `error`). OpenRouter normally also sends an `error` object, which is caught; without it the consumer gets a `done` whose `response.finish === 'error'`. P3-20/P3-27 must then remember to treat `finish:'error'` as a failure. Either return a `provider_error` step at that chunk, or state in types.ts/design that `done.finish === 'error'` is possible and must be handled.

### L3. Errors raised before detection report `streamFormat: 'none'`
`stream.ts:355` initialises `detected: 'none'`, and `failure()` copies it. An idle timeout before the first byte, an empty body, "too many blank bytes" or an HTML body therefore carry `streamFormat: 'none'`, which types.ts defines as "one whole JSON reply". P3-10 would record "provider ignored stream:true" for a provider that merely failed. Make the field `undefined` until a framer or whole-JSON decision is made (the doc comment already says "absent from an error that came before the reply was read").

### L4. Keep-alive comments and heartbeats reset the idle timer for ever
`client.ts` re-arms the idle timer on any chunk, and `stream.ts` skips `: comments` and `data: ping`. OpenRouter's `: OPENROUTER PROCESSING` and LiteLLM keep-alives can therefore hold a stuck upstream open indefinitely, so REQ-PROV-11#2 (`provider_timeout`) never fires. Not a bug in the parser, but nothing in P3-08 bounds it. Record it for P3-20/P3-27 (run-level wall-clock limit), or give the driver a "no payload frame for timeoutMs" check.

### L5. Finish+usage (or `completed`) ends the read before `[DONE]`, so the socket is destroyed
`stream.ts` `end` step plus `ModelClient.stream`'s `await source.cancel()`. For OpenAI-style streams the `[DONE]` frame is almost always already in flight, so every call tears down the keep-alive connection (a TLS handshake per call). Acceptable trade for the orchestrator's decision; consider draining up to a few ms or one more frame if it is already buffered, or just note it in decisions.

### L6. Two id-less calls on the same index merge, with a concatenated name
`chat-completions.ts:176-205`. Probe: two entries `{index:0, function:{name:'f',arguments:'{}'}}` then `{index:0, function:{name:'g',arguments:'{}'}}` give one call named `fg` with arguments `"{}{}"`. Servers that reuse index 0 normally send distinct ids (handled), so this is rare; the name-joining heuristic could at least refuse to join when the previous call's arguments are already complete JSON.

### L7. Test timing margins and a pre-existing downstream hazard
- `stream.test.ts:556-558` asserts `>= 50` ms for a 60 ms timer (fine), and `:1619-1660`, `:918`, `:936`, `:956` use 0.5-1.5 s upper bounds on real sockets and 60 000 one-byte reads; and `:1664` the 600 ms grace with 80 ms of server pauses. These are generous but are wall-clock asserts; a very slow CI box could trip them. Consider counting reads (as `:924` does) instead of time where possible.
- `parseToolArguments` accepts arguments nested 100 000 deep (probe: `JSON.stringify(call.arguments)` then throws RangeError). Pre-existing and shared with whole replies, but P3-20 persists and logs tool arguments, so a depth cap (for example 64) in `tool-args.ts` would protect it.

## Checked and fine (no finding)

- Real-stream fidelity (probed through the readers): OpenAI Chat with indexed tool-call deltas, `[DONE]`, usage chunk with empty choices and cached tokens; `refusal` (filtered); Azure empty first chunk and `content_filter`; Ollama/vLLM `reasoning_content`; content as part arrays; CRLF, no space after `data:`, BOM; OpenRouter comment lines and a mid-stream error chunk (failure with partial text); Gemini index 0 with distinct ids; proxy that holds the connection after `[DONE]`; `choices:null` usage chunk. Responses: full OpenAI sequence (created, in_progress, reasoning summary events, content parts, text deltas, argument deltas and done, completed) with `encrypted_content` intact and equal to the whole-reply result; `incomplete` (length, content_filter); `failed`; `error` event incl. context overflow classification; empty-output completed with deltas; data-only frames; NDJSON events; non-stream JSON under the label; trailing `[DONE]`; other item types.
- Robustness: 300 000 tiny text events 0.4 s; 300 000 argument deltas 0.36 s; 100 000 open Responses items 0.25 s; 8 MiB of blanks stops at 64 KiB; `__proto__` keys in chunk, delta, tool-call index and arguments pollute nothing; 200 000-deep JSON in an event does not crash the reader. (A 100 000-iteration run of the scripted stream is quadratic only because the test helper uses `Array.shift`, not the product.)
- Redaction: the `registerRequestSecrets` window in `ModelClient.stream` wraps the whole `yield*`; late error frames, `event: error` frames and `{error}` bodies are built inside it (tested with a dispatch-after-EOF frame). `partialText` is documented as never to be logged; nothing in stream.ts logs.
- Lifecycle: exactly one terminal event on every path I probed (done, error, cancel, truncation, throw); the grace timer is cleared in `finally` (fake-timer test fails if it is not); consumer `break` closes the socket (event-driven wait); no open handles; cancel before a read, during a read (HTTP layer) and in the grace race all give `cancelled: true` first. An abandoned `read()` after a grace win is cancelled by `ModelClient`'s `finally`.
- API fit: `done` carries `streamFormat`, `error` carries `partialText` and optional `streamFormat`; tool calls arrive whole just before `done`; `cancelled` is checked before `code`. Nothing here forces a rewrite for P3-10 (apart from L3), P3-20 or P3-27.
- Code rules: named exports, `.js` specifiers, no `any`, no `import.meta`, no Node-24-only APIs; the outbound guard test passes and stream.ts has no network imports; the fake-llm change is covered by a wire-bytes assertion in the unit-project format contract (the integration test addition needs Postgres and was not run).
