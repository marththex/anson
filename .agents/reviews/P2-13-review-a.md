# P2-13 review A (SSE bridge, hub, stream endpoint)

Verdict: NOT approved (0 HIGH, 1 MEDIUM, 6 LOW).

## Results of the runs
- `npx jest test/integration/sse --detectOpenHandles` run 3 times (twice with the flag, once without): 23/23 pass each time, ~10 s, no open-handle warnings, no flakiness seen.
- `npm run verify`: lint, typecheck, 82 suites / 2051 tests passed (2 skipped, pre-existing), coverage over threshold, server and web build OK.
- `npm run check:test-leftovers`: "No test leftovers."
- I wrote a throwaway probe test (deleted afterwards; `git status` shows only the task's files) to attack the stream. Findings below come from it.

## What I verified and found sound
- Auth: anonymous 401 (session hook default-deny, the route carries no `PUBLIC` config). Non-member and unknown board: identical 404 status, body (except request id) and headers over 30 paired requests; avg 2.0 ms vs 1.7 ms, same single `loadBoardContext` query for both. No oracle. HEAD request is served without leaking a hub entry (streamCount 0).
- Frames: the row query selects only id/type/entity_type/entity_id/item_id/entity_version/actor_type/actor_id (uuids, ints, codes). Retro frame is `{retroId}` validated as a uuid. Malformed `anson_board`/`anson_control` payloads (not JSON, `null`, `[]`, strings, numbers, 1e400, 1.5, "7", wrong types, `userId: 5`) were ignored or became a resync; no throw, no problem logged, stream and bridge stayed up and later events were delivered.
- Replay is scoped by `e.board_id = $1`: asking board A's stream with a Last-Event-ID taken from board B returned only A's later event. Registration happens before the replay query and live frames are buffered and de-duplicated by `lastSentId`, so there is no gap/duplicate; ids are commit-ordered per board by the board lock (migration 0003 comment), so a lower id arriving after a higher one cannot happen for one board.
- Close paths: control closes by user (+board), ping/recheck intervals are cleared in `close`, hub entries removed, `preClose` calls `closeAll`. Slow reader: stream is cut when write+read buffers exceed 1 MiB (probe: cut after about 1.29 MB queued).
- Bridge: dedicated `pg.Client`, `error` listeners always attached (also on dead clients), backoff, resync after any gap including a failed first connect, no password in messages (`registerUrlPassword` + `redactError`), timers cleared in `stop()`.
- `docs/decisions.md` entries match the code (checked each claim: backoff values, resync-without-id after reconnect, gap resync id, regex 15 digits, 1 MiB cap, preClose, unref).

## Findings

### MEDIUM
**M1. A `Last-Event-ID` above the board's newest event id silently turns the stream into a black hole.**
`src/server/sse/hub.ts:278` (`lastSentId: params.lastEventId ?? 0`) with the dedupe at `hub.ts:172-175`, and the replay at `hub.ts:245-268`, which does nothing when no rows come back. Probe: connect with `Last-Event-ID: 999999999999999` (passes the 15-digit regex at `api/stream.ts:9`), then commit an item event: the stream received only `retry: 3000`, never the event, and no resync. Every live frame with id <= that value is dropped. Realistic triggers: a database restored from a backup or recreated (the browser's `EventSource` keeps resending its stale last id until a larger id arrives, which never does), or any client bug. The task asked that ids beyond max are handled.
Fix: in `replay` (or in `open`), when `after` is greater than `select max(id) from events where board_id = $1` (cheap, only needed when the replay returns 0 rows or always), send the same `id: <newest>\nevent: resync` frame and set `lastSentId` to the newest id (not to the client's value). Simplest: after the replay query, if `rows.length === 0`, run the max query; if `after > max`, write the resync frame and set `lastSentId = max`. Add a test (stale id, then a new event must arrive and a resync must come first).

### LOW
**L1. A stream cut for back-pressure is ended gracefully, so its memory and socket stay held.** `hub.ts:163` (`out.end()`) is used by `close()`, and `close()` is what `write` calls at `hub.ts:177` when the client is not reading. Probe: after the cut the 1.29 MB stayed queued; the data was delivered and the response ended only after the client resumed reading. A stalled client therefore keeps about 1 MiB plus a socket indefinitely (the hub entry and timers are gone, so no further growth). Fix: in the back-pressure path call `stream.out.destroy()` (after `close(stream)`), keep `end()` for the control/shutdown closes.

**L2. The two guards above have no test.** The 1 MiB cut-off (`hub.ts:16,177`) and over-max `Last-Event-ID` are not in `sse.int.test.ts` (the 23 tests cover the rest well). Add both with M1/L1.

**L3. One global delivery chain with one query per event.** `hub.ts:325` serialises every board's notifications behind one promise, and `hub.ts:218` loads each event separately. If one `loadEvent` hangs (network black hole; the pool has no statement timeout), live updates for every board stall silently, and a command that writes hundreds of events (sprint completion carry-over) costs hundreds of sequential round trips. Fix (optional): batch `where id = any($1)` per notification burst, or give the query a `statement_timeout`/race with a timeout that falls back to a resync frame.

**L4. Bridge edge cases.** (a) `bridge.ts:165` `await connecting` can make `stop()` wait up to `CONNECT_TIMEOUT_MS` (10 s) when the database is unreachable at shutdown; abort the pending client instead (`next.end()` in `stop`). (b) `bridge.ts:135` resets the backoff on every successful LISTEN, so a server that accepts and immediately drops the connection is retried every 250 ms; reset the backoff only after the connection has stayed up for a few seconds. Low impact; both only matter during DB trouble.

**L5. Wiring convention.** `app.ts:176` registers the route only when `sse` is given and silently ignores `sse` without `auth`. `main.ts` always passes both, so production is fine, but a test or future caller that forgets `sse` gets a 404 instead of an error, and the existing route-table test in `auth.int.test.ts` (which walks `routes` and checks 401 for every `/api` GET) builds the app without `sse`, so it never covers the stream route. Fix: throw in `buildApp` if `deps.sse && !deps.auth`, and let the sse test also assert the route appears in an `onRoute` list with no `config.auth`.

**L6. No per-user or per-IP stream cap.** The design does not ask for one, and the global 300/min per-IP rate limit bounds the open rate, but a signed-in member can hold hundreds of streams (each: a socket, two timers, a PassThrough). Consider a small per-user cap (for example 20), answered with the oldest stream closed, if you want a hard bound. Informational.

## Notes (no action)
- Revoked sessions (logout, password change, admin revoke) and an admin demoted to user close open streams only at the next 60 s re-check; design 4.5 asks for control messages only for member removal and deactivation, so this matches the design. A member-to-viewer change needs nothing (frames are identical and carry no content).
- A stream does not slide the session's idle expiry (re-check is read-only), so a tab that only watches ends with its session's idle expiry; this is consistent with "the stream closes when the session expires".

---

# Round 2 (re-review of the fixes)

Verdict: **APPROVED** (0 HIGH, 0 MEDIUM, 1 LOW).

## Results of the runs
- `npx jest test/integration/sse --detectOpenHandles` twice: 28/28 pass both times, no open-handle warnings.
- `npm run verify`: passed (82 suites, 2056 passed, 2 skipped, build OK). `npm run check:test-leftovers`: "No test leftovers."
- Throwaway probe tests (deleted; `git status` shows only the task's files) re-attacked the fixes, see below.

## Round-1 findings, each checked against code and by running it
- **M1 fixed.** `hub.ts:307` starts `lastSentId` at 0; it is set only from real ids (`sendResync` at 261-264, replay rows at 291-296) or to `after` when `after <= newest` (288). Probe with `Last-Event-ID: 999999999999999`: frames were `retry`, `resync id=30003` (the board's real newest), then a live `board` frame 30004. Live events are no longer dropped. Race check by reasoning: if an event commits between the empty replay and the max query, either `after <= newest` (stream stays at `after`, buffered frame delivered) or the resync id is still below the new event's id (buffered frame delivered after it). No loss, no duplicate.
- **`id: 0` for a board with no events:** sane. The client then reconnects with `Last-Event-ID: 0`, which replays from the start (nothing to replay) or, if the board has since grown past 500, gets one resync with the newest id. In practice every board has its `board.create` events, so it is theoretical.
- **L1 fixed.** `close(stream, true)` destroys the PassThrough on the back-pressure path (`hub.ts:156-170,183`). End-to-end probe (tiny cap, 30,000 flood events, paused client): the stream was removed from the hub, the client's response closed abruptly after it resumed reading, and `app.close()` returned in 3 ms. Control and shutdown closes still use `end()`.
- **L2 fixed.** New tests: over-max id (resync first, then live) and a hub-level back-pressure test with `maxBufferedBytes`. A real HTTP stalled client is hard to test because loopback kernel buffers absorb about a megabyte (my probe with 400 events did not trip a 3000-byte cap), so the hub-level test is the right level.
- **L4 fixed.** `stop()` destroys the in-progress connect's socket (`bridge.ts:197-203`) and the backoff resets only after `stableAfterMs` (`bridge.ts:160-164`; cleared in `lost` and `stop`). Probes: stop against a server that accepts and never answers returns at once; stop against a refused port, and against a server that resets mid-handshake, is clean.
- **L5 fixed.** `buildApp` throws on `sse` without `auth` (`app.ts`), and tests assert the route is registered without `auth`/`csrf` config.
- **L3 and L6** are recorded in `docs/decisions.md` as known limitations for Phase 8; the entries are accurate. Accepted.

## Specific checks requested
- **Unawaited close of dropped clients (`closeQuietly`, and `lost`'s `end().catch`):** every path attaches a no-op `error` listener after `removeAllListeners` and before the `end()`, and the returned promise has a `.catch`, so neither a rejection nor an `error` event can escape. Probe with listeners on `unhandledRejection` and `uncaughtException` across: 6 forced backend terminations (backoff 20-50 ms, `stableAfterMs` 100), terminate then `stop()` twice, refused port start/stop, a silent server, and a server that resets the connection mid-handshake. Result: zero unhandled rejections or exceptions.
- **Backoff behaviour:** a connect that drops before the stable timer keeps the doubled backoff (250, 500, ... up to the cap), and the reset happens only after it has stayed up.

## Findings
### LOW
**L7. `bridge.ts:200-202` reaches into pg internals** (`client.connection.stream`) to abort a pending connect. It fails soft (if a pg upgrade renames it, `stop()` falls back to waiting up to the 10 s connect timeout), but nothing tests that shape other than the existing blackhole test, which would catch a break in CI. Keep as is; note it for dependency upgrades. No action needed now.
