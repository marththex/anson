# P2-07 review B (member commands, board invites, last-owner rule)

Verdict: approved = false (high 0, medium 1, low 3).

Verification run:
- `npx jest test/integration/members test/integration/invites --detectOpenHandles`: 2 runs, 88/88 passed both times (about 16 s each), no open handles.
- `npm run verify`: exit 0 (72 suites, 1685 passed, 2 skipped, coverage threshold met, server and web build ok).
- `npm run check:test-leftovers`: "No test leftovers."
- No source modified, no processes left running.

What I checked and found sound:
- add / setRole / remove, upsert re-add (runtime-role grants, `removed_at` cleared, first `created_at` kept), Anson refused first for every caller, same-role setRole is a no-op, removed or foreign-board targets are `not_found`.
- Last-owner rule: every `member.*` run reads all `board_members` rows under the per-board lock, so Owner, Admin acting as Owner and mixed demote/remove paths serialize. The invite paths cannot change owners. Concurrency tests use real barriers (`waitForLockWaiter` on `pg_locks`), not sleeps; the only sleep (150 ms) is a negative "still waiting" check and cannot fail spuriously.
- Lock order: board lock, then one ascending users share-lock, then dependent rows, for accept, join, create and revoke. Admin `revokeInvite` takes no board lock, so there is no cycle. The claim `UPDATE` runs after the locks (fresh snapshot), so a creator demotion, removal, deactivation or an archive cannot slip between the check and commit.
- Accept: user insert, claim, membership, event, audit and session all in one `withTx`; the session is created inside the transaction and only returned after COMMIT; password hash is made before; no side effects outside the transaction. A taken username or a live member rolls everything back.
- Phase 1 accept behaviour preserved; preview response only gained `board`.
- Routes: session and CSRF required, non-member 404, member/viewer 403, archived 409, bad body or `expiresInDays` outside 1..30 is 422, token only in the 201 body, the `/join` token route is in the 410 and redaction list.
- Events and audit hold ids and enums only; removed people stay named (`entity_id`, `board.memberRemoved` before role).

## Findings

### MEDIUM

**M1. `member.remove` (and user deactivation) never send `pg_notify('anson_control', {userId, boardId})`, and no later task owns it.**
`src/server/commands/members.ts:193-232` (`memberRemove.run`). Design 4.5 (docs/design.md line 512) says: "`member.remove` and user deactivation also send `pg_notify('anson_control', {userId, boardId})`, which closes that user's streams at once; the timer is a backstop." `grep anson_control` finds nothing in `src`, `docs/plan.json` (P2-13's acceptance does not mention it) or `docs/decisions.md`. The `anson_board` notify with `board.memberRemoved` and `entityId = userId` is emitted by the pipeline, so P2-13 could close streams from that, but the design's control channel is the specified mechanism and a removed member's open stream stays up (and keeps receiving id-only frames for the board) until the 60 s re-validation.
Fix: in `memberRemove.run`, after the UPDATE, `await tx.query('SELECT pg_notify($1, $2)', ['anson_control', JSON.stringify({userId: input.userId, boardId: ctx.board.id})])` (inside the transaction, so it fires on commit only), and add a test that LISTENs on `anson_control` and sees one message on commit and none on `last_owner` or rollback. Or, if the orchestrator decides P2-13 handles it from the `anson_board` event, record that in docs/decisions.md and amend design 4.5 and P2-13 so it is not lost. Deactivation (P1-21) needs the same notify; assign it to P2-13 explicitly.

### LOW

**L1. Join on a dead instance invite answers 409, not 410.**
`src/server/auth/invites.ts:367-369`. The `boardId === null` check runs before the claim, so a used, expired or revoked instance invite via `/api/invites/:token/join` returns 409 `invalid_state` ("This invite creates a new account.") while the other token routes return the one 410 for every dead state (P1-20 rule "no body tells the cases apart"). Needs a session and the 43-char token, so impact is small. Fix: for a null `boardId`, check openness first (reuse the `findOpenInvite` predicate or `claimInvite` inside a savepoint-free read) and return `gone` when it is not open; add a test.

**L2. A creator who is re-promoted, re-added or reactivated revives their old board links.**
`src/server/auth/invites.ts:80-87` (`BOARD_INVITE_USABLE`) judges the creator's rights at use time and nothing sets `revoked_at`. After demote then re-promote (or remove then re-add as Owner, or deactivate then reactivate) every unexpired, unused link works again. The decision entry covers archive/restore only. It is bounded by the 30-day expiry and arguably fine, but "no invite outlives its creator's rights" is not literally true. Fix (optional): state it in docs/decisions.md, or revoke the creator's open board invites in `member.setRole`/`member.remove` when the creator loses Owner.

**L3. No test that the hand-written invite-join path notifies.**
`src/server/auth/invites.ts` `joinBoard` calls `insertEvents` and `notifyBoard` itself (it bypasses the pipeline), but `test/integration/members.int.test.ts` never LISTENs to `anson_board`, so a regression there (no notify, or a notify on rollback) would pass. Fix: add one test that LISTENs on the board channel and checks one `board.memberAdded` message after a committed accept/join, and none after a rolled-back accept (taken username).

### Notes (no action needed)
- A deactivated Owner still counts as an Owner (documented in decisions.md). A board can end up with only a deactivated Owner, but an Admin always acts as Owner, so it cannot be orphaned.
- Owners may demote or remove themselves when another live Owner exists; this is safe under the lock and tested.

## Re-review

Verdict: approved = true (high 0, medium 0, low 0).

Runs: `npx jest test/integration/members test/integration/invites test/integration/users --detectOpenHandles` twice, 137/137 passed both times, no open handles. `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers` are clean.

- **M1 (fixed).** `ControlNotification` and `CommandRun.control` (`types.ts`), `notifyControl` and `CONTROL_CHANNEL` (`events.ts`), called by the pipeline after `notifyBoard` inside the same transaction callback. `pg_notify` inside a transaction is queued to commit, so it is dropped on rollback and on a `withTx` retry (the whole callback re-runs, queueing once per attempt, delivered once on the successful commit). `member.remove` returns `control: [{userId, boardId}]` only from its ok path (`members.ts:227`), so refusals (last owner, Anson, not a member, forbidden) send nothing. Payloads are uuids only. `updateUser` (`auth/users.ts`) sends `{userId}` only when `activeChanged && !isActive`; the `last_admin` refusal returns earlier, and a repeat deactivation of an inactive user or a reactivation does not enter that branch. Tests cover: one message on commit, none for add/setRole, none on refusal, none on a forced rollback (an event type over 64 characters), and the deactivation cases (rename, role change, last-admin refusal, already inactive, reactivation).
- **L1 (fixed).** `joinBoardWithInvite` now checks the instance invite's open state first and answers 410 when it is dead; only a live one gets 409. Test added for used, expired and revoked.
- **L2 (accepted).** Behaviour kept and recorded in docs/decisions.md (line 251) with reasons; a test covers the demotion and re-promotion case.
- **L3 (fixed).** LISTEN tests for accept and join: one `board.memberAdded` message on commit, none when a trigger-forced audit failure rolls back after the event and notify were queued (the trigger is dropped in `finally`).
- **LISTEN helper (`test/support/listen.ts`).** Each use is wrapped in `try/finally` with `stop()` (removes the handler, UNLISTEN, releases the connection). "Nothing sent" checks use a round trip plus 100 ms pause, which can only miss a message (false pass), not fail spuriously; positive checks poll with a 3 s timeout. No flakiness seen over two runs and no leftovers.

No regressions found.
