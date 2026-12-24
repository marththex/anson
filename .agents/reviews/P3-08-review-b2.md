# P3-08 review B, round 2 (re-review of fix round 2)

Run: `npx jest src/server/providers` passes (845 tests, 8 suites); stream suite with `--detectOpenHandles` clean (182 tests); eslint and prettier clean on `src/server/providers`, `test/support`, `docs/design.md`. No DB tests, no `verify`. Probes ran from the scratchpad with `tsx` (nothing in the repo tree).

Verdict: **approved** (0 HIGH, 0 MEDIUM, 4 LOW, all optional).

## Earlier findings, re-checked

- **H1 (quadratic id scan, no cap): fixed.** `byId` Map in `chat-completions.ts`; `MAX_TOOL_CALLS_PER_REPLY` = 128 in `tool-args.ts`. Probe with 60 000 id-only entries in one chunk: 25 ms to `provider_bad_output` (was 4.9 s and growing quadratically); same for 60 000 indexed and 60 000 id-less entries (18-29 ms); 20 000 chunks of one call each stops with the same error in 16 ms. Exactly 127 and 128 calls succeed, 129 fails, for id, index and no-id/no-index shapes. Maps stay bounded by the cap (a call is only created while `calls.length < 128`, and the maps only point at existing calls). Responses: 128 items succeed, 129 and 100 000 fail (170 ms). A realistic Responses reply (reasoning + message + 20 calls) passes.
- **Is 128 reasonable?** Yes. It is far above any real parallel-call fan-out (providers emit a handful, tens at the very most). On Responses it counts every output item (reasoning, message, web_search_call, calls), so a real reply needs 128 items before it is rejected. The failure is a clear `provider_bad_output`, not a hang.
- **L1 (JSON label on SSE body): fixed.** `application/json` + `data:` body is read as SSE (probe). `text/plain` unchanged.
- **L2: fixed.** `finish_reason:"error"` gives `provider_error` "ended the reply with an error", with partial text.
- **L3: fixed.** `streamFormat` is absent on errors before content arrives (empty body, HTML, blank SSE body), `'sse'` once SSE content was seen, `'none'` only for a whole JSON reply (including a JSON `{error}` body, which is a whole reply).
- **L5 (drain): works, see below.**
- **L6: partly.** The first non-empty name wins (no more `fg`). Two id-less calls reusing one index are still merged into one call (probe: name `f`, arguments `"{}{}"`). Rare, see L-b2-2.
- **L7: depth.** `exceedsDepth` is linear and non-recursive: 1 000 000-deep text answered in 1 ms; depth 64 is accepted, 65 is kept as raw text; brackets inside strings and escaped quotes are not counted; a valid JSON text can never drive the depth negative, so the counter cannot be fooled by closers.

## Drain window (checked on a real raw server, held-open connection)

- `done` is delivered at once (18 ms); only the end of the iteration waits (272 ms, i.e. the 250 ms drain). So `done` delivery is never held up. A consumer that `break`s/returns at `done` skips the drain: the loop ended in 3 ms and the socket closed 1 ms later.
- Abort during the drain: the iteration ended 23 ms in (20 ms timer plus the abort); `runtime.close()` during the drain: ended at 25 ms; both close in 0-2 ms and the process exits normally (no handles). The drain loop checks `signal.aborted` and the pending read rejects on abort; the timer is cleared in `finally`; the abandoned read after expiry is cancelled by `ModelClient`'s `finally`.
- Bounded: 250 ms and 64 KiB, errors and `null` end it, a late `{error}` frame is dropped unread (tested), grace-ended replies (body still open) are not drained, so no stall is added there. Keep-alive reuse is real: three calls, `connections === 1`.

## LOW (optional)

### L-b2-1. The drain adds up to 250 ms to the end of the iteration when the server holds the connection open
`stream.ts:638`. `done` arrives immediately, but a consumer that waits for the generator to finish (for example collecting all events, or a metrics wrapper) pays up to 250 ms per call against a hold-open proxy (probe 272 ms). Typical OpenAI-style bodies end right after `[DONE]`, so the delay is rare. P3-20/P3-27 should return on `done` rather than drain the iterator; worth a line in their notes.

### L-b2-2. Two id-less calls on the same index still merge their arguments
`chat-completions.ts:176-205`. `{index:0,name:'f',args:'{}'}` then `{index:0,name:'g',args:'{}'}` gives one call `f` with arguments `"{}{}"` (raw text). It no longer produces a garbled name, and servers that reuse an index normally send distinct ids (handled), so leave it unless a real server shows up.

### L-b2-3. Depth and count caps cover only streamed/stringified input
- `parseToolArguments` caps depth only for argument text. Arguments sent as a JSON object (`function.arguments: {...}`, a few servers) are kept as parsed: a 100 000-deep object passes through and `JSON.stringify` of it throws (probe). Same for the whole-reply parsers. If P3-20 stores or logs arguments, measure depth on the object too (an iterative walk) or `JSON.stringify` inside a try.
- The 128 cap exists only in the stream reducers; a non-stream reply with 500 calls is accepted. Consistent behaviour would apply the cap in `parseChatCompletionsReply` and `parseResponsesObject` too.

### L-b2-4. Heartbeat/keep-alive comments still reset the idle timer (carried to P3-20/P3-27 in plan.json)
Unchanged, no code; recorded so the run-level wall-clock limit is not forgotten.

## Regressions
None found. Chat and Responses probe suites from round 1 (OpenAI, Azure, Ollama, vLLM, OpenRouter comments and errors, full Responses event sequence, incomplete/failed/error events, whole JSON, NDJSON) give the same results except the intended changes above. Test timing asserts were made structural; no sleeps beyond a 30 ms pool-return wait in the connection-reuse test (event-free but generous).
