# P3-08 final delta check A (after a2: fix rounds 2 and 3)

Verdict: **approved**: 0 HIGH, 0 MEDIUM, 1 LOW (informational).

`npx jest src/server/providers`: 8 suites, 848 tests, all pass. ESLint and Prettier are clean. `tsc --noEmit` is clean for `tsconfig.server.json` and `tsconfig.test.json`. I ran no DB tests and no verify. I re-ran my own probes through the real `ModelClient` against a raw server, and through the readers with scripted streams. The probes are deleted.

## Drain window with the held-open, cancel and close probes

Probes use a raw server that keeps the connection open.

| Scenario | `done` delivered | Iteration ends | Server saw socket close |
|---|---|---|---|
| Responses `response.completed`, held open | 17 ms | 270 ms (the 250 ms drain) | 276 ms |
| Same, consumer `break`s at `done` | 3 ms | 4 ms | 6 ms |
| Same, caller aborts at 100 ms (inside the drain) | 3 ms | 101 ms | 103 ms |
| Same, `runtime.close()` at 100 ms | 2 ms | 102 ms | 103 ms; `close()` resolved at 103 ms |
| Responses completed, server then closes normally | 3 ms | 3 ms | 3 ms |
| Responses completed, then endless junk (20 KB every 5 ms) | 2 ms | 25 ms (the 64 KiB cap) | 26 ms |
| Responses completed, late error 50 ms later, then close | 2 ms | 54 ms, `text,done` only | 54 ms |
| Chat finish + usage + `[DONE]`, held open | 3 ms | 253 ms | 254 ms |
| Chat finish with no usage (grace path, held open) | 2004 ms | 2005 ms (no drain) | 2006 ms |

- **Exactly one terminal event, and `done` is never delayed.** In every row `done` is the last event. An abort or `close()` during the drain adds no `error`, because the drain loop checks `signal.aborted`, the pending read returns an error `Result` and the drain ends silently.
- **A late error is never read.** An endless post-end stream is bounded by 250 ms and 64 KiB.
- **My M1 results still hold:** a complete reply on a held-open connection never ends as `provider_timeout`. The drain only costs the end of the iteration up to 250 ms, and only for a hold-open server.
- **Cleanup.** The drain timer is cleared in a `finally`. The read abandoned at expiry is cancelled by `ModelClient.stream`'s `finally`, so the socket closes in every row. The grace-ended path is not drained.

## Delta review

- **Tool-call cap and id `Map` (correctness, DoS).**
  - **Cap in the stream reducers.** `byId` is O(1). Calls and Responses items are capped at 128. `byIndex`, `byId` and `open`/`done` only point at existing items, so they cannot grow past the cap. Probes:
    - 128 id-only calls pass;
    - 129 give `provider_bad_output` "too many tool calls";
    - 60 000 id-only calls fail in 40 ms.
  - **Cap in whole replies.** The cap also holds in `parseChatCompletionsReply` and `parseResponsesObject`.
  - **Error messages and normal replies.** They are fixed text with no model content. A normal reply (reasoning, message and a few calls) is unaffected.
- **Argument depth.**
  - **String arguments.** `exceedsDepth` is a linear scan that skips strings. 100 000 `[` as the arguments finishes in 1 ms and stays a raw string.
  - **Object arguments.** `valueExceedsDepth` is iterative and, for an object nested too deeply, returns the fixed constant `TOO_DEEP_ARGUMENTS`, which carries no model content. The constant is not `{}`, which the author argued correctly so a tool never runs with defaults.
  - **Valid JSON is never misjudged.** A closer-before-opener trick can only make invalid JSON look shallow, and `JSON.parse` rejects invalid JSON anyway.
- **Format detection.**
  - **JSON label on an SSE body.** Read as SSE for a 1-byte split, a split BOM and a leading comment.
  - **Unchanged cases.** NDJSON under a JSON label (1-byte chunks), a pretty-printed whole JSON reply, a BOM before whole JSON, an empty body, HTML, a blank body and forced `sse` on a JSON body behave as before.
  - **`streamFormat` before detection.** It is now absent on pre-detection errors: an empty body, HTML, a blank body. It is `none` only for a whole JSON reply, which is the intended meaning.
- **Chat `finish_reason:"error"`:** a `provider_error` with a fixed message and the partial text kept; probed.
- **First non-empty tool name wins:** no more joined names.
- **Tests.** The tight wall-clock assertions were replaced with read counts and generous bounds. No new flakiness surfaced in my runs.
- **Privacy.** No new logging. The new error strings and `TOO_DEEP_ARGUMENTS` are constants, and `partialText` handling is unchanged.

## Regression check on M1, M2 and L1-L5

All still hold:
- **M1:** held-open Chat and Responses streams end as `done` (rows above).
- **M2:** the incremental probe is unchanged apart from the JSON-label override. The BOM and chunking cases above show no regression.
- **L1-L5:** unchanged.

## LOW (informational)

- **Drain latency.** A consumer that waits for the iterator to finish, instead of returning at `done`, pays up to 250 ms per call against a hold-open server. This is the same observation reviewer B made (L-b2-1) and is by design. P3-20 and P3-27 should `break` at `done`; that path closes the socket in about 3 ms.
