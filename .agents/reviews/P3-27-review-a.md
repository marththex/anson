# P3-27 review A (round 1)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 10 LOW.

## Evidence
- `timeout 2400 npm run verify`: exit 0 (lint, prettier, typecheck, 188 suites, 6558 passed / 2 skipped, coverage 96.2% lines, build).
- `test/integration/chat.int.test.ts` alone: 6 of 6 passes (26/26 tests each). Plus 3 passes under 16 CPU-burner processes. Plus 1 pass inside the full `verify` run. The coder's one-off failure did not reproduce, see L9 for the likely causes.
- Mutants (copy outside the repo, since deleted; the repo is untouched):
  - `FOR UPDATE` instead of `FOR NO KEY UPDATE`: killed (lock test).
  - Cancel without the thread-owner check: killed (2 tests).
  - Admin-only provider detail sent to everyone: killed.
  - `keepPartial` off: killed (2 tests).
  - Cancel query without the `board_id` scope: SURVIVED (L1).
  - Orphaned `running` row closed as `failed` instead of `cancelled`: SURVIVED (L1).
- `npm run check:test-leftovers`: no leftovers.

## Focus areas
1. Isolation holds. Every route goes through `boardFor`, so a non-member or removed member gets the board 404. Thread read, send and cancel return 404 for a non-owner, an Admin included. The board channel is readable by all members and send is refused with 403. A cancel on a run with no thread or a board-channel run is 404, because `user_id` is null. SSE events go through a per-request `Channel`, never a broadcast, so nothing leaks between users. CSRF/Origin and the session hook are global. The 20/min limit is keyed `user:<id>`, and the store is the plugin's bounded LRU.
2. Provider errors. Stored notices are fixed words only. The Admin detail goes live through `onModelError` and is never stored (the test checks the reload). `error_code` is code only. The test checks logs above debug for host and port. See L8.
3. Concurrency. `busy`, `live`, `starting`, `open`, the ping timer and the message timer are all cleaned up in `finally` or `release`. A disconnect only detaches the sink, and the run goes on and stores its answer (tested). A cancel or timeout aborts the signal, `done` is held until the timeout notice, and the order is partial, notice, close, message, done. Shutdown runs `chat.close()` in `preClose`. See L4 and L5.
4. Locks. `FOR NO KEY UPDATE` is still serialized between writers (40 concurrent appends, gap-free) and does not block an FK KEY SHARE. `appendMessage` and `setTitleIfEmpty` run in their own transactions with no board or user lock, so the AGENTS.md text is accurate. `anson-log` is justified: the chat routes write only `anson_*` rows through `db/conversations.ts` and `runs-repo.ts`, and the SQL-scan test still passes. See L10.
5. `keepPartial` only stores text when the task streams, and only `chat` has `stream:true`. Jobs, the board channel and sub-task child runs have an empty buffer, and `subtaskOf` is also guarded explicitly, so they stay silent. There is no double store: the buffer is reset on every reply and on every keep. See L6.
6. `requestMessage` is built from the stored row only (`trigger.ref` is the stored message id, and the test injects a comment). Every request run has a conversation id, and `runTask` also refuses a request run on a board channel. `main.ts` builds `createChatService`, which builds `createAnsonToolRegistry(createSubtaskHandlers(...))` and `createAnsonToolAccess` internally, so production is wired (the story-draft test goes through the real service).
7. Flake hunt: no failure in 10 isolated runs plus 1 full-suite run. See L9.
8. Tests are behavioural. They use the fake model server, with no snapshots, no internal mocks and no open handles (`app.close` and `harness.cleanup` in `afterEach`).

## Findings (all LOW)
- L1 (test gap, `test/integration/chat.int.test.ts`, `chat.ts:654-684`): two security-relevant paths are not pinned. (a) Cancel with a run id that belongs to another board, called through this board's URL, is untested, and a mutant without the `board_id` scope survived. (b) The orphan path (a `running` row that no process holds, closed `cancelled` after a restart, `chat.ts:666-674`) is untested, and a mutant survived. Fix: add a test that inserts a `running` request run on thread T and checks that the owner's cancel returns `cancelled` and releases the thread, and that the same id through board B's URL, or by another user, is 404 and leaves the row `running`.
- L2 (`chat.ts:583-591` before `:594-600`): the `busy` 409 is checked before ownership. A non-owner who knows a thread UUID gets 409 instead of 404 while that thread is mid-answer. The UUID is unguessable, so the exposure is small, but it also breaks "404 for everyone else". Fix: key `busy` by `boardId:conversationId` and set it after the ownership check, or check ownership first.
- L3 (`main.ts:114`): `createChatService({pool, clock, client})` passes no `logger` or `logError`. In production every `logError` call (the unexpected-error path in `chat.ts:635`, a run row that failed to close, a failed partial store) and every loop log goes nowhere. The user sees "Anson hit an unexpected error" and the operator sees nothing. Fix: pass a pino-backed `RunLogger` and `logError` (ids, codes and names only, which `describeError` already guarantees).
- L4 (`chat.ts:581-633`): shutdown race. `closing` is checked before the awaits (`loadConversation`, `appendMessage`). A send that passed the check before `close()` ran, and registers in `starting` after `close()` took its snapshot (`:697`), is neither aborted nor awaited. The run then goes on while `pool.end()` runs. The window is a few milliseconds. Fix: re-check `closing` right before `starting.add(entry)` and return `invalid_state`.
- L5 (`api/anson-chat.ts:144-165`): the `out.write` result is ignored (no back-pressure), so a stalled but connected client lets the PassThrough buffer grow to the length of the answer, which is bounded by the 10-minute limit. If the client already left during `await chat.sendMessage`, the `close` listener is never attached to a closed socket, and the ping timer and the stream live until the run ends. Fix: check `reply.raw.destroyed` before sending, and stop writing when `out.writableNeedDrain`.
- L6 (`run.ts:427-436`, `:448-451`): `partial` is reset only when a reply arrives. After a transient failure that streamed text and was then retried (`transientRetried`), a second failure stores the text of both attempts joined together as the partial answer. Fix: reset `this.partial` when a model call starts, or on the failed attempt.
- L7 (`chat.ts:666-674` vs `.agents/notes/P3-27-decisions.md`): the notes and the design text say the orphan is closed "with no error code", but the code writes `errorCode: 'shutdown'`. Either is fine, but make them agree. Also nothing sweeps `running` rows at boot, so such rows stay `running` until someone cancels them (documented, harmless).
- L8 (`run.ts` `onCallError`): the `debug` log carries `message` and `bodyPrefix` (host and port). Debug is off by default and AGENTS.md allows it, but the carry-over says "never log bodyPrefix to non-Admins". Consider logging the code only there, or documenting the exception.
- L9 (timing assumptions in `chat.int.test.ts`, no reproduction): (a) "keeps the text streamed before the limit" (`:736`) needs the first delta within `messageTimeoutMs: 900` of the send. That covers board load, run insert, context build and the HTTP connect, so on a slow runner `streamed` can be empty and the `['user','assistant','notice']` assertion fails. (b) The "done at once" test (`:553`) asserts under 2,000 ms with a 2,500 ms drain, a margin of only 500 ms. (c) The cancel test sleeps a fixed 300 ms. Fix: for (a) use 3 to 5 s with a slower chunk delay, or wait for the first `delta` before arming the limit. For (b) assert that `done` arrived before the fake server's connection closed, or use a drain of 8 s with a limit of 5 s.
- L10 (`api/registry.ts`): the new `anson-log` kind is an escape hatch with no audit of its own. Nothing checks that the chat POST routes leave the board data tables (items, events and so on) unchanged. Fix: in `api-commands.int.test.ts`, check the board digest around a no-write chat (paused or no-model reply).

# Round 2 (delta check of the L1–L10 fixes)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 3 LOW (new, minor).

## Evidence
- `timeout 900 npx jest test/integration/chat.int.test.ts test/integration/agent-loop.int.test.ts` ran twice: 127/127 passed each time.
- `npm run check:test-leftovers` reports `.anson-dev/pg-test-12080` and a postgres process. They belong to a jest run started at 12:52:15, which is the orchestrator's `verify` and began after my runs had finished. They are not mine. Re-run the check once `verify` ends.
- Nothing edited outside the review files.

## Each fix
- **L1 (real).** The new "cancel scope and orphaned runs" tests cover a run of another board through this board's URL (404, row stays `running`) and the orphan row (the non-owner gets 404, the owner gets `cancelled` with `shutdown`). They kill the two mutants that survived in round 1.
- **L2 (real).** `sendMessage` loads the conversation and checks ownership first, and the board channel returns 403. Then the busy check (keyed `boardId:conversationId`) and `busy.add` follow with no await in between, so two concurrent sends cannot both pass. The cancel test asserts a 404 for owner, viewer and admin while the thread is busy.
- **L3 (real).** In `main.ts`, `logs.app = app.log` is set synchronously after `buildApp` and before `listen`. No request, and so no chat call, can run earlier, and the `?.` makes it safe anyway. The logger and `logError` carry run.ts fields (ids, codes, status, attempts) and `describeError` output only.
- **L4 (real).** `if (closing)` is followed by `setTimeout` and `starting.add(entry)` with no await between them, so `close()` either sees the entry or the send is refused. `busy` is released by the `finally`. See N1: the test does not distinguish the fix.
- **L5 (real).**
  - `reply.raw.destroyed` is checked after `sendMessage`. I confirmed on Node 22.16 that it is true once the client has left.
  - The message is already stored, and the run continues and stores its answer. The client is gone, so the 204 has no reader, and the channel buffer is bounded at 10k events.
  - Pings are skipped while `writableNeedDrain` is set, and events are always written.
  - No test covers the 204 path (N2).
- **L6 (real).** `this.partial = ''` runs before every `callModel`, and again on a reply. The new test uses two failing streams and asserts that the stored partial is one attempt's prefix and that the live deltas are twice its length. Without the reset the stored text would be two attempts joined, so the test discriminates.
- **L7 (real).** The code, the notes and the design text agree on `shutdown`. The boot sweep is deferred to P4-12.
- **L8 (real).** `bodyPrefix` appears only in `chat.ts` `adminDetail`, which is the live Admin notice. The loop's debug log has `message` only, and the agent-loop test now asserts that the canary body is not logged even at debug.
- **L9 (real).**
  - The cancel test waits for the first `delta` on a real socket.
  - The wall-clock partial test uses 3 s.
  - The done-at-once test uses an 8 s drain with a 6 s bound.
- **L10 (real).** The board-digest test around a normal answer and a paused reply leaves every non-`anson_*` board data table unchanged.

## New LOW notes
- **N1.** `describe('shutdown racing a send')` does not discriminate the L4 fix. `sendMessage` yields at its first await, `close()` sets `closing` synchronously, and the re-check then always takes the refuse branch. If the re-check is removed, the run starts, finishes quickly and is awaited by the test, so it still passes. To make it bite, use a slow reply and a `sendMessage` that is past the append when `close()` runs, then assert the run ends `cancelled` or the send is refused.
- **N2.** Missing test for the 204-when-client-gone path (destroy the socket right after the request is sent, then assert the run still ends `succeeded` and stores its answer). Also, when the shutdown re-check refuses after the message was stored, the user message is left without an answer. That is acceptable on shutdown.
- **N3.** Stale comments: `run.ts:718` ("the body prefix ... stays at debug") and the `RunLogger` doc in `run-types.ts:81-82` still say `bodyPrefix` is logged at debug. Update them to say it is never logged.
