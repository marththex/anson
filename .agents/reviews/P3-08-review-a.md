# P3-08 review A: streaming parsers (SSE and NDJSON) with format detection

Verdict: **not approved**: 0 HIGH, 2 MEDIUM, 5 LOW.

`npx jest src/server/providers`: 15 suites, 1381 tests, all pass. ESLint and Prettier are clean on `src/server/providers` and `test/support`. I ran no DB tests and no `verify`. All probes were throwaway scripts (a raw `http` server plus the real `ModelClient`) in the OS temp dir, now deleted.

## Acceptance lines

| Line | Result |
|---|---|
| auto detection, forced `sse` / `ndjson` / `off`, reported format | OK. Probed: SSE, `application/json` whole reply (`streamFormat: 'none'`), unlabelled JSON, an SSE body under `text/plain` (a BOM is stripped), an HTML 200 (`provider_bad_output`), forced `ndjson` on an SSE-labelled body (`ndjson`). |
| deltas, buffered tool args, reasoning, usage, both formats, ends with `done` or `error` | OK. Probed parallel calls with index plus an id only on the first chunk (correct). Calls with no index and an id only on the first chunk of each call (correct). Usage, reasoning and the Responses reasoning/`encrypted_content` path go through `parseResponsesObject`. |
| tests: SSE, NDJSON, mid-stream disconnect, non-stream JSON, both formats | OK. Probed a disconnect: `text,error`, `provider_error`, `partialText:"Hello"`, 1 request with `maxRetries 2`. The pre-first-byte retry is covered by the contract test and matches the HTTP layer (design 9.5). |
| P3-02 carry-over (hostile framing matrix on 3 formats, `streamError`, fake drops finish and usage) | OK. The matrix is in `format-contract.ts:575-600` and the Ollama block in `stream.test.ts`. The fake change is correct and guarded by the integration test. |
| P3-05 carry-over (cancel, empty 2xx, 200 `{error}`) | OK. Probed cancel: `provider_error` with `cancelled:true`. Empty 2xx (SSE-labelled, unlabelled): `provider_bad_output`, 1 request, no retry. A 200 JSON `{error}` and an SSE `{error}` as the first event go to `provider_auth` through the shared helper. |
| P3-06 carry-over (L-a), secrets window | OK. Probed the key echoed in a 200 JSON error, an SSE first-event error and an `event: error` after text: all `[redacted]`. A test covers an error frame dispatched after EOF. |
| P3-06 B (L4), reported format | OK. Required on `done`, optional on `error`. |
| P3-07 B (L5), `parseResponsesObject` | OK. The final response is built from the event's `response`; the rebuild happens only when `output` is empty. |

## Findings

### MEDIUM

**M1. A complete reply on a connection the provider keeps open ends as `provider_timeout`.** `src/server/providers/stream.ts:360-428`, `responses.ts` (`response.completed` case), design 9.4 "keeps reading to the end of the body".
- Probe, raw server with `timeoutMs 1500`: a Responses stream `response.output_text.delta` plus `response.completed`, connection left open, took **1505 ms** and ended `error provider_timeout` with `partialText:"Hi"`. The complete reply is thrown away.
- A Chat stream with finish and usage but no `[DONE]` behaves the same (1519 ms, error). With `[DONE]` it ends in 4 ms, so the `[DONE]` case is fine.
- Real providers close the body, so normal use is fine. Any gateway or proxy that holds the SSE open (or a misbehaving local server) makes every call take the whole idle timeout and then fail. Test connection (P3-10) would show a working provider as failing.
- Design 9.4 itself says a stream with a complete payload counts as done, and `response.completed` / `response.incomplete` is by definition the last Responses event.
- Fix:
  - Add `ReducerStep.end?: true`. The Responses reducer sets it on `response.completed` / `response.incomplete`. The driver then cancels the read and calls `finish()`.
  - For Chat, finish once `finish_reason` has been seen and the usage chunk has arrived (or `include_usage` was not requested).
  - Alternatively, or additionally, treat an idle-timeout read error after a complete state as the end of the body. Payload `{error}` events still fail, as now.
  - Add a raw-server test for each format.

**M2. Quadratic CPU while the format is not yet decided (a blank-body flood).** `stream.ts:375-379` (`concat(held)` and `sniffFirstBytes` on every chunk), and `stream.ts:398-405` for JSON labels (`decode(concat(held))` on every chunk that contains a newline while all lines are blank).
- Probe, unknown content type, body of spaces in 1 KiB chunks. CPU time quadruples per doubling: 1 MiB: 188 ms, 2 MiB: 422 ms, 4 MiB: 1422 ms. That extrapolates to about 90 s for the 32 MiB cap. At a realistic 64 KiB chunk size it is about 1.4 s.
- Memory is bounded: the HTTP layer's `MAX_REPLY_BYTES` works. I probed an 8 MiB single SSE line (read in 55 ms, then failed as invalid JSON) and a 40 MiB line (`provider_bad_output` "too large" in 122 ms). `partial` in the line splitter and `held` can therefore never exceed 32 MiB. The only gap is the CPU cost, and the sniff loop also allocates an array per byte (`[0x20,…].includes`).
- A compromised or hostile provider endpoint can pin the event loop for each request at no cost to itself.
- Fix:
  - Fail with `provider_bad_output` once the leading blank run exceeds a few KiB (for example 64 KiB) with no content byte.
  - Sniff only the new bytes. Track `sawContent` and the first non-blank offset incrementally.
  - Replace the `[...].includes` per-byte test with a comparison.
  - Add a test: 128 KiB of spaces in 1-byte or 1 KiB chunks must fail fast.

### LOW

- **L1. `partialText` is model output with no sensitivity note.** `types.ts:113`. The design says it is "for the UI only". `ModelError.bodyPrefix` carries a "never log" warning, but `partialText` has none. Add the same doc comment: do not log at default levels. A grep shows nothing logs it today.
- **L2. One non-JSON `data:` line fails the whole stream.** `stream.ts:306-318`. A heartbeat such as `data: ping` or `data: keep-alive` (some gateways send these) kills a good reply with `provider_bad_output`. Consider skipping an unparsable data line, or only a short non-`{` one, before failing. Document the choice in decisions.md either way.
- **L3. The text events may not add up to `response.text`.** `stream.ts:286`. The remainder is sent only if `response.text.startsWith(streamed)`. If a server trims or normalises the final text, the consumer's deltas and `response.text` differ with no signal. Low risk, but the comment says they always add up.
- **L4. Item key collision in the Responses reducer.** `responses.ts` `keyOf`. An item with no `id`, no `item_id` and no `output_index` is keyed `#undefined`, so two such items overwrite each other in `open`. This is exotic. Fall back to a counter key.
- **L5. Test weaknesses.**
  - `stream.test.ts:1402-1410` uses two 120 ms sleeps and a 2 s bound. The assertions are upper bounds, so a flake is unlikely, but it is timing-based.
  - `format-contract.ts:662`, "include_usage with large afterFrames", would still pass without the fake fix, because the driver rejects an error after finish anyway. Only the integration test in `fake-llm.int.test.ts` guards the fake. That is fine, but the contract test title overstates what it checks.
  - There is no test for a connection kept open after completion (M1) or a blank flood (M2).

## Notes on the requested checks

1. SSE parser:
   - Byte-safe UTF-8: a streaming `TextDecoder` plus seeded and 1-byte splits.
   - CR / LF / CRLF: including a CR at the end of a chunk (`skipLineFeed`).
   - Comments, `event:`, `data:`, `id:`, `retry:`: correct; the unknown fields are ignored.
   - Multi-line data, `[DONE]`, a last event with no blank line, BOM: all fine.
   - Caps: inherited from the HTTP layer (32 MiB total, verified). The parser has no cap of its own (see M2 for the CPU side).
2. NDJSON: the same line splitter, blank lines skipped, a final line without LF kept. No separate cap, covered by the HTTP cap.
3. Detection: the tables, the first-bytes sniff, the forced modes and `application/json` whole replies all behave per the decisions file. The `streamFormat` values were as expected in every probe.
4. Reducers: Chat tool-call keying by index then id, a new id on a known index, args as an object, the usage chunk with `choices: []`, and `usage:null` on other chunks. Error after finish is a failure (probed directly). Responses: `failed` / `incomplete` / `error` / a completed response carrying an error. `parseResponsesObject` is used on the final response.
5. Termination: exactly one terminal event in every probe. The no-retry-after-bytes rule and the retry before the first byte are correct (the HTTP layer reads the first chunk before returning). Keep-reading after completion: see M1.
6. Errors and privacy:
   - Redaction is correct, including an error built after EOF.
   - Cancel gives `cancelled:true`. A consumer `break` made the server see the socket close, and the `finally` in `ModelClient.stream` calls `source.cancel()`.
   - The driver and reducers add no timers or listeners; the HTTP layer removes its abort listener in `finish()`.
   - `partialText` is not redacted, but it is model text and not an echo of a secret; see L1.
7. fake-llm: the change (clamp by 2 for Chat with `include_usage`, else 1) is correct, and the integration test checks no finish chunk, no usage chunk and no `[DONE]`.
8. Tests are deterministic: the seeded rng in `stream.test.ts` and the fake's `random-seeded` mode. No `Math.random`.
9. Code rules: no `any`, named exports, `.js` specifiers, no `import.meta`, no Node-24-only APIs, no outbound HTTP in `stream.ts` or the reducers, no logging. Lint and Prettier are clean. `stream.ts` and the adapters do no I/O of their own.
