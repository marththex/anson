# P2-07 review A (member commands, board invites, last-owner rule)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 6.

## Verification run
- `npx jest test/integration/members test/integration/invites test/integration/security test/integration/auth src/server --detectOpenHandles`: 28 suites, 694 passed, 2 skipped, no open-handle warnings. The default-deny route-table test in `auth.int.test.ts` passes with the three new routes.
- `npx jest src/web/pages/InviteAccept src/web/features/settings`: 40 passed (the extra `invite.board` field does not break the web consumer).
- `npm run lint`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- No probes needed; no processes left behind; no source files modified.

## Checked and sound
- **Routes.** `POST /api/boards/:key/invites`, `.../:id/revoke` and `POST /api/invites/:token/join` carry no `PUBLIC_ROUTE_CONFIG` or `PRE_SESSION_CONFIG`, so they need a session and the CSRF token (tests: 401 without session, 403 without CSRF). The pre-session list stays at four endpoints (design 5.3). `/join` uses the `tokenUse` limit, and the `frameworkErrors` 410 handling covers it. Non-members get 404 (via `loadBoardContext`), members below Owner 403, other-board invite ids and malformed ids 404.
- **Task scope.** The invite create and revoke routes are required by the P2-07 acceptance text (the Admin revoke route is admin-only, so an Owner needs its own). `/join` is not in design 5.2, but it is stricter than `/accept` (session and CSRF) and is recorded in decisions.md. It does not pre-empt P2-14 (no command endpoint, no board reads).
- **Token handling.** The raw token appears only in the 201 create response. Only the SHA-256 is stored and looked up. The request log line carries the route pattern, not the URL. Audit rows hold ids and enums (`invite.created` has boardId and boardRole; `invite.revoked` has an optional boardId; `member.*` hold board id, user id, roles). The event payload `extra` holds booleans only.
- **Lock order.** `lockInviteScope` takes the board lock, then one ascending `lockUsers(share)` of the session user and the creator, then the claim `UPDATE`. Create and revoke take the board lock, then the actor, then the invite row. Member commands take the board lock (pipeline), then the target `users` row, then `board_members` rows. The tests prove it with a held board lock and `FOR UPDATE NOWAIT` probes. The plain read of `board_id` and `created_by` before the lock is safe because both columns are immutable and the claim re-checks everything under the locks, including `BOARD_INVITE_USABLE`.
- **Races.** Accept and join are serialized against `member.setRole` and `member.remove` of the creator, `board.archive`, and creator deactivation or demotion. Each takes the board lock or a conflicting `users` lock, and the claim runs after them. Parallel accepts of one token produce one user and one membership (the `used_at IS NULL` claim, tested). A taken username, an already-live member or any later error rolls the claim back.
- **Last owner.** The count is taken under the board lock after row-locking all `board_members` rows. Tests: two concurrent self-demotions, Admin demote, remove and mixed, three parallel removals, and removed owners not counted. Anson is refused first with `invalid_state` for every caller including Admin. The DB check is mapped too. The re-add upsert clears `removed_at` as `anson_app`.
- **Phase 1 instance invites** still work (invites.int tests updated for `board: null`). The preview shape change is additive.

## Findings

### LOW-1 `/join` on a dead instance invite answers 409, not 410
`src/server/auth/invites.ts` `joinBoardWithInvite`: the `scope.value.boardId === null` branch returns `invalid_state` before the claim. A used, revoked or expired instance token therefore gets 409 "creates a new account" instead of the one 410 answer of P1-20. The caller must already hold the token, so this is not an oracle. Fix: for `boardId === null`, check that the invite is open (or just return `gone` when it is not) before answering 409. A one-line test would pin it.

### LOW-2 Dead or used board tokens still take the board lock
`lockInviteScope` (`src/server/auth/invites.ts`) takes the board lock and a creator share lock before the claim decides the token is dead. A holder of a used or expired token can queue behind the board lock, limited to 10 per 15 minutes per IP. Fix (optional): in the pre-lock read, also select `used_at`, `revoked_at` and `expires_at`, and return `gone` without locking when it is already dead. The claim stays authoritative.

### LOW-3 The web invite page ignores `invite.board` and `/join`
`src/web/pages/InviteAccept.tsx` types the preview as `{role, expiresAt}` and says "invited as a user" for a board invite. A signed-in user who opens a board link and submits the form creates a second account and loses the session (the `/accept` behaviour is unchanged). The backend half of "a signed-in user opening an invite" is done through `/join`. Fix: record in the P2-24 or P2-25 hand-off that the page must show the board name and role, and call `/join` when a session exists.

### LOW-4 design.md not updated for the two new routes
`docs/design.md` 5.2 lists only `POST /api/boards/:key/invites`. The revoke route and `/api/invites/:token/join` exist only in decisions.md. P8-06's route-by-route authorization matrix and P2-14's registry will need them. Fix: add both rows to the 5.2 table (and mention `/join` is session and CSRF, not pre-session in 5.3).

### LOW-5 The invite accept paths write board data outside `executeCommand`
`acceptInvite` and `joinBoardWithInvite` add `board_members` through `joinBoard` (the same `upsertMember`, event and audit rows, with the board lock held). This is required by the task, documented, and the SQL sits in `src/server/commands/members.ts`, so the REQ-CMD-01#3 SQL scan stays satisfied. P2-14's "every `mutates:true` route spies on `executeCommand`" guard will, however, need an explicit allow-list entry for `/api/invites/:token/accept`, `/api/invites/:token/join`, `POST /api/boards/:key/invites` and its revoke route. Fix: note this in the P2-14 hand-off.

### LOW-6 Test gaps and a long comment
- No test races an accept against `board.archive`, `member.remove` of the creator, or a revoke (only the demotion race is run, 4 rounds). The sequential tests and the lock-order tests cover the mechanism.
- A deactivated Owner counts as an Owner (documented). Demoting or removing the last *active* Owner is allowed while a deactivated Owner remains. Recovery is through an Admin, who always exists (last_admin rule) and acts as Owner. It matches REQ-BRD-03#4, but P2-25's last-owner message may want to mention it.
- `src/server/auth/invites.ts` around line 36: the `createInvite` doc comment runs past 100 columns (prettier does not reflow comments). Re-wrap it.

## Re-review (after the fix round for reviewer B)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 0 new.

### Verification
- `npx jest test/integration/members test/integration/invites test/integration/users test/integration/pipeline --detectOpenHandles`: 4 suites, 212 tests passed, no open handles.
- `npm run lint`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- No source files modified; no processes left.

### Delta checked
- **Notify only on commit.** `notifyControl` (`src/server/commands/events.ts`) is `SELECT pg_notify(...)` on the command's own `tx`, so PostgreSQL delivers it at commit and drops it on rollback. The pipeline calls it after `notifyBoard` inside the same transaction function (`pipeline.ts:233`). `updateUser` calls it inside its `withTx` callback. The tests LISTEN on `anson_control` and cover one message on commit and none for a refused command or a rolled-back one (members.int tests ~1427-1500, users.int tests 466-500). A `withTx` deadlock or serialization retry rolls back the first attempt's notify, so the retried attempt sends exactly one.
- **Ids-only payloads.** `ControlNotification` is `{userId, boardId?}`, serialised with `JSON.stringify`. `member.remove` sends `{userId, boardId}`, and deactivation sends `{userId}`. No free text, no role, no names.
- **Other notifications unaffected.** `anson_board` is unchanged (still sent for `board.memberRemoved`, for the invite paths, and for the pipeline). `run.control ?? []` is a no-op for every other command, so the pipeline test suite passes unchanged. Control is sent only on the applied path, so a refused command (`last_owner`, not_found, version conflict) sends nothing, and a no-op `setRole` sends nothing.
- **Deactivation semantics and lock order in `users.ts`.** The diff adds one import and one `notifyControl` call, placed inside `if (deactivated)` before `revokeUserSessions`. It takes no lock, queries no table, and changes no audit row or return value. It fires only for an active-to-inactive change (not a rename, a role change, a reactivation, a refused `last_admin` or an already-inactive user). The users-first lock order is untouched. `auth/users.ts` now imports `commands/events.js`; the layering lint passes, and `auth/invites.ts` already does the same.
- **`/join` on a dead instance invite** now answers 410 (`invites.ts` ~369-381: an open-check query, `gone` when dead, 409 only for a live instance invite). This resolves my L1. The check runs after `lockInviteScope`, before any claim, so it consumes nothing.
- **Creator regaining rights.** Documented in decisions.md and tested for demotion. A board invite is judged by the creator's rights at use time. Re-promotion revives unexpired, unused links, and they last at most 30 days. Deactivation and Admin demotion still revoke permanently through `consumeLinks`. Acceptable.
- **Other fixes confirmed:** the doc comment in `auth/invites.ts` is wrapped (L6); `design.md` 5.2 now lists the revoke and `/join` routes (L4); the P2-14 and P2-25 carry-over criteria are in `plan.json` (L3, L5); `test/support/listen.ts` closes its listener (`UNLISTEN` plus `release`) and leaves no handles.

### Remaining notes (not blocking, unchanged)
- The late-bound consumer of `anson_control` does not exist yet (P2-13). The payload shapes are recorded in decisions.md for it.
- LOW-2 (dead tokens take the board lock) and the missing accept-vs-archive race test are unchanged and still LOW.
