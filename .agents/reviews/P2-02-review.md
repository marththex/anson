# P2-02 review: shared command schemas and pure domain rules

Verdict: approved (0 high, 0 medium, 4 low).

## Verification run
- `npm test -- src/shared/commands src/server/domain`: 2 suites, 90 tests pass, 0 snapshots.
- `npx eslint src/shared src/server/domain`: clean.
- `npx prettier --check src/shared src/server/domain`: clean.
- `npx tsc -p tsconfig.server.json --noEmit`: clean.
- `src/shared` imports no server code (grep found none). Integration tests were not run, as instructed.

## Coverage against design 4.3
Every Phase 2 command named in the P2-02 acceptance has a strict schema. Each schema uses the design's field names and optionality: item.create/update/toggleCriterion/assign/move/rank/setSprint/archive/unarchive/link/unlink, comment.add/edit/archive, sprint.create/update/start/complete/setCapacity, board.create/update/archive/restore, column.create/update/reorder/archive and member.add/setRole/remove.
- Common shapes match design 4.3 exactly (Id, Ver, Points scale, Criterion with `done` default false, Label regex, ItemType, Priority, ItemRef).
- Design bounds match: title 1-200, description 20,000, labels 10, criteria 30 of 300 characters, comment body 1-5000, goal 300.
- Board key pattern `^[A-Z][A-Z0-9]{1,5}$` matches design 3.2 and REQ-BRD-01. Sprint lengths 7/14/21/28 match REQ-BRD-01.
- Unknown keys report `fields[].path` at the key (`changes.bar`, `columns.0.color`, `criteria.0.zzz`), and tests cover this.
- Capacity: `daysOff` in 0.5 steps fits `numeric(4,1)`. `focusFactor` 0.1-1 with two decimals fits `numeric(3,2)`, and `validateDaysOff` enforces the per-sprint bound.
- Domain rules are pure, with no I/O and no clock (dates are passed in). They return Result errors with existing codes only. The parent matrix, blocked computation, symmetric relates/duplicates, directed blocks with transitive cycle detection, WIP, status-group retention, sprint overlap (inclusive) and dates, completed-sprint notes-only, and capacity arithmetic all match REQ-ITM-01/04/09, REQ-BRD-05, REQ-SPR-01..05. The tests check behavior and edges (DST, float drift, diamonds and loops in the graph).

## Coder-chosen bounds where the design is silent
- Neither the design nor the requirements specify these, and none contradicts them: board and sprint name 1-100, column name 1-60, WIP 1-999, `staleDays` 1-365, `blockedReason` ≤500, board columns 2-20, notes ≤20,000, `position` 0-1000, `daysOff` ≤31. All are recorded in decisions.md.
- ISO weekdays 1-7 match design 3.2 (`working_days` "ISO 1 to 7").
- The design has no control-character rule for any field, so nothing is missing there.

## Findings
No high or medium findings.

### LOW
1. `src/shared/commands/boards.ts:6` — `AUTONOMY_MODES` should live in `src/shared/autonomy.ts` beside `AUTONOMY_ACTION_TYPES`. The values match design 3.2 and REQ-AUTO (`'autopilot'`, `'supervised'`). It is also needed by Phase 3 `autonomy.setMode`. `src/server/audit/schemas.ts:14` already hand-writes `z.enum(['autopilot','supervised'])`, so the list is duplicated. Fix: move the constant to `autonomy.ts`, import it in `boards.ts`, and use it in `audit/schemas.ts`. The `export *` chain in `shared/index.ts` already covers it.
2. `src/shared/commands/items.ts:61` — `itemRankInput.position` is `Position`, which accepts `{}`. `item.rank` with neither anchor has no meaning, because the design's ranking-last/first semantics belong to `item.create` and `item.move` when `position` is absent. P2-09 would otherwise have to guess. Fix: for `item.rank`, require exactly one of `afterItemId` and `beforeItemId` (a stricter `RankPosition`), and add a test. Alternatively, document in decisions.md what `{}` means. The existing test only covers a missing `position`.
3. `src/shared/commands/items.ts:44` and `src/server/domain/rules.ts:52-58` — `blockedReason` is stored untrimmed, but `isBlocked` treats a whitespace-only reason as not blocked. REQ-ITM-09 says "non-empty". If P2-15 or SQL computes blocked as `blocked_reason <> ''`, the two will disagree on `"  "`. Fix: trim or normalize `blockedReason` in the schema (map blank to null), or document that the SQL must use `btrim`.
4. Design 4.3 also lists Phase 2 commands with no schema yet: `undo.event`, `undo.run` (P2-12) and `rank.rebalance` (system, P2-09). They are outside the P2-02 acceptance list (item, comment, sprint, board, column, member inputs), so each of those tasks must add its own. Test gaps worth adding when convenient: board `columns` min 2 and max 20, WIP 999 and 1000, `blockedReason` 500 and 501, and name length bounds. These are the coder's own bounds and are currently untested.
