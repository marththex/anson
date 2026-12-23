# P2-09 review B

Verdict: not approved (0 high, 1 medium, 4 low).

## Verified by running
- `npx jest test/integration/item-moves --detectOpenHandles` twice: 46/46 passed both times (18 s), no open handles.
- `npm run verify` (exit 0): lint, typecheck, 77 suites / 1839 passed (2 skipped, not P2-09), coverage 96.8% lines, build ok. New files: links 100%, item-archive 100%, item-moves 100%, rebalance 98.9% (lines 157-158, the unreachable guard).
- `npm run check:test-leftovers`: no leftovers.
- Throwaway probe (deleted) on: stale `before.rank` after a rebalance; three parallel `item.link` calls A->B, B->A, A->B (one ok, two `invalid_link`, one open link); `item.archive` racing `item.move` on one item (one ok, one `version_conflict`); linking an archived end (`invalid_state`); archiving an Epic with grandchildren and `archiveChildren` (all three archived, 3 events).
- Concurrency note: every command takes the per-board lock first (design 4.2 step 3), so moves, ranks, link cycles and archive-vs-move are serialized per board. The parallel tests prove "both succeed, deterministic order", which is all that can be asserted. Lock order is column, then items (id order), and sprint, then item in `item.setSprint`; it matches `column.archive`.

## Requirements coverage
All of REQ-ITM-04 (422s, `removed_at`, event), -06 (position, `done_at`, `wipWarning`), -07 (1,000-move one-row check with a seeded PRNG, 64-char rebalance, deterministic ties), -08 (archive, unarchive, 409 and `archiveChildren`), BRD-05.6 (soft WIP) and CMD-06 (events) map to code and a behavior test. REQ-ITM-09 (blocked) needs nothing from this task beyond links. All 9 acceptance criteria are met: the 400-item test, the `{}` position rejection, the archived-sprint carry-over, the shared `doneAtSql` and `itemMovedPayload` payload test, and the `rank.rebalance` system-only test. The deviations (NO KEY UPDATE instead of FOR UPDATE, no top/bottom anchor, no version bump on rebalance) are recorded in decisions.md.

## Findings

### MEDIUM
**M1. `item.moved` and `item.ranked` payloads cannot restore position after a rebalance, which P2-12 requires.**
`src/server/commands/item-moves.ts:196-201` and `:268-270` (built by `src/server/commands/snap.ts:60-63`) record only `before.rank` and `after.rank`, never the neighbours. A rebalance renumbers the whole board without recording anything per item. Probe: `item.rank` of D next to a tie wrote `before.rank = "x"`, while after the rebalance the board's keys were `COnb, I, OnbC, bCOn`. A key placed by "item just before `x`" would put D last, which is wrong. P2-12's acceptance text says undo "places the item by position (neighbours), not by the old rank key ... a test rebalances between a move and its undo". `item.rank` and `item.move` take only `afterItemId` or `beforeItemId`, so P2-12 has no way to rebuild the old position from this payload. `before.rank` is also stored pre-rebalance, so it is stale for the very event that triggered the rebalance.
Fix: in `placeRank`, or in `loadWithAnchor` before any write, read the mover's current predecessor (`(rank, id) < mover` ordered DESC, excluding the mover, `LIMIT 1`; null if the mover is first). Put its id in `before` as `afterItemId` (or `beforeItemId` = the successor when there is no predecessor), and the new anchor in `after`, in `item.moved` (only when the rank changed) and `item.ranked`. Ids only, so the event rules still hold. Add a test: move or rank, force a rebalance, check the payload still names the old predecessor. Keeping `before.rank` is optional.

### LOW
**L1. Rank rebalance bumps no item version, which differs from design 4.2 and from P2-06's column rebalance.**
`rebalance.ts:50-72`. 4.2 says `run` always writes `version = version + 1` and `updated_at`; `column.reorder` bumps versions on rebalance, `rebalanceBoard` does not. The reason (a stale editor must not get a `version_conflict`) is sound and recorded in decisions.md. Add one line to design 4.2 or 3.4 so the exception is stated where readers look. Clients must refetch ranks on `board.ranksRebalanced`.

**L2. Archive and unarchive scope-change events leave `events.sprint_id` NULL, unlike `item.sprintSet`.**
`item-archive.ts:116-136`. The marker `extra.scopeChange.sprintId` is set, but the `sprintId` column is not, while `item.sprintSet` (item-moves.ts:361) fills it with the active sprint. A sprint-history or scope-change report that selects `WHERE sprint_id = $active` will miss archives. Fix: set `sprintId` on the event when `scopeChange` is present (`NewEvent` already supports it), or tell P2-11 and P2-14 to read `extra.scopeChange`.

**L3. Undo of `item.unlinked` is refused when an end item has since been archived.**
`links.ts:114-116` makes `item.link` return `invalid_state` for an archived end, while `item.unlink` allows archived ends. P2-12's undo of an unlink would hit `invalid_state` and should report it as an `undo_conflict` with a plain reason. Other undos are fine: `item.archived` and `item.unarchived` by `command_id` newest-first (an archived parent does not block unarchiving a child), `item.linked` by `after.linkId`, `item.sprintSet` unless the old or current sprint has since completed or been archived (a legitimate conflict), and `item.moved` unless the old column was archived. Add a line to the decisions.md undo note, or allow relinking archived items.

**L4. Test gaps.**
(a) No test names REQ-ITM-06.4: moving an item that is in no active sprint, or one that is in a sprint, leaves `sprint_id` as it was (a one-line assertion in the first move test would do). (b) The `rank.rebalance` test has no tied keys, so the id tie-break in `rebalanceBoard`'s sort is covered only through `item.rank` (4 items, no archived item among them). Add an archived item and a tie to `rank.rebalance`'s order check. (c) The parallel-moves test passes by board-lock serialization; its title promises more than it can show. Rename it, or say so in a comment.

**L5. `wipWarning` is also returned for a no-op or a reorder inside an over-limit column** (documented). This is fine, but REQ-BRD-05.6 says "a move that exceeds a limit". If the UI toasts on every warning, a reorder inside a full column will warn each time. Keep it in mind for the web task.

## Security
- Roles match 4.3: `minRole` is `member` for all item commands; viewer `forbidden`, stranger `not_found`, Admin and Anson allowed (tested). `ansonAllowed` is true for the 7 new `item.*` commands. `rank.rebalance` has `systemMode: 'only'`, so users, Admins and Anson get `forbidden`; the strict `{}` input is validated first, and Anson is not on the golden list.
- Cross-board ids (item, anchor, column, sprint, link) all return `not_found`; a missing anchor is answered before the version check, so a conflict view never leaks another board's item. Constraint names are mapped (`item_links_*` to `invalid_link` or `not_found`) and never shown.
- Autonomy `actionTypes` match 4.3 (`move_item`, `rank_item`, `plan_sprint`, `change_scope_active`, `archive_item`, `edit_fields`, `link_items`) and have unit tests.

## Sprint rules
Completed sprint: leaving and entering both give `invalid_state`; same-sprint is a no-op. Archived sprint: `loadItems` reads it as no sprint (sprint_id and state null), a target archived sprint is `not_found`, and `column.archive` was aligned. Scope-change markers appear only for the active sprint, in both directions. Correct.

## Rank system
`placeRank` triggers on a tie between the two neighbours, a key past 64, and (for `end`) an over-long append; it retries once after `rebalanceBoard` and does not loop forever. `rebalanceBoard` orders by `(rank, id)` in JS (byte order, the same as the "C" collation and uuid order), keeps archived items, writes only `rank`, and emits one event `{extra:{count}}`. `rank.rebalance` is idempotent: the second run returns `count 0` with no event. A no-op move (mover already between its neighbours) writes nothing.

## Re-review

Verdict: approved (0 high, 0 medium, 1 low).

### Commands run
- `npx jest test/integration/item-moves test/integration/board-commands --detectOpenHandles`: 2 suites, 146 passed (item-moves has 49 tests now). A second run of item-moves alone: 49/49.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: all clean.

### Findings
- **M1 fixed.**
  - **`placeRank`:** it reads `from` through `currentAnchor` on attempt 0, after the already-between early return and before any rebalance. The query runs against the unmodified board, so it names real item ids even though the keys change afterwards. `to` comes from the neighbours read after the rebalance (the mover is excluded), so it is valid too.
  - **Archived items:** `currentAnchor` and `findNeighbours` have no `archived_at` filter, so the predecessor in the board's `(rank, id)` order is correct even when it is archived. This matches design 3.4. An archived anchor is accepted by `item.rank` and `item.move`, so the restore works.
  - **Payloads:** `item.ranked` carries `{rank, afterItemId|beforeItemId}` in `before` and `after`. `item.moved` carries them through `itemMovedPayload` only when the rank changed. Ids and keys only. A rank-less move still has no rank or anchor keys.
  - **`column.archive`:** it passes no `rank`, so its payload is unchanged. The identical-payload test still passes.
  - **Tests:** the rebalance-then-restore test (the undo replay through `item.rank` restores the original order after a rebalance) and the first-place test (`beforeItemId` of the successor, for both `item.rank` and `item.move`) both pass.
- **L1:** the orchestrator amended design 4.2; accepted.
- **L2 fixed:** archive and unarchive events set `events.sprint_id` from `extra.scopeChange.sprintId` (`item-archive.ts:124`). The test asserts the event column.
- **L3:** accepted as a carry-over into P2-12.
- **L4 fixed:** the REQ-ITM-06.4 test exists (line 326). The parallel test was renamed. The `rank.rebalance` order check was reported as extended; I did not re-read it line by line, but the suite passes.
- **L5:** unchanged and accepted (web-UI note).

### New LOW
- **L6.** No test places an item whose predecessor is archived and checks `before.afterItemId` names that archived item. The code path is correct (no archived filter), but the "archived-aware" behavior is untested. Optional: archive the item before the mover, move the mover, and assert `before.afterItemId` equals the archived id.
