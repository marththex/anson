# P3-02 round 2 re-review (reviewer a)

**Verdict: not approved. 0 HIGH, 1 MEDIUM, 4 LOW.** M1 and L1 to L13 of round 1 are fixed and verified. The new `splitWrites` framing option has a bug, and it is the only thing blocking approval.

## Commands run

| Command | Result |
|---|---|
| `npx jest test/integration/fake-llm` x3 | 71/71 pass each time (about 1.6 s) |
| `npx jest test/integration/fake-llm --detectOpenHandles` | 71/71 pass, no open-handle report |
| `npm run e2e:server -- --self-test --no-build --fake-llm-port 63216` | ok |
| Scratch script (not in repo) with `startE2eServer` and that port | `fakeLlmUrl http://127.0.0.1:63216/v1`; POST returned 200 "Fake model reply."; port refused connections after stop |
| `npm run check:test-leftovers` | "No test leftovers." |
| eslint (7 changed files), prettier --check, `npm run typecheck` | clean |

I did not run `verify`. Beyond the suite I ran four scratch probes against the real server (scratchpad, not the repo).

## MEDIUM

**M2. `splitWrites` slices the serialized frame by UTF-16 code unit, so any astral character (emoji) is corrupted on the wire** (`test/support/fake-llm.ts:646-658`, used at 897-901).

- `text.slice(at, at+size)` can cut a surrogate pair in two. Each half goes through `res.write(string)` and is encoded as U+FFFD, so the bytes sent are wrong and no parser can recover them. A real network splits bytes, so a correct client would decode the original character.
- Probe: a reply of `héllo 😀 世界 ok` plus a tool call with `{s:'😀'}`, read through a conforming reader (CRLF, comments, multi-line data, `TextDecoder` with `{stream:true}`).

| Framing | Result |
|---|---|
| default, `crlf`, `comments`, `multilineData` | decode exactly |
| `splitWrites: 1` | Chat text, tool arguments, Responses text and Ollama text all come back as `héllo �� 世界 ok` |
| `splitWrites: 'random-seeded'` (seed 12345) | Chat and Responses happen to decode; the Ollama NDJSON text is corrupted |
| all options combined, random-seeded | the same Ollama text is corrupted |

- The opposite also holds: because splits never fall inside a BMP multi-byte sequence (`é`, `世`), a client that decodes each chunk on its own (`chunk.toString()` without a streaming decoder) is never caught. That is the exact bug design 9.4 ("buffered across chunks") and the P3-08 parsers need this option to expose.
- The coordinator's question: splitting inside multi-byte characters at the byte level is correct, and valuable. What the fake does is different, because it corrupts the character.
- Fix: serialize the frame to a `Buffer` (`Buffer.from(text, 'utf8')`), cut the Buffer at the chosen sizes, and `res.write(buffer)`. Add a test with `héllo 😀 世界` and `splitWrites: 1` and `'random-seeded'` on Chat, Responses and `/api/chat`. It must reassemble through a `TextDecoder` with `{stream:true}`, and it should also assert that decoding each chunk separately yields U+FFFD, which proves the split fell inside a character.

## LOW

**L14. The split test does not assert that splitting happened** (`fake-llm.int.test.ts:924-966`). `sizes` is collected and never asserted. `fetch` can coalesce small writes, so the test could pass with nothing split. The test is also ASCII-only (this is why M2 got through). Fix: assert on the server side (for example the number of `write` calls through a `net` client reading raw data events) or assert `sizes.some(s => s < frameLength)`, and use non-ASCII text (see M2).

**L15. `streamError.afterFrames` larger than the frame count puts the error after the normal end** (`fake-llm.ts:877-883`). Probe: `afterFrames: 999` on Chat gives `... finish_reason stop ... data: [DONE]` and then `data: {"error":...}`. No real server does that. Fix: clamp to the number of frames before `[DONE]`, or reject a value past the end with a clear error.

**L16. `splitWrites` waits 1 ms between pieces** (`fake-llm.ts:899`). On Windows a 1 ms timer can take up to about 15 ms, so `splitWrites: 1` on a long frame (a full Responses `completed` event is a few KB) takes seconds, and can push a test past the 5 s Jest default. The suite is currently fast. Fix: use `setImmediate` (or `socket.cork` / a `drain` wait) to separate the writes, or document the cost.

**L17. Responses reply with reasoning only and `finish: 'stop'` has no message item** (`fake-llm.ts:395`). This is the M1 condition applied to a `completed` reply. The real API for a completed response normally includes a message item, so an adapter written against that would pass. It is a very rare script shape, and the earlier behaviour (empty message) was no better. Suggest: when `finish` is `stop` and there is no text and no tool calls, always emit the message item; omit it only for `length` and `filtered`.

## Verified: round 1 fixes

- **M1.** Probed the JSON and SSE output of every case; the types are:

  | Reply | Output item types | Status |
  |---|---|---|
  | tool call only | `function_call` | completed |
  | empty reply | `message` | completed |
  | reasoning + text | `reasoning`, `message` | completed |
  | reasoning + tool call | `reasoning`, `function_call` | completed |
  | reasoning only, `length` | `reasoning` | `incomplete`, `max_output_tokens` |
  | text, `length` | `message` | `incomplete` |
  | text, `filtered` | `message` | `incomplete`, `content_filter` |

  The SSE stream for the reasoning-only `length` reply runs `created, in_progress, output_item.added, reasoning_summary_*, output_item.done, response.incomplete`, and its final response has `output: ['reasoning']`. No other Responses case is broken. The only deviation is L17.
- **L1.** `usage: null` is present on every non-final Chat chunk when `include_usage` is set; the last chunk has `choices: []`. Tested.
- **L2.** `toolCallStyle: 'single'`, `crlf`, `comments` and `multilineData` all decode with a conforming reader (probe above). The pretty-printed multi-line JSON re-joins to valid JSON. `splitWrites` is the issue (M2, L14). The random split uses a per-reply mulberry32 seed, so two requests split the same way (tested).
- **L3.**
  - `response.in_progress` follows created.
  - `encrypted_content` is only on `output_item.done` and in the final response.
  - `filtered` is `incomplete` with `content_filter`.
  - `streamError` shapes (probed):

    | Format | Frame sent | Matches the real API? |
    |---|---|---|
    | Chat | `data: {"error":{message,type,code}}`, no `[DONE]` | yes |
    | Responses | `event: error` with `{type:'error', code, message, param:null, sequence_number}`, then `event: response.failed` whose `response.status` is `failed` and `response.error` is `{code, message}` | yes |
    | Ollama | `{"error":"boom"}` line | yes (HTTP 200, as real Ollama) |
- **L4.** Ollama thinking frames come first, then content, then tool calls, then done. Tested.
- **L5, the 422 choice.** Design 9.5 retries network errors, 408, 429 and 5xx, and fails other 4xx at once, so a 422 is neither retried nor treated as auth (401/403). Design 9.3 only treats a 400 that mentions the schema or `response_format` as the prompt-only fallback. The coder's claim holds. One caveat: REQ-PROV-04.3 retries on any 4xx that names `reasoning_effort`. The unmatched message holds only the index, path, format, tool names, counts and 80 characters of the last user text, so that needs the user text itself to contain the word, which is not a practical risk. `assertNoUnmatched()` throws with the description of each unmatched request (probed), and the suite's `afterEach` calls it after `stop()`. A malformed body is a 400 and is not counted as unmatched.
- **L6.** An 11 MB body gets 413 `request_too_large` in about 28 ms with `Connection: close`, and is not recorded. The body is drained without being kept, so memory is bounded.
- **L7 to L13.**
  - `addScript({first:true})`, the JSDoc, and the default error types and codes by status.
  - `contextOverflowReply`, `GET /v1/models`, and the comments in `scripts/e2e-server.ts`, `scripts/dev-support.ts` and `e2e/global-setup.ts`.
  - Tests for `reset`/`setScripts` use counts, the 429 default body, the invalid-JSON message, `disconnectAfter:0` on SSE, NDJSON and Ollama, Ollama `done_reason`/`eval_count`/streaming truncation, and the window boundaries on both formats.
  - The `stop()` poll limit is raised to 5 s.

## Stability and boundaries

- There were no failures and no open handles over four runs. The timing assertions have wide margins.
- The server binds loopback only.
- The fake is not in `dist` or the production build, and uses only `node:` built-ins.
- Playwright loaded `scripts/e2e-server.ts` with the fake import in round 1, and nothing in that wiring changed beyond comments.

## Required for approval

Fix M2 (split bytes, not code units, and add the non-ASCII test). L14 to L17 can be fixed in the same pass, or carried over to P3-08 and the first e2e task that uses the fake.
