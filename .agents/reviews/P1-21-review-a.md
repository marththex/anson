# P1-21 review A (round 4: lock-order fix and `withTx` retry)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 2.

## Commands run
- `npx eslint src/server src/shared test`: clean. Prettier is clean on the same paths.
- `npx tsc -p tsconfig.server.json --noEmit` and `npx tsc -p tsconfig.test.json --noEmit` (ignoring `src/web` and `test/support/web*`): clean.
- `npx jest src/server src/shared test/integration`: 35 suites passed, 747 tests passed, 2 skipped.
- `npm run check:test-leftovers`: "No test leftovers."
- The probe file is deleted. No node or postgres process of mine is left.

## Earlier MEDIUM (deadlock on reset use and own-session revoke vs deactivation): fixed
I re-ran both pairs through the real endpoints (`POST /api/auth/reset/:token` and `POST /api/auth/sessions/:id/revoke`, each against `PATCH` deactivation), 30 rounds each: 0 deadlocks reported by Postgres (`pg_stat_database.deadlocks`) and no 500. `useReset` now reads the link's owner, locks that user (and the replaced session's owner) `FOR UPDATE`, and only then claims the link row. `revokeOwnSession` locks the user `FOR SHARE` before the session row. The earlier reset-create and invite probes still pass.

A 9-operation mix (30 rounds: deactivate, demote, reset use, session revoke, login, invite accept, two invite and reset creates, password change, all aimed at the same user): 0 responses of 500. Postgres did detect 10 to 20 deadlocks in that mix, and the `withTx` retry absorbed all of them. Removing `accept` or `patchDemoteA1` from the mix brought it to 0, and the smallest set that still deadlocked was accept + demote + deactivate (about 1 in 60 rounds). See LOW 1.

## `withTx` retry safety: fine
- Loop: `BEGIN`, callback, `COMMIT` or `ROLLBACK` inside one try. On a 40P01 or 40001 error it rolls back, backs off (jittered, 15 ms times the attempt), and re-runs, at most 3 attempts. After the last attempt the error is rethrown (a 500). A broken client connection is never retried. `tryQuery` rethrows only those two codes. Nested use still throws before a second connection is taken. There is no `SAVEPOINT` anywhere in `src`.
- Every `withTx` caller was read:
  - Login: failure `reserve()` and `clear()` and the Argon2 work are all outside the callback. The callback holds only queries, so a retry cannot double-count failures. The cookie is set after the commit.
  - `login_locked` audit write, setup (advisory lock, `setupCode.clear()` after commit), wizard write, invite create, invite accept, revoke, reset create and use, password change, profile update and session revoke: all callbacks hold only queries and values computed before the transaction. Cookie and reply mutations, rate-limit counters and the `failures` counters stay outside every callback.
  - A retried `createSession` or `createInvite` generates a fresh token, and only the committed attempt's value is returned.
  - The audit throw (`AuditError`) is not a retryable code, so it rolls back and propagates once, as before.
- The only callbacks that read the clock do so through the injected `clock`, so a retry is harmless.

## Behavior change: login of a user deactivated meanwhile
Probe: `POST /api/auth/login` waited on a user row locked `FOR UPDATE`, the user was deactivated and committed, and the login answered 401 with no cookie and 0 sessions created. This is the same answer as a wrong password.

## Findings

### LOW 1 - residual deadlocks remain in rare multi-way interleavings (absorbed by the retry)
The lock rule is not fully airtight: the mix above still produced Postgres deadlocks (accept of an invite while the replaced session's owner is deactivated and the invite's creator is demoted). I could not pin the exact cycle. The retry handles them with no visible error (0 responses of 500), which is what the AGENTS.md line promises ("safety net"). Only `FOR UPDATE` and `FOR SHARE` on users are ordered, and other row locks (`invites`, `password_resets`, `sessions`) are taken in statement order. Optional: log a debug-level line when a retry happens, so a production deadlock rate is visible.

### LOW 2 - failure counter is cleared before the login transaction can still refuse
`src/server/api/auth.ts` calls `failures.clear(kind, key)` before the transaction, so a login that then answers 401 because the user was deactivated meanwhile has cleared that user's counter. Harmless (the password was correct and the account is dead), and not worth a change.
