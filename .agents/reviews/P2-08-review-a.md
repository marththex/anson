# P2-08 review A (item commands: create, update, toggleCriterion, assign)

Reviewer A, independent. Scope: the uncommitted changes plus untracked files listed in the task.

## Verification run (all in the foreground)

- `npx jest test/integration/item-commands src/server/commands src/server/domain src/shared --detectOpenHandles`: 16 suites, 314 tests, all pass, no open handles.
- `npm run lint`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Throwaway probes (an integration test and a `rankBetween` script) were run and deleted; no processes left.

## Result: 0 HIGH, 3 MEDIUM, 4 LOW

All six P2-08 acceptance criteria are met by the code and tests. The three MEDIUM findings are a requirements contradiction, a gap that blocks P2-12 undo, and a reachable `internal` error.

## MEDIUM

### M1. A viewer is accepted as an assignee (requirements contradiction)
`src/server/commands/items.ts:157-175` (`checkAssignee`, the membership query at 167-171), the decision entry "P2-08 assignee rules", and the test comment at `test/integration/item-commands.int.test.ts:604-607`.

REQ-ITM-02.5: "Assignee must be an active board member who is not Anson". The glossary (requirements.md line 9) says: "Board member means Owner or Member unless said otherwise. Viewer is read-only." The task criterion also says "active non-Anson board member". The query accepts any live `board_members` row, so a read-only viewer can be assigned. The decision says "a viewer counts as a member" but gives no basis for it, and it contradicts the glossary. A viewer cannot move, edit or tick the item, so the assignment is meaningless.

Fix: add `AND role IN ('owner','member')` to the query, so a viewer gets the same `validation_failed` on `assigneeId` as a stranger. Flip the viewer assertion in the create test, add a viewer case to the assign tests, and correct the decisions entry. If the product owner really wants viewers assignable, record that explicitly against REQ-ITM-02.5.

### M2. An update cannot restore a removed criterion, which blocks `undo` of a criteria edit (P2-12)
`src/server/commands/items.ts:190-211` (`resolveCriteria`, the `known` check at 200), used at 524-532.

An id in `changes.criteria` must be one the item has now. Design 4.4 builds undo of `item.updated` from `payload.before`, and `before.criteria` holds the ids of removed criteria. Probe: create an item with two criteria, update to keep only the first (ok), then update with the original two (`criteria` copied from `before`). The result is `validation_failed` at `changes.criteria.1.id` ("is not a criterion of this item"). So undoing "remove a criterion" can never work through the normal pipeline. Stable ids are also meant to survive a remove and restore.

Fix: accept any UUID that is unique within the list. Drop the `known` set, or accept ids from the current item and from the item's history. Keep the duplicate check. Add a test for removing a criterion and restoring it with its old id.

### M3. A lone surrogate in free text gives `internal` (a 500) instead of `validation_failed`
`src/shared/commands/common.ts:31` (`multilineText`), `:49` (`trimmedMultilineText`) and `trimmedText` at `:19` (criteria text, titles). Reached through `description`, `blockedReason`, `title`, the criteria text and the sprint goal and notes.

Probe on a real database: `item.create` with `'a\ud800b'` as the title, as the description, or as a criterion text each returned `internal`. These strings pass Zod, and then PostgreSQL rejects them, on the `jsonb` path or the text path. The carry-over criterion says free-text input must give `validation_failed`, "never `internal`", and AGENTS.md wants expected failures as `Result`. The shared helper is the right place to close this, and the task says it is tested there. The title and criteria case predates this task, but the new multi-line helpers inherit it.

Fix: add `.refine((v) => v.isWellFormed(), { message: 'must be valid text' })` to `trimmedText`, `multilineText` and `trimmedMultilineText`. `isWellFormed` exists on Node 22 and 24. Test it in `commands.test.ts` and with one integration case.

## LOW

### L1. An omitted `done` on a criterion silently unticks it
`src/shared/commands/common.ts` (`Criterion.done` defaults to false), applied in `items.ts:208`.

Probe: tick a criterion, then `item.update` with `criteria: [{id, text:'edited'}]` and no `done`. It is stored as `done:false`. This is documented in decisions and follows the shared schema, so it is only LOW. Anson or a sloppy client can lose ticks. Consider treating `done` as "keep the current value" for an entry with a known id when it is omitted, or have the web client always send `done`.

### L2. Constraint map names `invalid_parent` for the sprint and column foreign keys
`src/server/commands/items.ts:147-151`. `items_sprint_fkey` and `items_column_fkey` produce `invalid_parent`, which is a misleading code for a bad sprint or column. The path is a second line of defence only, since `load` already gives `not_found`. Use `not_found` for those two, or drop them.

### L3. Default append grows keys past the 64-character rebalance threshold
`src/server/commands/items.ts:236-242`, using `rankBetween(last, null)`. Probe: `rankBetween(last, null)` repeated reaches 65 characters at about 320 appends. 330 `item.create` calls on one board gave a max key length of 67, with no error, because the `items_rank_check` constraint has no length bound. The same happens at about 380 repeated inserts after one anchor, or before the first item. So this does not give `internal`, but every board with more than about 320 items depends on `rank.rebalance` running. P2-09's acceptance only covers the command. Make sure P2-09 or P2-12 schedules it from housekeeping (design 3.4 says the job renumbers when any key exceeds 64), and keep the decision note. That decision, "left to the rank rebalance job", is acceptable for P2-08.

### L4. `column.archive` still builds its snap inline
`src/server/commands/snap.ts` and the decisions entry "shared pieces". P2-09's carry-over requires one shared helper and an identical-payload test. This was noted in the decision. Nothing to do now, but track it for P2-09.

## Checked and found correct

1. **Ranks**: no length limit in the database, so there is no `internal` path. Ties are handled by stepping over the tie group. The anchor is board-scoped, so a foreign anchor gives `not_found`. Rank is read under the board lock.
2. **Assignee**: Anson, an inactive user, a removed member, a stranger and an unknown id all give the same `validation_failed` on `assigneeId`. The user row is locked in the pipeline's ascending lock, and a deactivation race is tested. An assignee who was removed later does not block clearing, and the same assignee is a no-op. See M1 for the viewer.
3. **Item numbers**: read and bumped in one `UPDATE ... RETURNING` under the board lock. A forced event failure rolls the counter back (tested). Eight parallel creates give numbers 1 to 8. `boards.version` is untouched, asserted in tests.
4. **`done_at`**: created into a Done column uses `doneAtChange('todo', group)`, the same helper as `columns.ts`. Tested.
5. **Criteria**: ids are stable, with fresh UUIDs for new entries. Limits (30 entries, 300 characters, 10 labels) are enforced by schema and database. Toggle takes `done` as the wanted state and is idempotent (no event, no bump). An unknown criterion gives `not_found`, and the event carries `extra.criterionId`.
6. **No-op updates**: no event and no bump, consistent with `column.update` (`columns.ts:219`). An archived item gives `invalid_state` after the version check, so a stale client sees the conflict.
7. **Control characters**: tab, LF and CR allowed, NUL, C0, DEL and C1 refused with the field path. This applies to descriptions, goals, notes, `blockedReason` and comment bodies (`nonBlankText` is built on `multilineText`). `blockedReason` is trimmed and a blank one is rejected, stored trimmed, matching `items_blocked_reason_check` and `isBlocked`. See M3 for surrogates.
8. **Permissions and Anson**: the commands are Member commands with `systemMode: never`. The golden allow-list test still passes. `last_anson_event_id` is set by the pipeline, tested for create, update, toggle and assign. `actionTypes` match design 4.3 and are unit-tested.
9. **Events**: `before`, `after`, `snap` and `extra.fields` are present, and the types match design 4.3 (`item.created`, `item.updated`, `item.criterionToggled`, `item.assigned`), all undoable. Create has no `before`, which is fine for an archive-based undo.
10. **Cross-board ids**: item, parent, sprint, column, anchor and criterion ids of another board all give `not_found`. Constraint errors are mapped, with an undeclared one giving `internal` (see L2).
11. **Tests** check behavior against a real database with no mocks of the unit under test, and cover the conflict path, the limits, the assignee rules, the rollback and the concurrency. They are missing the cases for M1 (viewer), M2 (restore) and M3 (surrogates).

## Re-review (after the coder's fixes)

Working tree re-checked. Run in the foreground:

- `npx jest test/integration/item-commands test/integration/board-commands src/shared src/server/commands --detectOpenHandles`: 15 suites, 353 tests, all pass, no open handles.
- `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers`: all clean.

| Finding | Status | Evidence |
|---|---|---|
| M1 viewer as assignee | Fixed | `items.ts:171` has `role IN ('owner','member')`. `item.create` tests the viewer in the refused list and the `item.assign` test does not (see L5 below). |
| M2 restore of a removed criterion | Fixed | `resolveCriteria` accepts any uuid unique within the list. The test replays `before.criteria` of the removal event and gets the original list back with its old ids (version 3). A repeated id is still refused at `changes.criteria.1.id`. |
| M3 lone surrogate gives `internal` | Fixed | `/\p{Cs}/u` is added to `trimmedText`, `multilineText` and `trimmedMultilineText`. With the `u` flag a valid pair is one code point, so only a lone surrogate matches. Tests cover three lone-surrogate forms in title, description, criterion text and `blockedReason` on create and update, all `validation_failed` and no number consumed. An emoji is kept. |
| L1 omitted `done` unticks | Fixed | An omitted `done` keeps the state of the same id, else false. Tested, and an explicit `done` still wins. |
| L2 fkey map | Closed as a decision line | Accepted. |
| L4 `column.archive` snap | Fixed | `columns.ts` uses `itemSnap`, with an equality test against the shared helper. |

### Regression check for the `Criterion.done` schema change

`done` is now optional in the shared schema, so the parsed input type may lack it. All stored paths go through `resolveCriteria`, which always writes `done: c.done ?? doneNow.get(id) ?? false`.

- **`item.create`**: an omitted `done` is stored as `false` explicitly, and the `item.created` event `after.criteria` holds the resolved list. Tested: `[{ id, text:'x', done:false }]` read back from the database.
- **`item.update`**: all entries are resolved the same way, and `before` and `after` in the event hold complete `{id,text,done}` objects.
- **`item.toggleCriterion`**: it maps the stored list and sets `done` to a boolean.
- **Other consumers**: nothing else in `src/server`, `src/web` or the shared types parses `Criterion` (only `commands/items.ts`, `definitions.ts` and the shared schemas reference criteria). No code in this working tree can store a criterion without `done`. The database has no shape check on `criteria` (only a type and length check), so the invariant `[{id: uuid, text: string, done: boolean}]` rests on `resolveCriteria` alone. P2-15 and P2-23 can rely on it for rows written by these commands.

### Remaining LOW (no blocker)

- **L5**: the `item.assign` test has no viewer case. Only `item.create` asserts the M1 rule. The same `checkAssignee` code serves both, so this is test-coverage only. Add `U.viewer` to the refused list in the assign test.
- **L6**: in `common.ts`, the new `LONE_SURROGATE` comment and constants were inserted between the `VISIBLE` doc comment and the `VISIBLE` constant, so the "A visible character" comment is now detached. Move `VISIBLE` up or the comment down.
- **L3** (keys past 64 characters at about 320 appends depend on the rebalance job) is unchanged. It is a P2-09 and P2-12 concern and not a defect here.

Verdict: 0 HIGH, 0 MEDIUM, 3 LOW (L3, L5, L6). Approved.
