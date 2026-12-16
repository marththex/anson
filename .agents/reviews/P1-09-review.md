# P1-09 re-review: DB pool, transaction helper, SQL helpers

Verdict: approved (0 HIGH, 0 MEDIUM, 5 LOW).

## Verification run
- `npx jest test/integration/db-tx`: 14/14 pass (new backend-failure test included).
- `npm run verify`: passes in full (lint, typecheck, 184 tests, coverage 98.8% lines, tx.ts 100%, build).
- Throwaway probe (deleted afterwards): 50 concurrent `withTx` on a pool of 5, a third returning error Results, ended at total 5 / idle 5 / waiting 0. Ten throws inside the callback left the pool at 5 / 5 / 0. A backend killed with `pg_terminate_backend` mid-transaction now makes `withTx` reject with "Client has encountered a connection error" and no unhandled error or process crash. The dead client is destroyed (total fell 5 to 4 to 3) and the next `withTx` succeeds. Final waiting count 0. The same holds when the callback returns after the kill without issuing another query.
- `Get-Process postgres` afterwards: 0 processes.

## Previous MEDIUM findings
- MEDIUM-1 (checked-out client error crashed the process): fixed. `withTx` attaches `client.on('error', ...)`, which sets `broken`, right after `connect()` and removes it in `finally` before `release(broken)`. The listener is removed on every path. The new integration test covers it.
- MEDIUM-2 (mapPgError beyond the acceptance criterion): fixed. Only 23505 (`key_taken`), 23503 (`invalid_parent`) and 23514 (`validation_failed`) are mapped. Not-null, 40001 and 40P01 are `internal`. The tests and the decisions.md entry are updated.

## Unchanged checks that still pass
- Nested detection: `AsyncLocalStorage<ReadonlySet<Pool>>`, checked before `pool.connect()`. It is per async context, so concurrent siblings are unaffected, a different pool can nest, and the same pool is rejected.
- No SQL injection through `insertStatement` or `updateStatement`. Table, column and key identifiers go through `quoteIdent`, and every value is a `$n` parameter. `quoteLiteral` is round-trip tested.
- Client release is covered on commit, rollback, a throw, a failing COMMIT, a failing BEGIN and a broken connection.
- `scripts/embedded-pg.ts` still calls `assertInside` in `removeDir`. The `pg-itest-` prefix cannot collide with `pg-test-`.
- No `any`. Named exports only.

## LOW
1. A `Tx` used after its transaction ended would query a released, possibly reused client. There is no guard.
2. `pool.on('error', () => undefined)` discards idle-client errors with no log line.
3. No test that hostile identifiers are quoted by `insertStatement` and `updateStatement`. Schema-qualified names are quoted as one identifier and fail at runtime (safe but undocumented).
4. The new `pg-itest-<pid>` stale-dir cleanup has no test of its own.
5. AGENTS.md line 11 still says `engines.node >=22`, while package.json says `>=22.12`. One test title is garbled ("and other errors to internal to command errors").
