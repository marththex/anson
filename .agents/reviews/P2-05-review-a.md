# P2-05 review A (command pipeline)

Verdict: 0 high, 1 medium, 6 low. Not approved until M1 is fixed (documentation only).

Verification run (all foreground, nothing left running):
- `npx jest test/integration/pipeline src/server/commands`: 5 suites, 77 tests pass.
- `npm run lint`, `npm run typecheck`: clean.
- Integration project (`--selectProjects integration`): 17 suites, 562 tests pass. Unit project: 39 suites, 653 pass, 2 skipped.
- `npm run check:test-leftovers`: clean.
- Throwaway probe (deleted): with the board row held `FOR NO KEY UPDATE` by another connection, an insert into `board_members` for that board was NOT blocked (FK takes KEY SHARE, which is compatible). A non-member `executeCommand` on that board stayed pending until the lock was released, then returned `not_found`. A missing board key returned `not_found` in 27 ms with no wait.

Acceptance criteria: all six are met by code and tests (five steps, golden allow-list matches design 4.3 incl. `item.archive/unarchive/link/unlink`, fault injection and rollback, notify-on-commit via a gated COMMIT, `AUTONOMY_MODES` moved, actor rules in `eventActorFields`). `ANSON_USER_ID` (`src/shared/anson.ts`) equals the id seeded in `migrations/0001_init.sql:72`.

## MEDIUM

### M1. Lock order is documented two ways (AGENTS.md vs the pipeline)
- Pipeline: board row lock, then `lockUsers` (share), then dependent rows (`src/server/commands/pipeline.ts:126-132`, decisions entry "P2-05 lock").
- AGENTS.md:80 ("Lock `users` rows first ... then dependent rows"), design.md section 3.1 line 218 ("a transaction that touches a user's rows locks the affected `users` rows first"), `lockUsers` JSDoc (`src/server/auth/users.ts:73`, "calls this first") and the `withTx` comment (`src/server/db/tx.ts:70`) all say users first. AGENTS.md:78 says the command layer "takes the per-board lock first". Read literally, the two AGENTS.md bullets contradict each other, and the decisions entry says "AGENTS.md lock order" without changing it.

Deadlock analysis (no real deadlock exists today or in the planned P2-07):
- Existing paths that lock users (`api/auth.ts:187`, `auth/invites.ts:41,124,199`, `auth/resets.ts:38,112`, `auth/users.ts:425` and `updateUser` deactivate) touch no `boards` or `board_members` rows. `auth/sessions.ts:131` is a single autocommit `UPDATE users`, which only waits behind a running command's share lock. No cycle.
- Pipeline transactions: one board lock per transaction, users sorted ascending in one statement, so two pipeline transactions cannot cycle. `board.create` locks users, then inserts and locks a board nobody else can see.
- P2-07 invite accept inserts `board_members` in the user-creation transaction. Its FK checks take KEY SHARE on `boards` and `users`, which do not conflict with `FOR NO KEY UPDATE` (probe confirmed). So user-first then insert board_members cannot wait on the board lock.
- A cycle needs one transaction to hold a users lock (FOR UPDATE or SHARE) and then request a board lock that conflicts with `FOR NO KEY UPDATE` (FOR SHARE, NO KEY UPDATE, UPDATE), while a pipeline transaction holds that board lock and waits for the same user. Candidate future paths: admin deactivation that checks or removes board ownership, invite accept that reads `boards FOR UPDATE`, P2-07 `member.*` commands. The first two would be violations; member commands are fine because they run inside the pipeline, board first, and should call `lockUsers` for the target user after the board lock.
- Board-first is the right order: member commands must lock target users after the board lock, and the board lock must come before any read of owners.

Fix: one rule, written identically in AGENTS.md (Database rules, replacing line 80 and tied to line 78), design.md section 3.1 line 218 and 4.2, the `lockUsers` JSDoc and the `withTx` comment, plus a decisions line:
> Lock order, outermost first: (1) the per-board lock (`boards` row `FOR NO KEY UPDATE`), taken only by a transaction that writes board data (every command through `executeCommand`); (2) `users` rows via `lockUsers`, ascending id, one statement, before any dependent row (sessions, invites, reset links, board_members, audit); (3) other rows in the fixed order of design 4.2 (sprint, then item ids sorted). A transaction that touches no board data starts at step 2. No code may take a board row lock that conflicts with `FOR NO KEY UPDATE` (SHARE, NO KEY UPDATE, UPDATE) after `lockUsers`; plain inserts that only reference a board by foreign key are fine. `board.create` locks users, then the new board.

## LOW

### L1. A non-member waits for and takes the exclusive board lock before `not_found`
`pipeline.ts:126` (lock), `:132` (users), then `context.ts` membership read. Severity: low. REQ-BRD-03 asks the two cases to look the same; the body does, but:
- A stranger's request holds a pool connection and queues behind a busy board's lock, and while it runs it holds the lock itself, briefly serialising real writers (every rejected request does, including viewers). Rate limits (300 per minute per IP) bound it.
- Timing: a missing key answers at once (27 ms in the probe, one query); an existing key is slower when contended and does three queries, so board-key existence leaks weakly through timing. Board keys are 2 to 6 uppercase characters, so they can be enumerated, but the signal needs a contended board and the data is only existence.
Decisions already accepts this. Cheap mitigation if wanted: before `BEGIN` work, run `loadBoardContext` on the pool (no lock) and return `not_found` for non-members, then re-check under the lock (a removal commits only under the board lock, so the re-check is authoritative). This also makes the missing-board and stranger paths do the same work.

### L2. Inactive or unknown actor gets `unauthenticated` only for boards that exist
`pipeline.ts:84-91`, called after the key lookup at `:126`. A deactivated user's request to an existing board returns `unauthenticated` while a missing board returns `not_found`. Session lookup already rejects inactive users before this point, so this is only reachable through a race; suggest running `principalFor` before the board lookup result is used, or mapping both to `unauthenticated` consistently. Low.

### L3. `versionOf` is optional, so a forgotten check silently skips conflict detection
`types.ts:173`, `define.ts:31`. A board command whose input has `expectedVersion` but no `versionOf` writes without a conflict check. Fix: add a registry-level test (or a `defineCommand` option `noVersionCheck: true` required when `versionOf` is absent) and, in P2-06, assert every definition whose input shape has `expectedVersion` also has `versionOf`. The pipeline also does not check that the version bumped by exactly 1; the test commands prove it for their own SQL only. Consider asserting `entityVersion` on events equals `expected + 1` in a shared test helper for P2-06 to P2-13.

### L4. `ctx.logError` that throws escapes `executeCommand`
`pipeline.ts:247`. If the caller's logger throws, `executeCommand` rejects instead of returning `internal`. Wrap it: `try { ctx.logError?.(e); } catch { /* ignore */ }`.

### L5. `onBehalfOf` with a user actor fails late as `internal`
`events.ts` `eventActorFields` throws "onBehalfOf is for Anson and system actors" only at event-insert time, after `run`. It rolls back correctly, but it is a caller bug reported as `internal`, and the approver checks run first. Reject it in `validate` or at the top of `transaction` (`forbidden` or `validation_failed`) and add a test. Also no test covers a system actor with `onBehalfOf` through the approval path.

### L6. Retry safety is argued, not tested
`withTx` re-runs the callback on 40P01/40001. Reading shows the callback is safe: `commandId` is created before `withTx` and reused (events from a rolled-back attempt are gone), `clock.now()` is re-read per attempt (harmless), `logError` is called once after the last attempt, `pg_notify` only fires on commit. No test injects a 40001 from `run` to show the command ends once, with one event set and one notification. Add one (a command that throws `{code:'40001'}` on its first call).

## Checks that came out clean
- Non-member, removed member and non-member on every command: `not_found` (test at `pipeline.int.test.ts:264`, loops all commands). Viewer: `forbidden`. Admin acts as Owner (role from the locked users row, not the claim). Archived board: `invalid_state`, `restore`-style only for an Admin. Deactivated user, unknown user and a `user` actor using Anson's id: `unauthenticated`. Anson not on the board: `not_found`; paused: `paused`, skipped on the approved path.
- `internal` returns "Internal error. Request id: ..." only; the thrown secret test proves the message does not leak. Nothing in the pipeline logs; the caller's `logError` receives the raw error (documented: the caller redacts). Audit goes through `writeAudit` (strict Zod, ids and counts); events carry the command's own payload (before/after for undo, by design 4.4).
- Atomicity: state, events, `items.last_anson_event_id`, audit and `pg_notify` run in one `withTx`; each fault mode is checked for rollback (version, name, events, audit) and no notification; `pg_notify` timing is proved by a gated COMMIT. `version_conflict` returns `current` and writes nothing; two concurrent edits from one version give one success and one conflict; counters do not bump `boards.version`.
- API fitness for P2-06 to P2-13: `defineCommand`, `load` (Result, locked rows), `versionOf`, `run`, `NewEvent` (item and sprint ids for composite FKs, `undoOf`), notifications without events, `defineNewBoardCommand` with `lockBoard`, `requiresAdmin`, `allowsArchivedBoard`, `systemMode` cover the 4.3 table, including "M (author)" and "O or system" cases (author checks use `ctx.actorUserId`/`ctx.board.role`; `styleGuide.propose` is `minRole: 'owner'`, `systemMode: 'allowed'`). Nothing found that forces a rewrite. Phase 3 hooks (`actionTypes`, proposals, budgets, `preview`, `confirmsUserRequest`) are explicitly deferred in decisions.
- Style: named exports, `Result` for expected failures, no `any`, `.js` specifiers, no `import.meta`. The two casts (`details as never` in `writeAuditRow`, `(e as {code?})`) are commented or local and lint passes.

# Re-review (after the coder's fixes)

Verdict: 0 high, 0 medium, 2 low. Approved.

Verification (foreground): `npx jest test/integration/pipeline src/server/commands src/server/auth src/server/db` 11 suites, 117 tests pass; `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` clean.

## Previous findings
- **M1 fixed.** AGENTS.md (Database rules), design.md 3.1, the `lockUsers` JSDoc, the `withTx` comment and the pipeline comment now state the same rule (board lock, then `lockUsers`, then dependent rows; no conflicting board lock after `lockUsers`; `board.create` locks users then the new board). The decisions entry matches. The rule is the one I recommended.
- **L1 fixed.** `precheckMembership` (`pipeline.ts`, called from `executeCommand` before `withTx`) runs on the pool without a lock and only ever returns the `loadBoardContext` `not_found`; the transaction re-checks under the lock. Test "answers a non-member at once while another transaction holds the board lock" covers a stranger, a removed member and a missing key; "still checks membership under the lock" covers a member removed while waiting.
- **L2 accepted** as a decision (inactive or unknown actor reaches the transaction and gets `unauthenticated`; sessions already reject inactive users). Remaining low, see below.
- **L3 fixed.** `versionOf` is `fn | null` and required in `BoardCommandDef`; `AnyCommandDef.versioned` records the opt-out. Compile-time guard. The pipeline still cannot check the "+1" bump; the decisions line makes every P2-06+ command test responsible for it. Fine.
- **L4 fixed** (try/catch around `logError`, with a test). **L5 fixed** (`forbidden` for `onBehalfOf` on a user actor, before the precheck and the transaction, with a test; system actor plus approver paths are now tested). **L6 fixed** (`test.flaky`: one 40001, two attempts with the same `commandId`, one event set).

## Pre-check regression checks (all clean)
- Non-member Admin: the pre-check reads the role from `users`, builds `isAdmin: true`, and `loadBoardContext` returns role owner, so the Admin passes (existing Admin test still passes).
- Archived board: the pre-check does not look at `archived`; only `not_found` ever short-circuits, so `invalid_state` and the Admin-only restore path are decided in the transaction as before.
- `board.create` (`scope !== 'board'`) and the system actor skip the pre-check. Anson uses its fixed id as principal.
- Unknown, inactive or non-human users (including a `user` actor with Anson's id) fall through to the transaction, so `unauthenticated` is unchanged.
- Leaks: stranger, removed member and missing board now take the same two queries and return the same `not_found` with no lock wait. The pre-check can only reject, never admit, so a stale read cannot grant access; it can only wrongly reject a user added a moment earlier, which is harmless. Validation still runs before the pre-check, as before.
- Gated-pool test: `pool.connect` is wrapped only for the no-argument call that `withTx` makes; calls with a callback (from `pool.query`, used by the pre-check) pass through. COMMIT is still held, and the test still asserts no message before release and the exact message after. The proof is not weakened.

## Remaining LOW
- **L2 (accepted).** Inactive or unknown actor on an existing board waits for the board lock, then `unauthenticated`; on a missing board it gets `not_found`. Reachable only by racing a deactivation.
- **L7 (new). An uncleared 1.5 s timer makes jest warn.** Running `test/integration/pipeline` together with any other suite prints "A worker process has failed to exit gracefully". Cause: `const timeout = new Promise(... setTimeout(() => resolve('waited'), 1500))` in the "answers a non-member at once" test (`pipeline.int.test.ts` around line 949). I confirmed it on a throwaway copy: with `.unref()` on that timer the warning disappears. Fix: `.unref()` the timer, or `clearTimeout` it in `finally`. Not a verify failure.

# Re-review 2 (after reviewer B's changes)

Verdict: 0 high, 0 medium, 1 low. Approved.

Verification (foreground): `npx jest test/integration/pipeline src/server/commands src/server/auth src/server/db --detectOpenHandles` 13 suites, 139 tests pass, no open-handle report; the same set without the flag prints no "failed to exit" warning; `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` clean.

## Earlier findings
- L2 resolved: `principalFor` and `precheckMembership` give an unknown, inactive or wrong-kind actor `not_found` on every board path (`unauthenticated` stays only for `board.create`, which has no board to hide). A missing board, a stranger and a deactivated user now look the same.
- L7 resolved: the 1.5 s timer is cleared (`timerId`), and the combined run is silent.

## The delta
- **applyCommand / applyParsed (`apply.ts`)**: no permission bypass found. A child gets the full `checkPermission` (archived, systemMode, requiresAdmin, minRole, `ansonAllowed`, pause) for the same actor and the same locked board context, and on the approved path `checkApprover` against `ctx.approver`, then `load`, version check and `run`; a non-board command throws. The pipeline itself now goes through `applyParsed`, so there is one code path. A caller needs a `RunContext`, which only the pipeline builds, so it cannot be used outside a locked transaction. It takes no locks and opens no transaction, so it cannot invert the lock order. Tests: viewer/Anson refused for a child the parent allows, child version conflict returns current values, a failing third step rolls the whole parent back (error Result, throw, forbidden). Open items you already carry to P2-06/P2-12 (lock-set assertion, `mergeRuns`, cross-board 23503).
- **Approved system path requires `proposable`** (`permissions.ts:50-55`): system with `onBehalfOf` runs only proposable commands; without an approver it needs `systemMode`. Anson still needs `ansonAllowed`. Approver minRole and Admin are still checked. Tested ("only that").
- **`lockUserIds`**: the actor, approver and the command's ids go into the one ascending `lockUsers` call, after the board lock (`board.create`: users first, then its own `lockBoard`). Input is Zod-parsed (uuids) before it reaches the hook. The new tests run 30 transactions on two boards naming users in opposite order with a run counter proving no deadlock retry, and race `updateUser` against commands. Lock order is unchanged from the documented rule.
- **Constraints (`constraints.ts`)**: only a unique/FK/check error whose constraint name is in the command's map or `boards_key_unique` becomes a Result; messages are generic; `error.constraint` is no longer set (test asserts undefined); an unlisted constraint rethrows and ends `internal` with the request id only (test `unlisted_unique`). The pipeline no longer calls `mapPgError`.
- **Event changes**: `item_id`/`sprint_id` default from `entity_id` for item/sprint events (so `last_anson_event_id` is set, tested); retro payloads are checked for ids, codes (<= 32 chars) and numbers only. It is a documented backstop (a single lower-case word passes), applied to `entityType 'retro'` only, which matches the AGENTS.md wording. `versionOf` arrays: `'expected' in checks` distinguishes them correctly; the first stale check wins (unit-tested). The audit `as never` cast is gone and typecheck passes.
- **Tests**: behavioural, with real concurrency and rollback assertions. The notify-on-commit gate is unchanged. Remaining `sleep(100-150)` calls are negative assertions ("nothing arrived"), which is acceptable; waits use polling.

## LOW
- **L8. The constraint-name guarantee holds only for errors thrown, not for `tx.tryQuery`.** `Tx.tryQuery` (`db/tx.ts`, `mapPgError` in `db/sql.ts:68-82`) returns an error whose message is `That value is already in use (constraint_name)` and, for unique violations, a `constraint` field. A P2-06+ command that does `return await tx.tryQuery(...)` error-path straight back (the documented usage of `tryQuery`) hands that Result through `applyParsed` and the pipeline unchanged, so the name reaches the caller, contradicting the decisions line "no constraint names reach the client". No command uses it yet. Fix: in `executeCommand` (or `mapped`) pass every error Result through a scrub that drops `constraint` and replaces messages for `key_taken`, `invalid_parent`, `validation_failed` with the generic ones from `constraints.ts`; or tell command authors in `types.ts`/AGENTS.md to throw instead of using `tryQuery`, and add a test with a command that returns a `tryQuery` error. Also note `logError` still receives the raw pg error (with `detail` holding key values); the decisions entry already makes the caller responsible for redaction.
