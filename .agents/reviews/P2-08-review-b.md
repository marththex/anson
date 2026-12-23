# P2-08 review B (item commands)

Verified by running: `npx jest test/integration/item-commands src/server/commands src/server/domain src/shared --detectOpenHandles` (16 suites, 326 tests pass); `npm run verify` (exit 0, 75 suites, 1782 pass, 2 skipped, 96.55% lines, build OK); `npm run check:test-leftovers` (clean). No source modified, no processes left.

## Verdict: 0 high, 1 medium, 4 low

## Medium

**M1. `item.created` has no `payload.before` (acceptance criterion 3 read literally).**
`src/server/commands/items.ts:405-414` writes `payload: { after, snap }`. AC: "Every item event stores `payload.before`, `payload.after` and `payload.snap`". Design 4.4's event shape is `{before, after, snap?, extra?}`. Undo of a create does not need `before` (it archives), so nothing breaks today. But an activity feed, a metrics reader or the generic undo code that does `Object.keys(payload.before)` on any item event would crash on this one. Neither the test (`item-commands.int.test.ts:~315-345`) nor the decisions entry covers a missing `before`. Existing `board.created` and `board.columnCreated` also omit it, but those are not item events and not covered by this AC.
Fix: add `before: {}` to the `item.created` payload, and assert `ev.payload.before` equals `{}` in the create test. (Or relax the AC wording in the decisions file. The one-line code fix is cheaper.)

## Low

**L1. Detached doc comment, `src/shared/commands/common.ts:12-17`.** The `/** A visible character ... */` comment for `VISIBLE` now sits above the new `LONE_SURROGATE` and `WELL_FORMED` constants, so it describes the wrong declaration. Move it down to directly above `const VISIBLE`.

**L2. Stale and contradictory doc comment, `src/server/commands/items.ts:462-470`.** It says "an entry with an id keeps that criterion (the id must belong to the item)", then says an id the item once had is accepted. The code accepts any unique uuid (`resolveCriteria`, lines 189-214). The line is also over 100 columns, since Prettier does not wrap comments. Reword it to: "an entry with an id keeps that criterion, or restores a removed one with its old id (any unique uuid)".

**L3. Missing race tests.** Lock order is correct by construction: board lock first, then `lockUsers` of actor and assignee in id order, then items in id order. Only a deactivation holding the user row is tested (`item-commands.int.test.ts:1501`). Add (a) `item.assign` racing `member.remove` of the assignee, started together with `Promise.all`: afterwards either the assignment succeeded and the member is then removed, or the assign got `validation_failed`, never an assignee without membership; (b) `item.update` racing `item.toggleCriterion` from the same version: exactly one wins, the other gets `version_conflict`. (`item.archive` does not exist yet, so update-vs-archive belongs in P2-10.)

**L4. "20,000 chars" is counted in UTF-16 units.** `multilineText(20000)` uses `z.string().max()`, so an emoji counts 2 while PostgreSQL `char_length` counts 1. The command is stricter than the DB, which is safe, but a description with many emoji is refused earlier than REQ-ITM-02.1 suggests. This is the same for titles and criteria. Accept it and note it in decisions.md, or count code points.

## Requirements coverage (found in code and tests)

| REQ | Code | Tests |
| --- | --- | --- |
| ITM-01.1/.4 parents (Epic none; Story/Bug/Spike -> Epic; Task -> Story/Bug/Spike/Epic; no cycles possible; self refused; archived parent `invalid_parent`; other board `not_found`) | `validateParent` plus `items.ts` create 331-337, update 518-525 | create 512, update 1012, 1046 |
| ITM-01.2/.3 counter in the same transaction, keys never reused | create 346-353 | 346, 360 (parallel), 733 (rollback restores counter) |
| ITM-02.1 title 1-200, description 20,000 raw | `shared/commands/items.ts`, DB checks | 478, 1109 |
| ITM-02.2/.3 points scale, priority | `Points`, `Priority` | 628, 1129 |
| ITM-02.4 labels max 10, pattern | `Labels`, `dedupe` | 628, 994 |
| ITM-02.5 assignee | `checkAssignee` | 600, 1367, 1398, 1501 |
| ITM-03 criteria <=30, text <=300, add, edit, reorder, tick, remove, stable ids; toggle event has the id | `resolveCriteria`, `itemToggleCriterion` | 914, 970, 1196, 1531, 1560 |
| ITM-09 blockedReason trimmed, blank refused, null clears, stored value agrees with `isBlocked` and the DB check | `trimmedMultilineText`; JS `trim` is a superset of the DB `btrim(' \t\r\n')` | 1078 |
| CMD-04 version check, +1, no `boards.version` | `versionOf`, `touch` | 766, 827, 856 |
| P2-06 carry-over: control characters and NUL give `validation_failed` | `multilineText`, `nonBlankText`, `trimmedText` | `commands.test.ts`, 1109 |

## Undo readiness (design 4.4, P2-12)
- `item.created`: `after` has all fields, `snap` is present, `entity_version` 1, `undoable`. Undo is `item.archive` with the current version. OK (see M1 for `before`).
- `item.updated`: `before` and `after` hold only the changed fields, with full text, the full criteria list (ids, text, done), labels, `parentId`, points and `blockedReason`. An undo can replay `before` through `item.update`. Omitted `done` keeps the current state and unknown ids are accepted, so removed criteria come back with their old ids. The "skip when the current value no longer equals `after`" rule needs a comparison of criteria lists. `criteriaKey` is private to `items.ts`, so P2-12 should export or reuse it.
- `item.criterionToggled`: `before.done`, `after.done`, `extra.criterionId`. Undo is `item.toggleCriterion {criterionId, done: before.done}`. OK.
- `item.assigned`: `before.assigneeId` and `after.assigneeId`, including null in either. Undo is `item.assign`. Caveat for P2-12: restoring a former assignee who has left the board, been deactivated or become a Viewer returns `validation_failed` on `assigneeId`. P2-12 must map it to an undo conflict rather than `internal`. Likewise, restoring `parentId` to a parent that has since been archived returns `invalid_parent`.
- No-op requests write no event and do not bump the version, so there is nothing to undo twice.

## Autonomy action types (design 4.3)
All match: create = `draft_story` or `create_task`, plus `change_scope_active` for an active sprint; update = `edit_text`, `edit_fields`, and `change_scope_active` only when points change and the item's sprint is active; toggle = `edit_fields`; assign = `assign` or `reassign_in_progress` (assignee set and group in_progress or review). The unit tests in `items.test.ts` cover every branch. The resolver is not wired into the pipeline until Phase 3, so no integration test is possible yet.

## Concurrency and security
- The board lock serializes every command of a board. Parallel creates give distinct numbers and ranks (tested). Items are locked `FOR NO KEY UPDATE` in id order. The sprint is locked before items on create, as in design 4.2. Assignee rows are locked through `lockUserIds` ('share', ascending id) after the board lock. This matches AGENTS.md.
- Cross-board item, parent, column, sprint, position and criterion ids all give `not_found`, scoped by `board_id` in SQL. Assignee faults all give the same `validation_failed` on `assigneeId`, so an answer does not reveal which ids are users. `scrubError` removes constraint names. Viewer and system get `forbidden`, non-members `not_found`. Anson is allowed and recorded, and `last_anson_event_id` is set (tested).
- The shared schema changes are safe for the other consumers: sprints use `multilineText`, which tests pass, and nothing under `src/web` imports `Criterion`. `Criterion.done` optional typechecks everywhere (verify passed).

## Re-review

- M1 fixed: `item.created` now has `before: {}` (`items.ts:407`), and the create test asserts it (`item-commands.int.test.ts:322`).
- L1 fixed: the `VISIBLE` doc comment sits directly above `VISIBLE` again (`common.ts:15-16`).
- L2 fixed in substance: the `itemUpdate` doc comment no longer contradicts the code. One comment line (`items.ts` "`labels` are de-duplicated. `parentId` is checked ...") is still over 100 columns. Prettier does not wrap comments, so it is cosmetic only.
- L4 resolved: decisions.md records that UTF-16 length limits are stricter than the DB character count.
- L3 still open (race tests for assign vs `member.remove` and update vs toggle). LOW; the board lock makes the order safe by construction.
- `npm run verify`: exit 0, 75 suites, 1782 passed, 2 skipped, 96.55% lines, build OK. `npm run check:test-leftovers`: clean.

Verdict: 0 high, 0 medium, 2 low (L3, the long comment line). Approved.
