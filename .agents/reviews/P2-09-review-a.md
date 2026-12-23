# P2-09 review A (item move, rank, sprint, archive, links, rebalance)

Scope: uncommitted changes for P2-09. Verified by running: `npx jest test/integration/item-moves test/integration/item-commands test/integration/board-commands src/server/commands src/shared --detectOpenHandles` (17 suites, 408 tests, all pass, 43 s), `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` (all clean). Throwaway integration probes were run and deleted.

Result: 0 high, 2 medium, 4 low.

## Medium

### M1. Unarchive with `archiveChildren` also restores children that were archived on their own earlier
`src/server/commands/item-archive.ts:48-50` (`affected`), used by `itemUnarchive.run`.
`affected(state, true, false)` returns every archived descendant. Probe: epic with c1 and c2. Archive c1 alone, then archive the epic with `archiveChildren` (only c2 follows), then `item.unarchive {archiveChildren: true}` on the epic. Result: both c1 and c2 are active again. c1 was archived on purpose, before the parent, and comes back with no warning. Nothing is lost and it needs an explicit flag, but it silently undoes a separate decision. Archive-with-children also reports `archivedChildIds`, so there is a natural matching set.
Fix: restore only descendants that went with the parent's archive. Either filter on `d.archivedAt = parent.archivedAt` (all rows of one command share `ctx.now`; `ItemRecord` needs `archivedAt`), or look up the latest `item.archived` event with `extra.viaParentId = parent.id`. Add a test with a child archived separately before the parent (stays archived) and one archived with the parent (comes back).

### M2. `item.setSprint` lets an item leave a completed sprint, but the undoable event cannot be undone
`src/server/commands/item-moves.ts:339` (the completed-target refusal), with the decision in docs/decisions.md ("leaving a completed sprint is not restricted").
Probe: item in a completed sprint, `setSprint null` succeeds, then `setSprint <completed>` returns `invalid_state`. `item.sprintSet` is `undoable: true` and design 4.4 undoes it by "set the old sprint", so undo of that event can never succeed. The design (4.4) and requirements (REQ-SPR completion #2: "Done-group items stay in the completed sprint"; #3 completed sprint is frozen) also say completed history is not edited, and a Member can now pull a done item out of a finished sprint's list. The stated reason (P2-10 carry-over, P2-12 undo) does not hold: carry-over is done by `sprint.complete` itself, and undo needs the opposite direction.
Fix: refuse a change when the item's current sprint is completed (`invalid_state`, same message style), or if removal is wanted, make the refusal symmetrical and give undo a bypass in P2-12. Prefer refusing. Add a test, and update the decision entry.

## Low

### L1. Unarchive and archive generalise the 409 beyond Epics
`src/server/commands/item-archive.ts:~140` (`active.length > 0 && !archiveChildren`). REQ-ITM-08#3 names Epics only; the code applies it to any item with active descendants at any depth. It is documented in decisions.md and is sensible (no active child under an archived parent), so I accept it. It changes how a Story with Tasks archives (409 until `archiveChildren`), which P2-10/P2-13 UI should surface. No change needed beyond making sure the UI offers "archive with children".

### L2. `column.archive` snap still uses the raw `sprint_id`
`src/server/commands/columns.ts:345,382`. Carry-over says an archived sprint counts as no sprint on item reads. `column.archive` returns `sprint_id` straight from the row, so an item in an archived (planned) sprint gets that sprint id in the `item.moved` snap, while `item.move` (via `loadItems`) writes null. Probe confirmed `item.move` gives `sprintId: null`. Join sprints with `archived_at IS NULL` in that RETURNING (or a CTE), as `loadItems` does.

### L3. Neighbour queries have no index that covers archived items
`src/server/commands/rebalance.ts:88-115`. Ranks order every item of the board, archived included, but `items_board_backlog_idx` is partial (`archived_at is null`) and `items_board_scope_idx` starts with `sprint_id`. Each move/create does a board scan with a top-1 sort. Fine for thousands of items; a plain `(board_id, rank, id)` index would make it O(log n). Candidate for the next migration, not required now.

### L4. `board.ranksRebalanced` is the only signal that other items' ranks changed
`src/server/commands/rebalance.ts:33-56`. The rebalance writes only `rank`, with no version bump and no `updated_at`, and the only trace is the board event. This is safe for concurrency (answer to question 1 below), but the web client (P2-10 and later) must treat `board.ranksRebalanced` as "refetch all item ranks", and undo (P2-12) must place by position, not by the old key in `before.rank` (already noted in decisions.md). Add that to the P2-10/P2-12 notes so it is not lost.

## Answers to the coder decisions

1. **Rebalance writes only `rank`, no version bump.** Safe. `version` guards user-edited fields; the rebalance changes no relative order (same `(rank, id)` sequence) and no field a client edits. A stale client's `item.update`/`toggle`/`assign` still passes and does not write `rank`; a stale `item.move`/`item.rank` re-reads neighbours from the database, so it cannot overwrite with a stale key. Bumping versions would give every editor on the board a false `version_conflict`. Probe: stale-version `item.update` after a rebalance succeeds. Only requirement: clients refetch on the event (L4).
2. **Active descendants → 409 for any item.** Acceptable (L1). Unarchive restoring children archived separately: yes, confirmed, see M1.
3. **FOR NO KEY UPDATE on neighbours.** Fine. All board writers hold the per-board lock, and nothing updates a key column; NO KEY UPDATE conflicts with every other UPDATE and lets FK checks through. It departs from the acceptance wording "FOR UPDATE" but is documented, and `loadItems` already uses it (P2-08). No change.
4. **Completed target refused, leaving allowed.** The refusal is right; the asymmetry is not, see M2. Archived target is `not_found` and archived sprints are only ever `planned` (migration check), so no gap there.
5. **Scope-change marker and link events.** `events.sprint_id` = the active sprint plus `extra.scopeChange {sprintId, direction}` is clear, set only when the active sprint gains or loses the item, tested for all four transitions. The `snap` still drives metrics. Link events on the `from` item only (with `after.toItemId`) match the design's single `item.linked` row; the item history reader (P2-11) must also match `payload.after.toItemId` / `before.toItemId`. Already written down in decisions.md.

## Other checks (all OK)

- `blocks` cycle: iterative DFS over the board's open links (`wouldCreateBlocksCycle`), no recursion limit. A 1,200-link chain with a closing link returned `invalid_link` in 4 ms. The link set is read after the board lock, so it is concurrency-safe: three parallel links (A→B, B→A, A→B) gave one `ok` and two `invalid_link`.
- Duplicates and self links: `validateLink` gives `invalid_link` (422 via `httpStatusFor`); `item_links_active_key` and the self check are mapped to the same code as a backstop. Symmetric types checked both ways; a re-link after unlink works.
- Unlink sets `removed_at`, keeps the row, writes `item.unlinked` with the facts in `before`; repeat is a no-op; other board's link id is `not_found`.
- `done_at`: set on entering Done, kept between Done columns and non-Done columns, cleared on leaving; shared `doneAtSql`/`itemMovedPayload` with `column.archive`; identical-payload test exists.
- WIP warning: counts unarchived items plus the mover, soft, never blocks.
- `rank.rebalance`: `systemMode: 'only'`, users/admins/Anson get `forbidden`, one count-only event, and a no-op (no event) when no key exceeds 64.
- 1,000-move test compares every row's rank before and after each move (exactly one row, the mover), checks the order against a model, alternates `item.move`/`item.rank`, and asserts no rebalance and one event per move. It cannot see a rewrite of an unchanged value, which is acceptable.
- Undo payloads: `item.moved` (column and rank before/after), `item.ranked`, `item.sprintSet`, `item.archived/unarchived`, `item.linked/unlinked` all carry what 4.4 needs.
- Cross-board ids give `not_found` for items, anchors, columns, sprints and links (tests cover each).
- Action types match design 4.3 (unit tests in `src/server/commands/item-moves.test.ts`); `rank.rebalance` is not on the Anson list.
- Tests check behaviour against a real database; no snapshots; whole integration set about 43 s.

# Re-review

Run in the working tree: the jest command (17 suites, 410 tests, pass, 43 s), `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` all clean. Probes were run and deleted.

Result: 0 high, 0 medium, 2 low (L1 and the L2 to L4 from round one are closed or accepted; two new low notes below).

## Round-one findings

- **M1 fixed.** `item.unarchive` with `archiveChildren` restores a descendant only when its latest `item.archived` event has the same `command_id` as the parent's (`archivedTogether`, `item-archive.ts`). The new test (`item-moves.int.test.ts:1321`) covers a child archived on its own. Probes: archive-all, unarchive parent only, re-archive parent, unarchive with children gives 0 restored (the children were archived by an earlier command, so they stay); an archive/unarchive cycle with children gives the same; a child restored singly first is not touched again. Behaviour is consistent after re-archive cycles.
  - Cost: the lookup runs only for an archived item, as one `DISTINCT ON (item_id)` query over the item and its archived descendants. Plan: `events_board_item_idx` index scan on `(board_id, item_id)` with a `type` filter, so it reads only the archive history of those items. Cheap.
- **M2 fixed.** `item.setSprint` now refuses (`invalid_state`) when the item's current sprint is completed, and when the target is completed; the same sprint stays a no-op (`item-moves.ts:341-348`; test at `item-moves.int.test.ts:1118`). Leave, switch and enter are consistent, so the undo of `item.sprintSet` can no longer hit the asymmetry. The decision entry supersedes the old line, and a P2-11 note says `sprint.complete` writes carry-over itself.
- **L2 fixed.** `column.archive` reads the sprint through a subquery with `archived_at IS NULL`; the identical-payload test covers an archived sprint.
- **L3, L4:** decision lines added; plan.json P2-12 gets the "place by position" carry-over. Accepted.
- L1 (409 for any item with active children) stays accepted.

## The removed assertion in item-commands.int.test.ts

The diff replaces `rx > ra && rx > rb` and `ry < ra && ry < rb` (there was no distinct-ranks assertion in it). The old assertion was wrong, not just order-dependent: after the tie is renumbered, "X after A" sits between A and the next item, so X is below B when B follows A in id order. The new check (X directly after A, Y directly before B in board order) is the correct, stronger statement. Not a hidden bug.

Should ranks always be distinct after a rebalance-triggering create? After a rebalance, yes: every item gets a fresh distinct key (probe `afterB`: 7 items, 7 distinct ranks, one rebalance event). Ties elsewhere are not required to disappear when no rebalance is needed: design 3.4 sorts ties by id, and a create next to a tie whose order is already clear (probe `afterA`, `beforeB`, `beforeA`, `end`) needs no rebalance, so an unrelated tie stays (5 distinct of 7). Order was right in every variant. The integration test `item-moves.int.test.ts:773` asserts 4 distinct ranks for the rebalance-triggering rank case, which covers the guarantee that exists.

## Low (new, no change required)

- **L5.** After `item.unarchive` with `archiveChildren`, a grandchild archived with the epic can come back under a child that was unarchived and then archived again on its own, leaving an active item under an archived parent. Decisions already say an archived parent does not block unarchive; the UI should show such items under "Show archived" parents. No change.
- **L6.** The older `item.setSprint` decision line still says "leaving a completed sprint is not restricted"; the fix-round entry supersedes it. Delete or amend the old words if the file is tidied.

# Re-review 2

Delta checked: `placeRank` returning `from`/`to` anchors (`rebalance.ts`), `item.ranked` and `item.moved` carrying `afterItemId`/`beforeItemId` in `before` and `after` (`snap.ts`, `item-moves.ts`), `events.sprint_id` on archive/unarchive scope-change events (`item-archive.ts`), the new tests, and the design 4.2 amendment.

Run: `npx jest test/integration/item-moves test/integration/item-commands test/integration/board-commands src/server/commands --detectOpenHandles` (11 suites, 265 tests, pass, 43 s), `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` all clean. No probes needed; no files left behind.

Result: 0 high, 0 medium, 0 new low. Verdict stays approved (the two earlier lows, L5 and L6, are unchanged).

- `from` is the mover's predecessor (or successor when first) read at attempt 0, before any rebalance, and by id, so it survives a renumbering. It includes archived items, matching the board order. It is skipped only when the mover is already in the slot (no event is written then), so `from` is never null for a written rank change (the one-item board is that no-op case).
- `to` is read from the post-rebalance neighbours (`prev`, which already excludes the mover, else `next`), so it names where the item really landed, also when the target was "before X".
- `item.ranked` and `item.moved` add the anchors only when the rank changed; `column.archive` payloads are unchanged, and the identical-payload test still passes.
- Archive/unarchive scope-change events now set `events.sprint_id` to the active sprint, as `item.sprintSet` does; no FK problem since the sprint is the item's live one.
- Design 4.2 amendment matches the implemented behaviour and the decision.
- New tests (first place, rebalance-then-restore, REQ-ITM-06.4 at `item-moves.int.test.ts:326`, `rank.rebalance` with ties and archived items at `:1747`) check behaviour and run in the same 43 s.
