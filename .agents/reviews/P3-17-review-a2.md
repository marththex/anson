# P3-17 review A, round 2

Round 1 findings, now: M1 is fixed. L2, L3 and L4 are accepted as recorded. L1 is carried over.

Run results:
- `npx jest test/integration/undo-run test/integration/undo.int test/integration/reads.int test/integration/proposals.int` plus the undo, activity, queries and pipeline unit tests: 7 suites, 203/203 pass.
- `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers`: clean.
- `docs/design.md` is still fully CRLF (1569 of 1569 lines).
- My probe test files are deleted.

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 3 LOW.

## Check 1: `written`
- **Double insert or missed notification:** `pipeline.ts` starts `inserted` from `run.written` and then appends `insertEvents(run.events)`. `undo.run` returns `events: []`, so nothing is inserted twice. `notifyBoard` receives every id and uses each event's own `boardId`, so the notifications are complete. `markAnsonEvents` only runs for an Anson actor, and Anson cannot call `undo.run`.
- **Actor, trigger, `undo_of`, `command_id`:** the call uses `insertEvents` with `eventActorFields(ctx.actor)`, `ctx.commandId` and `ctx.now`, the same inputs the pipeline uses. `undoing()` is applied before insert, so `undo_of` is set. `insertEvents` keeps its ids-and-counts assertion.
- **All-or-nothing:** events are inserted only when the reversal succeeded, and inside the savepoint. A conflicting event is rolled back to its savepoint. Any conflict returns an error `Result`, so the whole transaction rolls back, including the events already written. The existing conflict tests assert that the last event id is unchanged.
- **`withTx` retry:** `commandId` is created before `withTx` and reused on a retry. The failed attempt leaves nothing behind. Safe.
- **Misuse by a normal command:** nothing in the type or the pipeline stops another command from returning `written`. That would skip the pipeline's own insert, but the command still has to call `insertEvents` itself, which keeps the payload assertions. A fabricated `InsertedEvent` could make `notifyBoard` send a notification for an event that does not exist, or one that names another board. See L5 below.

## Check 2: does `undo.run` match sequential `undo.event`?
For the guards that read the `events` table, yes now. I reran my round-1 probes (start then scope change) and they pass. The remaining differences are the shared `command_id` and `now`, plus the one case below. The paths that group by `command_id` (`undoUnarchived`, carry-over `NET_EFFECT`, `completeRevert`) look at the original event's command, so they are not affected.

### M2 (MEDIUM). After `undo.run` of an Anson cascade archive, "undo the undo events newest first" (the documented way) is refused
Where: `src/server/commands/undo-run.ts` (the loop reverses every undoable event of the run, including the secondary `item.archived` events of children with `extra.viaParentId`), and `docs/design.md` §4.4, the `undo.run` paragraph ("undo the undo events with `undo.event`, newest first").

Probe: a member creates an epic with 2 children. In one Anson run, `item.archive {archiveChildren:true}` writes events 5 (root), 6 and 7 (children). Then:
- `undo.run` succeeds and writes unarchive events 8 (C2), 9 (C1) and 10 (root). The root's unarchive finds no archived children left, so it has no `childCount`.
- `undo.event` on 10 (newest undo first) returns `undo_conflict`: "The item has child items now. Archive them first."
- A user who continues with 9 and then 8 gets C1 and C2 archived again and the epic still active. This is a half-restored board, not "the first change".
- Oldest first (8, 9, 10) would work.

This is the same result as calling `undo.event` newest first on the originals, so the equivalence in check 2 holds. The problem is in the product: REQ-CMD-07#4 ("undo of an undo restores the first change") fails for a run-level undo of a cascade, and the stated procedure is wrong. A single `undo.event` on event 5 would have restored the whole epic as one change (`archiveChildren:true`), which is also what the UI does ("a command is undone through its primary event").

Fix, either of:
1. In `undo.run`, skip the secondary events of a multi-event command whose primary event is also in the run and not yet undone (events with `extra.viaParentId` that belong to the same `command_id` as a root event in the run). Report them in `skippedEvents` with a reason such as `covered_by_parent`. The root's reversal then restores the children with `archiveChildren:true`, and the undo of that one event restores everything.
2. Or document the oldest-first order for cascades in §4.4 and add a test that does it.

Add a test that undoes the run's undo events in the documented order for the cascade case.

## Check 3: the text-sort bug
I searched every `id::text AS id` or `…::text AS …id` in `src`, `scripts` and `test`. Each one was checked for an unqualified `ORDER BY id`, `>` or `<` against the alias. In PostgreSQL, a bare name in `ORDER BY` resolves to the output column first, so `id::text AS id … ORDER BY id` sorts as text.

Real ordering bug, now fixed:
- `src/server/commands/undo-inverse.ts` `readRunEvents` (`EVENT_COLUMNS` has `id::text AS id`; the old `ORDER BY id DESC` sorted as text). It was already in HEAD (P2-12) and was reachable through `undo.run` and `lockUserIdsFrom`: with event ids that cross a digit boundary (99 to 100) the run was reversed out of order. It is now `ORDER BY events.id DESC` with a test across 9, 99 and 999. That would have counted as MEDIUM before the fix; no action is left.

No other instance on a bigint:
- Event ids (bigint) are only read as text in `sse/hub.ts:99` (`EVENT_COLUMNS`) and in `queries.ts:563` (`EVENT_SELECT`), `proposal-conflicts.ts:153`, `undo-inverse.ts:124` (`readRunEventRefs`) and `events.ts:147` (RETURNING). All of their `ORDER BY` and comparisons use the qualified `e.id` (input column, bigint), so they are correct. Likewise `activity.ts` orders by `p.first_id` (bigint) and uses `min(id)` in `HAVING`, where the alias is not visible.
- `proposal-store.ts:70,72` cast `base_event_id::text` and `result_event_ids::text[]` without an alias that shadows a column, and nothing orders by them.
- JS `.sort()` on strings is used only for uuids and names (`providers/service.ts`, `undo-inverse.ts:205`), never for event ids.

Uuid columns with a bare ORDER BY on the text alias (not a bug today, noted for completeness):
- `src/server/auth/users.ts:97` and `:152` (`ORDER BY id` with `id::text AS id`; the first is the `lockUsers` order) and `src/server/api/boards.ts:166` and `:172` (`ORDER BY rank, id`). Lowercase-hex uuid strings sort in the same order as the uuid type under C and under the usual en_US collations (digits before letters, hyphens in fixed positions), so lock order and display order are unchanged. If the database collation were ever set to something unusual, the user lock order could differ from the JS `.sort()` used for providers, but it would still be one consistent order for users. Cheap hardening: write `ORDER BY users.id` there.

## Check 4: docs
- `docs/design.md` §4.1 and §4.4 match the code now: the text says each reversal is written as soon as it is applied, with the call's `command_id`, and it names the same three test shapes. The one claim that is not true in practice is the "undo the undo events newest first" sentence for a cascade (M2).
- design.md is CRLF throughout (1569/1569).

## LOW
- **L1 (carried over):** the activity page query still groups every Anson event of the board for each page (`src/server/domain/activity.ts:97`).
- **L5:** `CommandRun.written` is open to any command. `pipeline.ts` could assert that every `written` event has the board id of the command and that `def.name === 'undo.run'` (or a `writesEvents` flag on the definition), and a unit test could pin it.
- **L6:** the History UI offers Undo only for the lowest-id event of a `command_id`, and every event of one `undo.run` shares a `command_id`, so after the first undo of the undos a user can reach no further event of that run through the item history. This is not new (the merged events already shared a command id) and belongs to the web task, but it should be noted in the web notes next to the run-level undo.
