# P3-02 round 3 re-review (reviewer a)

**Verdict: approved. 0 HIGH, 0 MEDIUM, 1 LOW.** M2 and L14 to L17 are fixed and verified with evidence.

## Commands run

| Command | Result |
|---|---|
| `npx jest test/integration/fake-llm` x3 | 80/80 pass each time (about 1.1 s) |
| `npx jest test/integration/fake-llm --detectOpenHandles` | 80/80 pass, no open-handle report |
| Same suite x10 with 8 busy-loop node processes running at the same time (CPU stress) | 80/80 pass in all 10 runs |
| `npm run e2e:server -- --self-test --no-build --fake-llm-port 60040` | ok |
| Scratch script (not in repo) with `startE2eServer` and that port | `fakeLlmUrl http://127.0.0.1:60040/v1` reachable (200); the port refused connections after stop |
| `npm run check:test-leftovers` | "No test leftovers." |
| eslint (6 changed files), prettier --check, `npm run typecheck` | clean |

I did not run `verify`.

## Verified

**M2 (byte splits).** `splitPieces` (`fake-llm.ts:651-663`) now encodes the frame with `Buffer.from(text,'utf8')` and cuts the Buffer by bytes, so a cut can land inside a multi-byte character.
- Re-ran the round 2 probe (`héllo 😀 世界 ok`, tool call `{s:'😀'}`, a conforming CRLF/comment/multi-line reader with a streaming `TextDecoder`) over every framing option on Chat, Responses and Ollama. All 7 framings decode exactly. Previously 3 failed.
- The M2 test in the suite is a real proof:
  - It reads raw `node:http` chunks, so there is no fetch-level coalescing.
  - It asserts the server made more than 50 writes of at most 1 byte, or at most 16 for the seeded split (via the `onWrite` hook).
  - It asserts that a streaming decoder reproduces the exact bytes and text, with no U+FFFD.
  - It asserts that decoding each chunk separately does produce U+FFFD, which shows a chunk boundary fell inside a character and would catch a parser that does not buffer bytes.
  - It covers all 3 formats x 2 split modes = 6 cases.
- The U+FFFD assertion could in theory flake if the client coalesced every boundary, but the text has several multi-byte characters across many frames. I stress-tested with 8 CPU burners, 10 runs of the whole suite, and saw no failure.

**L14.** The `onWrite(bytes)` hook is used by the M2 test as above.

**L15 (clamp).** Frames are filtered to those before `[DONE]`, and `afterFrames` is clamped to `real.length - 1`, so the error replaces the terminal frame (Chat finish chunk, Responses `completed`, Ollama done line) and `[DONE]`. Test: `afterFrames: 999` on Chat gives no `[DONE]` and no `finish_reason: stop`, with the error chunk last; Responses ends `error, response.failed` with no `response.completed`; Ollama ends with `{error}` and has no `done:true`. That is what a real mid-stream failure looks like: the stream just stops with an error and never sends the normal ending. One edge case is the LOW below.

**L16 (timing).** The pieces are separated by `setImmediate` (`nextTick`), not by a timer, and `setNoDelay(true)` is set on each socket. A 1-byte split of a 200,000-character frame wrote 7,852 pieces in the first 150 ms (about 52 per ms, no 15 ms Windows timer granularity). The suite's speed test has a 3 s bound for a 2,000-byte frame, which is generous.

**Stop signal.** I started a 1-byte split stream of about 600 KB, read the first chunk, waited 150 ms, and called `stop()`:
- `stop()` returned in 1 ms.
- No further `onWrite` calls occurred in the next 300 ms.
- The client's `reader.read()` rejected, which is the expected result of a destroyed connection.

`nextTick` checks `signal.aborted` between every piece and `writeChunk` resolves on a destroyed response, so no timer or write is left pending (and `--detectOpenHandles` is clean).

**L17.** Responses reasoning-only reply: `stop` gives `['reasoning','message']`; `length` gives `['reasoning']` (`incomplete`, `max_output_tokens`); `filtered` gives a content-filter `incomplete`. The other round 2 cases (tool call only, empty, reasoning with text, reasoning with tool call, text with length) are unchanged. The suite tests `stop`, `length` and `filtered` for JSON and SSE.

**Windows timing.** The remaining timers are the explicit `delayMs`/`chunkDelayMs` ones, and their tests have margins of at least 2x (`>= 100` for a 120 ms delay, `>= 150` for four 60 ms gaps, `< 1500` for a 150 ms timeout against a 2 s delay). They were stable in 14 runs plus the CPU-stress runs.

## LOW (remaining, not blocking)

**L18. With `stream_options.include_usage`, a Chat `streamError` with a large `afterFrames` still sends the finish chunk first** (`fake-llm.ts:889-896`). The "terminal" frame is the last non-`[DONE]` frame, which is the usage chunk in that case. Probe: `afterFrames: 999` with `include_usage` produced role, content, a `finish_reason: "stop"` chunk, then the error. A real failure before usage normally cuts off before the finish chunk, and a parser that treats `finish_reason` as completion could ignore the error that follows. Suggest clamping so that the error also replaces the finish chunk (drop the last two real frames when usage is included), or documenting it. This applies only to the large-`afterFrames` case; the default `afterFrames: 1` is unaffected.

## Carry-over

Nothing is required for approval. L18 can ride along with P3-06 (Chat adapter) tests if it ever matters.
