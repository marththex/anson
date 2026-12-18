# P1-21 review B (second pass, after the follow-up fixes)

Verdict: approved (0 high, 0 medium, 2 low). My earlier L2 (link counts in the audit rows) and the `passwordChange` line in design 5.3 are now fixed. My earlier L3 (matching the constraint name in message text) is also fixed.

## Verification run (all foreground)
- `eslint src/server src/shared test`: clean.
- `prettier --check src/server src/shared test AGENTS.md docs/decisions.md docs/design.md`: clean.
- `tsc -p tsconfig.server.json --noEmit` and `tsc -p tsconfig.test.json --noEmit`: clean.
- `jest --selectProjects unit integration`: 44 suites, 815 passed, 2 skipped.
- `users` and `db-tx` integration suites re-run 3 times in a row: 58 passed each time (the deadlock and parallel tests are not flaky).
- `npm run check:test-leftovers`: "No test leftovers."
- No postgres process was left running. The node processes I did not start were not touched.

## What I checked

### Transactions and lock order
- `lockUsers` takes one `SELECT ... WHERE id = ANY($1) ORDER BY id FOR SHARE|UPDATE`, so rows lock in ascending id.
- Every caller takes the user lock before dependent rows: `updateUser`, `createInvite`, `createReset`, `revokeInvite`, `acceptInvite`, `useReset`, login, and `revokeOwnSession`.
- `changeOwnPassword` and `updateOwnProfile` start with an `UPDATE` or `FOR UPDATE` on their own user row, so they satisfy the rule without calling `lockUsers`.
- I walked the cross-transaction cases and found no cycle:
  - `consumeLinks` against `useReset`: `useReset` locks the owner first and then the link row, and `updateUser` never wants the owner row after the link row.
  - Invite accept against deactivation.
  - A share lock followed by an upgrade: `useReset` and login use `'update'` where they write the user, and `createInvite` and `createReset` never upgrade.
- The session hook's writes (`findSession`) are standalone autocommit statements, so they cannot hold a session row while waiting for a user row.
- `createInvite` and `createReset` now refuse with 403 when the creator is no longer an active admin. Both are tested with a parallel deactivation or demotion, and there is a test for the lock order.
- `consumeLinks` counts and the audit row: `invitesRevoked` and `resetLinksConsumed` are optional counts on `user.role_changed` and `user.active_changed`. Details stay ids and counts only. They are put on the deactivation row when both change.

### withTx retry
- It re-runs the callback up to 3 times on 40P01 or 40001, with jitter, and rethrows after that.
- `tryQuery` rethrows retryable errors instead of mapping them to a Result, so a deadlock inside `tryQuery` also reaches the retry loop.
- The rollback is run before each retry, and a broken connection is discarded.
- Test: a real two-transaction deadlock where exactly one side runs twice, plus tests for giving up, retrying 40001 and not retrying other errors.
- Callbacks must have no side effects outside the transaction. The AGENTS.md line says so. I checked `createInvite` (the token is regenerated on each attempt), login, `useReset` and `acceptInvite`; none has outside effects inside its callback.
- Consistent with AGENTS.md: the lock rule sits under the Database rules, and `pg_notify` still fires only on commit.

### API shapes for the settings UI
I read `src/web/features/settings/*.tsx` against the server.
- `GET /api/admin/users` gives `id, username, email, displayName, role, isActive, createdAt, lastSeenAt`. `UsersTab` takes the current row from `auth.user.id`.
- PATCH `{role?, isActive?, displayName?}` with `last_admin` (409), `forbidden`, `not_found` and `invalid_state` is handled in `problemFor`.
- `POST /api/admin/invites` `{role, expiresInDays}` returns `{invite:{id, expiresAt}, link}`. The reset link returns `{link, expiresAt}`. Invite revoke is `POST /api/admin/invites/:id/revoke`.
- `AccountTab` uses `PATCH /api/auth/account` (only the changed fields; `''` becomes `null` for the email), `POST /api/auth/password` (422 with `fields[].path`, 409 `invalid_state`, 429) and the sessions list and revoke.
- Behavior change: login of a user deactivated meanwhile returns 401 with the same body as a wrong password. That is right for design 5.3 and tested in `auth.int.test.ts` (the existing "refuse a deactivated user" test passes).
- `CommandError.constraint` is not serialized by `errorBody` (it copies only code, message, fields, current and retryAfterMs).

## Findings

### LOW-1: `PATCH /api/auth/account` is still missing from design 5.2 and REQ-ACC-10 (unchanged from my first pass)
`src/server/api/account.ts:37-45`. The route, the username and email self-change and the audit action `user.login_changed` are now used by the shipped `AccountTab`. The design 5.2 endpoint table and REQ-ACC-10 still say only "display name and password". Fix: add one row to design 5.2 (`PATCH /api/auth/account`, session, own display name, username, email) and one sentence to REQ-ACC-10.

### LOW-2: The lock rule and the retry safety net are written only in AGENTS.md
`AGENTS.md:76`, `src/server/db/tx.ts`. Design 4.2 and design 6 do not mention `lockUsers` or the retry. It is a code-level rule, so AGENTS.md is enough for coders. Optionally add one sentence to design 3.5 or 6 so the design matches the code.
