# P3-08 re-review A (fix round 1)

Verdict: **approved**: 0 HIGH, 0 MEDIUM, 1 LOW (new). All 2 MEDIUM and 5 LOW findings from round 1 are fixed.

`npx jest src/server/providers`: 8 suites, 830 tests, all pass. The suite count is lower than in round 1 because the smoke worktree is gone. ESLint and Prettier are clean. `tsc --noEmit` is clean for `tsconfig.server.json` and `tsconfig.test.json`. I ran no DB tests and no verify. I re-ran the raw-server probes through the real `ModelClient` and scripted-stream probes through the readers. The probes are deleted.

## M1: a complete reply on a held-open connection (fixed)

| Probe (raw server, connection kept open) | Before | Now |
|---|---|---|
| Responses `response.completed` | 1505 ms, `provider_timeout` | 3 ms, `done`, usage 4/1 not estimated |
| Chat finish + usage, no `[DONE]` | 1519 ms, error | 20 ms, `done`, usage 3/2 |
| Chat finish only, grace 300 ms | not covered | 303 ms, `done`, usage estimated |
| Chat finish only, default grace | not covered | 2004 ms, `done`, usage estimated |
| Chat finish, usage after 100 ms (grace 1 s) | not covered | 103 ms, `done` with the real usage |
| Chat finish, error after 100 ms (grace 1 s) | not covered | 106 ms, `error` (`bodyPrefix` "boom") |
| Chat finish, then the body closes with no usage or `[DONE]` | not covered | 3 ms, `done` |

- **The HTTP body is cancelled after an early end.** In every held-open probe the server's response socket reported `close` before I tore the server down. `ModelClient.stream`'s `finally` calls `source.cancel()`, which also resolves the `stream.read()` left pending when the grace timer wins the `Promise.race`. There are no unhandled rejections, because the HTTP layer's `read()` returns a `Result`.
- **Timer cleanup.** The grace timer is cleared in the driver's `finally`, which also runs when the consumer breaks. A fake-timer test asserts `getTimerCount() === 0` after both a finish-only and a finish-plus-usage reply. A caller abort during the grace period arrives as a cancelled read, then the `signal.aborted` check, and ends as `cancelled: true`.
- **The narrowed rule behaves as the orchestrator described.**
  - An error inside the grace period is a failure.
  - An error after `response.completed`, even in the same write, is not read, and the reply is `done`. That is the intended narrowing, and it is documented in design 9.4 and `.agents/notes/P3-08-decisions.md`.
- **Cost of the grace period.** A Chat server that stays open, sends no usage chunk and no `[DONE]` costs every call 2 s. A normal server sends `[DONE]` or closes, so this is only the misbehaving case. It is configurable through `streamTailGraceMs` and documented.

## M2: blank-body flood (fixed)

- **Flood probes.** Whitespace bodies in 1 KiB chunks (8 MiB, 65 KiB and 200 KiB) each fail in about 3-7 ms with `provider_bad_output` "starts with too many blank bytes", costing about 15 ms CPU. Round 1 took 1.4 s CPU for 4 MiB.
- **Linear work.** `createProbe` looks only at new bytes, and it stops scanning once the first line and the first 8 content bytes are known.
- **Tooling:** no tooling left over.

## Incremental detection

Checked directly against the readers, all correct:
- **BOM variants:**
  - a BOM split 1 byte / 2 bytes, then SSE;
  - a BOM in 1-byte chunks;
  - a BOM split across NDJSON;
  - a BOM before a pretty-printed whole JSON reply.
- **Content-type and framing variants:**
  - an SSE body under `text/plain` in 1-byte chunks;
  - `text/event-stream; charset=utf-8`;
  - NDJSON under `application/json` in 1-byte chunks (detected as `ndjson`);
  - `application/x-ndjson; charset=utf-8`;
  - a pretty-printed whole reply in 1-byte chunks under `application/json` (`none`);
  - a compact whole reply ending in CRLF.
- **Sniffing:** the `d` / `ata: ` prefix split across chunks still sniffs as SSE.
- **Blank prefix:** 70 KiB of blanks before the content fails; 30 KiB does not.
- **Not a bug:** a probe where blanks sit on the same line before `data:` loses that one event. That is correct SSE (the field name is then ` data`).

## L1-L5

- **L1 `partialText` doc:** fixed. `types.ts` says model output, never log, user-only.
- **L2 heartbeats:** fixed. `data: ping` is skipped; a value that starts with `{`, `[` or `"` and does not parse still fails, as does all-heartbeat ("carried no events"). Probed.
- **L3 text sum:** fixed by documenting that `done.response.text` is authoritative (types.ts, design).
- **L4 `keyOf`:** fixed with the fallback chain.
- **L5 tests:** the break test is event-driven (`RawServer.closed`), and the contract test asserts the raw bytes.

## New findings

- **LOW: design 9.4 contradicts itself.** The old sentence "An `error` event, an `{error}` payload or a failed response anywhere in the stream (after a finish chunk too) is a failure…" is still there. The new paragraph narrows it to errors before a terminal state or within the grace period. Reword the old sentence to "before the reply ends (see below)", so the two do not conflict. The same wording sits in the `stream.ts` file header and in the carry-over description, which is fine since the header's later bullet explains it.
