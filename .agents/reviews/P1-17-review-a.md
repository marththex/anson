# P1-17 review A (re-review after fix round): audit writers with per-action Zod schemas

Scope: `src/server/audit/*`, `src/shared/autonomy.ts` (+ export in `src/shared/index.ts`), `test/integration/audit.int.test.ts`, P1-17 entries in `docs/decisions.md`.

## Verification run (all foreground)
- `npm run verify`: exit 0 (lint, typecheck including the `@ts-expect-error` Pool-is-not-Tx test, 39 suites, 666 passed, coverage, build). `server/audit` coverage 100% lines.
- `npx jest test/integration/audit`: 14 passed.
- `npm run check:test-leftovers`: "No test leftovers."
- No postgres process left running.

## Checks
- Action list vs design: tiers `triage|writer|planner` match design 3.2; the 20 autonomy action types match the design 8.1 table exactly (assign, comment present); `remember` cannot be set to `auto` (refine). Previous gaps closed: `user.reset_link_created`, `redact.applied` (actor none, owner-run), instance setting keys `voice|retention` (design 3.2). Schedule kinds match `job_schedules.kind`.
- Details are ids and counts only: every schema is `strictObject` of uuid, enum, boolean and `int().min(0)`; arrays require a max length (walker flags unbounded ones; settings keys also unique); `findFreeTextFields` flags non-uuid strings, floats, records, unions, unknown, non-strict objects, with negative tests. `bySystem` is a boolean, not text. Parsed output (not raw input) is what is stored. Error messages carry paths and issue codes only (tested).
- Same transaction: insert goes through the caller's `Tx`; `Pool` is rejected at type level. New throw path: `AuditError` is thrown before any query; integration tests prove an earlier change in the same `withTx` is rolled back when the details are invalid (`audit_probe2`), when the insert hits an FK error (`audit_probe`), on a thrown error, and on an `err` Result; commit case verified with the stored row. ctx boardId/targetId derived from details and must match; actor rule (`required`/`none`/`system_ok` with `bySystem`) enforced and unit tested.
- Append-only: `anson_app` UPDATE, UPDATE of details, DELETE and TRUNCATE all fail with 42501; the owner is stopped by the trigger (23001); the row survives. Migration grants unchanged (SELECT, INSERT only).
- Logging: nothing logs details or secrets. No `any` in the audit code or tests (`as never` only in tests).

## Findings (no HIGH, no MEDIUM)

### LOW 1: `anson.paused` / `anson.resumed` go beyond the design (schemas.ts, AUDIT_ACTIONS)
Design 4.1 table lists `anson.pause`/`anson.resume` with an event (`board.ansonPaused`/`Resumed`) and no audit row. The new actions are harmless (ids only, board-scoped) but a later task must either call them or the list carries dead entries. Fix: keep, but have P3-13 either use them or remove them, or note in decisions.md that the design table has no audit for these.

### LOW 2: `'instance'` target type has no id key (schemas.ts AUDIT_TARGET_ID_KEYS)
`redact.applied` uses target `instance` with `entityId` in details, so `audit_log.target_id` is null for it; the redacted entity id is only in `details`. Fix (optional): add a key mapping or use `entityId` as the target id key for that action so it is queryable via `target_id`.
