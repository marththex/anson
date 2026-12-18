# P2-05 review B (command pipeline)

Verdict: not approved (0 high, 4 medium, 8 low). Every acceptance criterion is met for what P2-05 asked. The mediums are API gaps and one mislabeling bug that P2-06 to P2-13 will hit. Fixing them now is a small change to `types.ts`, `pipeline.ts` and `permissions.ts`, not a rewrite.

## Verification run

- `npx jest test/integration/pipeline src/server/commands`: 5 suites, 84 tests, all pass. Re-run with `--detectOpenHandles`: no open handles.
- `npm run verify` (exit 0): lint, typecheck, 68 suites (1441 passed, 2 skipped), 80% coverage gate, build.
- `npm run check:test-leftovers`: "No test leftovers."
- Throwaway probe test (deleted; `git status` shows no leftover). Results:
  - A system actor with `onBehalfOf` on a `proposable` command got `forbidden "The system cannot run this command."`.
  - Two active sprints gave `key_taken (sprints_one_active_idx)`.
  - A deactivated actor got `unauthenticated` on an existing board and `not_found` on a missing one.
  - An event with `entityType:'retro'` and free text in `payload.extra` was stored unchanged.

## Findings

### MEDIUM

**M1. The pipeline cannot lock the other users a command touches, so `member.*` has to break the lock order.**
- Where: `src/server/commands/pipeline.ts:161`, `src/server/commands/types.ts` (`BoardCommandDef`).
- The pipeline locks only `[actor, approver]` in one ascending `FOR SHARE` statement. These commands also reference other users:
  - `member.add`, `member.setRole`, `member.remove` (target user).
  - `item.assign` (assignee).
  - `sprint.setCapacity` (user).
  - `retro.setFacilitator` (user).
- They can only call `lockUsers` themselves inside `load` or `run`. That is a second statement, after the actor.
- If the target id sorts below the actor id, the order across the transaction is no longer ascending. Take board A where X (actor) sets Y's role. A concurrent `updateUser`, which takes `FOR UPDATE` on `{Y, X}` in id order with Y < X, locks Y first, then waits for X. Our transaction holds X and wants Y, which is a deadlock cycle.
- `withTx` retries a 40P01, so this is not data loss. It is still the exact pattern the rewritten AGENTS.md rule forbids ("`lockUsers` (ascending id)").
- The target's `is_active` and `kind` also have to be read under that lock. Today `member.setRole` has to do that itself.
- Fix: add an optional `lockUserIds?(input: I, ctx): string[]` to `BoardCommandDef` and `NewBoardCommandDef`. Feed its result into the same `lockUsers(tx, [actor, approver, ...extra], 'share')` call. This is possible because the input is already parsed before the transaction starts. Hand the resulting `Map<string, LockedUser>` to `load` through `RunContext.users`. Add one test: two boards, X and Y cross-setting roles, with a concurrent `updateUser`.

**M2. A command cannot run another registered command inside the current transaction.**
- Where: `src/server/commands/pipeline.ts:150-205`. `transaction` is private. `executeCommand` opens a new `withTx`, which throws on a nested transaction on the same pool.
- What needs it:
  - `undo.event` and `undo.run`: design 4.4 says "the inverse runs through the normal pipeline".
  - `proposal.accept` and `acceptBatch`: they run the stored command with `onBehalfOf`.
  - `retro.createTask` (emits `item.created`) and `retro.close` plus its tasks.
  - `sprint.complete` (emits one `item.sprintSet` per carried item).
  - `column.archive` (item moves).
- Today the only route is `registry.get(n).load/versionOf/run` by hand. That skips the target command's `minRole` check for the undoing actor, the `ansonAllowed` check, the version check, the approved-path rules and `reason` handling.
- Each author would rebuild this differently, and P2-12 (undo) is the first to need it.
- Fix: split the body of `transaction` into an exported `applyCommand(tx, def, input, ctx, runCtx): Promise<Result<CommandRun>>`. It does the permission check, `load`, `versionOf` and `run`, and does not insert events. A parent command calls it and merges the returned events (setting `undoOf` as needed). Add one test where a test command calls two others and gets one `command_id`.

**M3. `proposable` is never read, and the approved system path of 4.2 cannot run.**
- Where: `src/server/commands/permissions.ts:49`. `proposable` is only copied in `define.ts`.
- Design 4.2: a proposal created by `system` (the style-guide flow) runs the stored command with actor `system` plus `onBehalfOf`. The check there is `proposable` of the stored command.
- `checkPermission` refuses `systemMode === 'never'` for any system actor, even with `onBehalfOf`. Probe A showed this: `styleGuide.activate` (Owner, `proposable`) could not be accepted as a system proposal.
- Making the command `systemMode:'allowed'` would let a system actor call it with no approver, bypassing the approval.
- Fix: in `checkPermission`, when `actor.type === 'system'` and `approved` is true, allow the command if `def.proposable` is true. Without `onBehalfOf`, keep the `systemMode` rule. Also refuse `approved` system calls to commands that are not `proposable`. Add tests for both. Do the same for Anson: with `onBehalfOf`, `ansonAllowed` is required (already done, already tested).

**M4. `mapPgError` labels every 23505 `key_taken`, including constraints that are not user-facing keys.**
- Where: `src/server/commands/pipeline.ts:43,249`; `src/server/db/sql.ts` (`mapPgError`).
- Probe B: a second active sprint gave `key_taken "That value is already in use (sprints_one_active_idx)"`.
- The same code would apply to any of these, which are all bugs or specific domain states, not a taken key:
  - `items_board_id_number_key`, a counter bug.
  - A `board_members` primary key on re-add.
  - `item_links_active_key`.
- The pipeline turns bugs into a 409-style user error. The raw constraint name also goes to the client in `message` and `constraint`.
- 23514 becomes `validation_failed` with no `fields`. 23503 becomes `invalid_parent` even when it is a command bug.
- Fix: let each command declare a `constraintErrors: Record<string, CommandError>`, for example `boards_key_key` → `key_taken`. In `mapped`, map only listed constraints. Anything else returns `internal`, with the constraint name sent to `logError` only. Keep the default for FK and check codes only if `load` or `run` opts in. Update the `unique` fault test to use a declared constraint, and add a test where an undeclared unique constraint gives `internal`.

### LOW

**L1. Unknown or inactive actors learn that a board exists.**
- Where: `src/server/commands/pipeline.ts:121-145,160-163`.
- `precheckMembership` skips inactive and unknown users. They get `unauthenticated` on an existing board and `not_found` on a missing one (probe C).
- Sessions already reject inactive users, so this only happens in a race with deactivation.
- Fix: in `principalFor`, return `not_found` instead of `unauthenticated` when the board lookup would also fail, or return `unauthenticated` before taking the board lock. A check on the board key is cheap.

**L2. Item events with no `itemId` are silently skipped for `last_anson_event_id`.**
- Where: `src/server/commands/events.ts:111,135`; `NewEvent` in `types.ts`.
- `itemId` and `entityId` are separate fields. A command that sets `entityType:'item'` and `entityId` but forgets `itemId` gets an event that metrics and `markAnsonEvents` miss, and nothing complains.
- Fix: in `insertEvents`, default `itemId` to `entityId` when `entityType === 'item'`. Also default `sprintId` for `entityType === 'sprint'`.

**L3. Only one version check per command.**
- Where: `src/server/commands/types.ts:175`.
- Every command in 4.3 has one versioned entity, so this is fine for P2-06 to P2-13.
- `proposal.accept` is the exception: the stored command's version plus the proposal's `base_version`.
- Fix: allow `VersionCheck | readonly VersionCheck[] | null`. It is cheap to add now.

**L4. The retro "ids and counts only" rule is not enforced by the pipeline.**
- Where: `src/server/commands/events.ts`.
- Probe G stored free text in a retro event payload.
- Fix: for `entityType === 'retro'`, require `payload.extra` values to be uuids, numbers or booleans, and throw otherwise. This is AGENTS.md privacy territory, and a one-line guard.

**L5. `audit.details as never` throws away the typing.**
- Where: `src/server/commands/pipeline.ts:111`.
- `NewAudit` is a union. `writeAudit` re-validates at runtime, so this is safe. Narrow it with a small helper so the cast sits in one documented place.

**L6. The pipeline does not check "bump by exactly 1".**
- Where: `src/server/commands/pipeline.ts` step 4. The acceptance criterion is only tested through `test.rename`.
- decisions.md already records this. A cheap guard: when an event has `entityVersion` and the command is `versioned`, require `entityVersion === check.expected + 1`.

**L7. No lock-order test against `updateUser`.**
- Where: `test/integration/pipeline.int.test.ts`.
- The lock rule was just rewritten, but nothing exercises board lock → users against a concurrent `updateUser`. Several timing tests use fixed `sleep(200)`, which works but is the weakest style. Add the M1 test, and prefer polling `pg_stat_activity` or `pg_locks` for "waiting".

**L8. `design.md` 4.1 still shows the old `CommandDef` sketch.**
- Where: `docs/design.md` 4.1.
- The decisions entry records the deviations, but the design source says `versionOf?(input)`, `ansonAllowed: boolean` and no `pool`, `systemMode`, `requiresAdmin` or `allowsArchivedBoard`.
- Update the sketch, or point 4.1 at `commands/types.ts`.

## Sketches (how P2-06 to P2-13 would use the API)

- `board.create` (`defineNewBoardCommand`): fits.
  - `run` inserts the board and calls `lockBoard` at once, then `board_state`, the Owner and Anson memberships, columns, autonomy rows and schedules.
  - It returns `events` with an explicit `boardId` and `audit: board.created`.
  - A duplicate key gives `key_taken` (`boards_key_key` must be declared, see M4).
  - Locking the target user (the creator) is already done by the pipeline.
- `column.reorder`: `load` locks the column rows. `versionOf` checks the moved column only. `run` updates the moved column's rank and returns one `board.columnReordered` event. Fine.
- `item.move`:
  - `load` takes the item, the column and the neighbour rank under `FOR UPDATE`, sprint first, then item ids sorted.
  - `versionOf` is the item's version.
  - `run` sets `done_at` from `ctx.now`, checks WIP under the board lock, and returns one `item.moved` event with `itemId`.
  - Fits. A shared `lockItems(tx, boardId, ids)` helper would stop each command writing its own sort.
- `sprint.start`: `load` reads the sprint, its items and `max(start_no)`. `run` writes commitments, updates the sprint, and returns `sprint.started`. Fits. The one-active-sprint rule needs M4's constraint map.
- `undo.event` / `undo.run`: `load` reads the past event (and checks for an existing undo) under the board lock. `NewEvent.undoOf` is per event, so this is covered. The inverse must run another command's code in the same transaction, which is M2.
- `member.setRole`: the board lock is taken first. The target must be locked in the same statement as the actor, which is M1. `audit: board.memberRoleSet` and the event are both supported.
- `retro.addItem`: `minRole:'viewer'`, `versionOf:null`, `events:[]`, `notifications:[{retroId}]`. Fits. It writes no event, audit or timestamp, so anonymity holds as long as the table has no `created_at` default.

## Checked and fine

- Security:
  - `precheckMembership` only rejects, and everything is checked again under the lock (tested with a member removed while waiting).
  - Every non-member case returns `not_found`, including a missing board and a removed member.
  - Admin-as-Owner reads the role from the locked `users` row, not the caller's claim.
  - Viewers get `forbidden`. Archived boards give `invalid_state`. Restore is Admin only.
  - Anson not on the board gets `not_found`. Pause is skipped on the approved path. The approver needs the stored command's `minRole`.
  - A `user` actor cannot carry `onBehalfOf` or use Anson's id.
  - `internal` returns only `Internal error. Request id: <id>`. The pipeline logs nothing and a throwing `logError` is swallowed.
- Transactions:
  - Fault injection covers a bad event, a bad audit row, a throw and a domain error. Each rolls back the state change.
  - A 40001 is retried with the same `commandId`: one event set and one notify.
  - `pg_notify` fires only on commit.
  - `version_conflict` carries `current`.
  - `board_state` counters never touch `boards.version`.
- No timers or handles are left open. The one `setTimeout` in the tests is cleared in `finally`.

---

## Re-review (current working tree)

Verdict: approved. 0 high, 0 medium, 3 low.

### Verification
- `npx jest test/integration/pipeline src/server/commands --detectOpenHandles`: 7 suites, 106 tests, all pass, no open handles.
- `npm run lint` (eslint and prettier), `npm run typecheck` and `npm run check:test-leftovers`: clean.

### Previous findings

| ID | Status | Evidence |
| --- | --- | --- |
| M1 | Fixed | `lockUserIds` on the command definition. `pipeline.ts:160-164` puts actor, approver and the command's users in one ascending `lockUsers` call. `ctx.users` is handed to `load` and `run`. The tests cover cross-order user locks across two boards and against `updateUser`. |
| M2 | Fixed | `apply.ts` exports `applyCommand` (parses once) and `applyParsed` (used by the pipeline for the top-level command, which was parsed in step 1). They check permission and approver, run `load`, the version check and `run`, and insert nothing. `test.composite` covers the cases below. |
| M3 | Fixed | `permissions.ts:48-54`: a system actor on an approved path needs `proposable`. Without `onBehalfOf` it needs `systemMode` as before. `systemMode:'only'` still works on the approved path. |
| M4 | Fixed | `constraints.ts`: only declared constraints (per command, plus `boards_key_unique`, which matches `migrations/0002_boards.sql:69`) are mapped. Anything else is rethrown and ends as `internal`. The message is generic and the constraint name no longer reaches the client. |
| L1 | Fixed | `principalFor` and `precheckMembership` return `not_found` for a bad actor on board commands. |
| L2 | Fixed | `insertEvents` defaults `itemId` and `sprintId` from `entityId`. |
| L3 | Fixed | `versionConflict` accepts one check, an array or null. |
| L4 | Fixed, see below | |
| L5 | Fixed | The `as never` cast is gone. |
| L6 | Left as a test duty | Recorded in decisions.md. Acceptable. |
| L7 | Fixed | The lock-wait tests poll `pg_stat_activity`. |
| L8 | Fixed | The design 4.1 sketch matches `types.ts`. |

### `applyCommand` regression check
- **Permission bypass: none.** The child goes through `checkPermission`. Tests cover a viewer parent whose member child gets `forbidden`, an Anson actor whose child is not `ansonAllowed`, and an owner-only child. Role and archive state come from the parent's `ctx.board`, which is the same board and the same actor, so nothing is lost.
- **Input parsed twice: no.** The pipeline parses once in step 1 and calls `applyParsed`. `applyCommand` parses only the child's raw input.
- **Lock:**
  - `applyCommand` takes no lock. It relies on the parent's board lock (held) and on the parent's `lockUserIds`.
  - A child that touches a user the parent did not list would take that lock late, in the order the rule forbids. The check `ctx.users.has(id)` for the child's `lockUserIds` is missing (LOW, R1).
- **Child error:** an error Result or a throw fails the whole parent and rolls back (tested with `domain_error`, `throw`, `forbidden`).
- **Order change:** the approver's board membership is now loaded before `checkPermission`. A bad approver can therefore get `forbidden` before an archived-board `invalid_state`. This is harmless, since both are refusals to a caller who already knows the board.

### `constraintErrors` regression check
- **Constraint mapping:** the mapping is exact by constraint name via `Object.hasOwn`, so there is no prototype-key risk. The default table has one entry.
- **Foreign key violations from user input:** a command that has no pre-check in `load` and does not list its composite foreign keys now answers `internal` for something like a `parentId` on another board (LOW, R2).
- **Pre-check required:** `load` should return `not_found` or `invalid_parent` first. Each P2-06+ author has to remember this.

### L4: retro-only payload check versus AGENTS.md

The check is consistent with the design, but AGENTS.md line 79 as written conflicts with it. A documentation conflict that P2-05 cannot resolve, so it is not counted.

What the design says:
- **Event payloads (design 3.2 `events`, design 4.4):** the payload is `{before, after, snap?, extra?}`. `before` and `after` hold field values, including titles, descriptions and criteria text. Undo restores from them: "restore each field in `payload.before` whose current value still equals `payload.after[field]`". Without the old text, `item.updated` and `comment.edited` could not be undone. `reason` (≤200 chars, free text) is also an event column.
- **Retro events:** "Retro events carry only ids and counts" (4.4, 13, requirements REQ-RETRO 748 and 767).
- **Audit:** "`details` holds ids, enum values, and counts only" (requirements 963; REQ-SEC-06). `writeAudit` enforces this with strict schemas.
- **SSE:** "The JSON has no free text" (4.5). That is the notification JSON, not the event row.

So the design keeps old values (including text) in item, comment and board event payloads. "Ids and counts only" holds for audit `details`, retro events and the SSE/notify JSON. Limiting the free-text check to `retro` events is correct. The generic string check (a uuid, or a lower-case code of at most 32 characters) is only a backstop: a single lower-case word still passes. Say so in the code comment (it does).

The AGENTS.md line is wrong as written: "Audit and event details hold only ids and counts, never free-form text." Read literally it forbids what design 4.4 requires. A later task author or reviewer could reasonably strip text from `item.updated` payloads and break undo.

Recommended wording for AGENTS.md (Database rules):

> Audit `details` hold only ids, enum values and counts, never free-form text. Retro events hold only ids and counts, and `anson_board` notifications and SSE data hold no free text. Item, comment and board event payloads keep before and after values (including text) because undo and metrics read them.

Also point design 4.4 at the same sentence. The orchestrator decides.

### Remaining LOW findings

- **R1.** `applyParsed` does not check that the child's `lockUserIds(input)` are all in `ctx.users`. Add `for (const id of def.lockUserIds(input)) if (!ctx.users.has(id)) throw new Error(...)`. A forgotten parent entry then fails loudly in the first test instead of locking late. `src/server/commands/apply.ts`, before `def.load`.
- **R2.** A cross-board or missing parent id in user input reaches the database as 23503 and answers `internal` unless the command lists the constraint. Suggest a default: map 23503 on composite board foreign keys to `invalid_parent`. At minimum, note in the P2-06 task and in `types.ts` that each command must pre-check or list its foreign keys.
- **R3.** `applyCommand` returns the child's `audit` and `notifications`, but nothing merges them. Parents merge `events` by hand, and a child audit row would be dropped silently. Add a small `mergeRuns(...runs)` helper (events concatenated, one audit allowed, notifications concatenated), or throw when a child returns an audit that the parent does not carry.
