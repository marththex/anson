# P1-17 review B, round 2 (re-review after fix round 1)

Scope: `src/server/audit/{audit,schemas}.ts` and tests, `test/integration/audit.int.test.ts`, `src/shared/autonomy.ts`, `src/shared/index.ts`, the P1-17 entries in `docs/decisions.md`.

## Verification run (all foreground)

- `npm run verify`: passed (39 suites, 666 tests passed, 2 skipped; lint, typecheck, coverage and build all green; `src/server/audit` 100% lines).
- `npx jest test/integration/audit`: 14 passed. `npx jest --selectProjects integration`: 10 suites, 165 tests passed.
- `npm run check:test-leftovers`: "No test leftovers."
- No postgres process is left running.

## Round 1 findings

- M1 (tier names): fixed. `tier.updated` uses `triage|writer|planner` (design 3.2). The unit test accepts those three and rejects the old names.
- M2 (autonomy action types): fixed. `AUTONOMY_ACTION_TYPES` in `src/shared/autonomy.ts` holds the 20 types of design 8.1 in table order (including `assign`, `comment`, `remember`) and is exported from `src/shared/index.ts`. The audit schema uses `z.enum(AUTONOMY_ACTION_TYPES)`. The unit test compares the list with an independent copy of the design table and rejects the old wrong names. `remember` with `to: 'auto'` is rejected, as design 8.1 requires.
- L1 (Result ignored): fixed, and consistent with AGENTS.md ("throw only for bugs") and with design 4.2 and 4.4. Invalid details, ctx ids or actor are caller bugs, so `writeAudit` throws `AuditError` before any query. The enclosing `withTx` rolls the transaction back and rethrows, so a change cannot commit without its audit row. Tested at both levels: the unit tests check that `AuditError` is thrown and no query is sent, and the integration test (`audit.int.test.ts`, "rolls back the change it records when the audit details are invalid") shows that an earlier insert is rolled back. The error message holds paths and issue codes only, and a test confirms the rejected text is not echoed.
- L2 (ctx versus details): fixed. `boardId` and `targetId` are derived from the details (`AUDIT_TARGET_ID_KEYS`) and a ctx value that disagrees throws. Tested, including the case of a ctx board id on an action with no board in its details.
- L3 (missing actions, system actor): fixed. `user.reset_link_created`, `redact.applied` (actor rule `none`), `anson.paused`, `anson.resumed` were added. The actor rules (`required`, `none`, `system_ok` with `bySystem` that must be true exactly when `actor_id` is null) are enforced and tested, and recorded in `decisions.md`.
- L4 (duplicate setting keys, unbounded arrays): fixed. Keys are unique, and `findFreeTextFields` now also requires a max length on arrays (tested).
- L5 (`Pool` as `Tx`): fixed with a `@ts-expect-error` test, which `npm run typecheck` checks. `AuditRow.targetType` now uses `AuditTargetType`. `NewAudit` is exported for the command pipeline's `audit?` result.

## New checks

- `src/shared` still imports no server code (grep for `server/` in `src/shared` is empty, and lint and typecheck pass). `AUTONOMY_ACTION_TYPES` has a single source of truth for P3-13.
- Enums against the design: board roles, autonomy modes and levels, schedule kinds (design 3.2 `job_schedules`), provider kinds, settings keys `voice|retention`. All match.
- No retro action exists, so anonymous retro items leave no audit trace. Privacy holds: no schema accepts arbitrary strings, and the `redact.applied` details hold a target kind enum, an entity id and a count.

## Findings

### HIGH
None.

### MEDIUM
None.

### LOW

L1. `src/server/audit/schemas.ts:75-83`: `AUDIT_TARGET_ID_KEYS` has no entry for `tier`, `autonomy`, `budget`, `schedule`, `settings` and `instance`, so those rows store `target_id = null`. They are still found by `board_id` and `action`. This is fine for now. If the "What was changed" view later needs a per-target filter, give `tier.updated` and `schedule.updated` a target key.

L2. `src/shared/autonomy.ts` has no test of its own. It is covered through `audit.test.ts`, and design 8.1 says the presets will live in this file, so P3-13 should add a `src/shared/autonomy.test.ts` with them.

## Verdict

0 high, 0 medium, 2 low: approved.
