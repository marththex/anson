# Review A: seed-flake (advisory lock around `seedDemo`)

Verdict: **approve**. 0 HIGH, 0 MEDIUM, 6 LOW.

## Test results (all run here)

| Check | Result |
| --- | --- |
| `npx jest test/integration/seed-demo test/integration/seed-concurrent test/integration/seed` | 5 suites, 21 tests, all pass (12.7 s) |
| 10 x `npx jest test/integration/seed-demo test/integration/migration-0005` | 10/10 pass, 95 tests each, 0 failures |
| `eslint` on `demo.ts` and `seed-concurrent.int.test.ts` | clean |
| `prettier --check` on the same two files | clean |
| `npm run typecheck` (server, web, test) | clean |
| New test against pre-fix code (see item 4) | all 3 tests fail on behaviour, 3 of 3 runs |

## 1. Root cause

The diagnosis is right. `ensureUsers` inserts the six users with `ON CONFLICT DO NOTHING`, commits them, and only the last step of `seedDemoLocked` writes `demo_seed:<KEY>`. `checkSafety` treats a demo-named user as demo only when `seededBefore` is true, meaning some marker already exists. Run B therefore saw A's users with no marker and refused with `forbidden`.

The lock covers the whole of `seedDemoLocked`, from the `boardExists` check to the marker insert, so every interleaving is closed as long as both runs go through `seedDemo`. `seedDemo` is the only entry point; the CLI and the tests all call it.

- **Same key.** B waits. When it gets the lock it finds the board and the marker and returns `skipped: 'exists'`. Pre-fix, B got `invalid_state` ("being seeded by another run") or the `[1,0]` split shown in item 4.
- **Different keys.** B waits, then sees A's users and A's marker. `seededBefore` is true, so B adopts the users and `usersCreated` is 0. The new test asserts `[0, 6]`.
- **CLI (`seed:demo`, `main.js seed-demo`).** `cli.ts` calls `seedDemo(pool, ...)` once, on a fresh `createPool(url)` (max 10). `--force`, `--owner-admin`, `--if-empty` and production are all evaluated inside `seedDemoLocked`, after the lock, so nothing is checked before it is held.
- **dev.ts with `--if-empty`.** The seed child runs to completion before `serve` and Vite start. A manual `seed:demo` running at the same time now makes the second run wait, then return `skipped: 'has_users'` (or adopt the users, if it was a different key without `--if-empty`).
- **e2e seeded server.** `e2e-server.ts` spawns the seed as a child and awaits it before spawning the server, so it has no concurrency. The lock is harmless there.

Gaps the lock does not close. They were there before, they are outside the stated bug, and none is a regression:

- The `/api/setup` path (a real admin created while a seed runs against a live server) takes its own `hashtext('anson:setup-admin')` lock and never takes the seed lock.
- If run A fails half way, it leaves users but no marker. A later run with a different key then refuses those users as real. This is documented P2-16 behaviour.

## 2. Advisory lock design

- **Pool use.** The design costs one extra connection per `seedDemo` call.
  - The CLI uses `createPool` (max 10) and makes a single call, so it has plenty of headroom.
  - The e2e path spawns the CLI, so it gets the same pool.
  - Tests use pools of 2 to 8. Seed-demo's `max: 2` case passes.
- **Pool starvation (LOW-1).** If N or more `seedDemo` calls run at once on one pool with max N, every connection is held by a lock holder or waiter, and the holder cannot get the second connection it needs.
  - I reproduced it in a scratch copy outside the repo. With `max: 2` and two concurrent in-process calls, one run died after about 10 s with `timeout exceeded when trying to connect`, which is the pool's `connectionTimeoutMillis`.
  - It ends in an error rather than hanging forever, so it is not a deadlock inside Postgres. It needs more concurrent in-process calls than pool connections. No production caller does this, and the tests stay under it (the largest case is 2 concurrent on max 8).
  - The seed's own transactions hold no lock that a waiter needs, so there is no lock cycle in the database.
- **Error or kill mid-seed.** The lock is `pg_advisory_xact_lock`, so it is released when the transaction ends or the session drops.
  - On a throw, the `finally` runs `ROLLBACK` and releases the connection.
  - On `kill -9` or a network drop, the server ends the session and the lock goes with it. I did not run a kill test; this follows from how Postgres treats session end.
  - Waiters have no `lock_timeout`, so a hung seed blocks the next one indefinitely (LOW-3).
- **Transaction-level vs session-level vs a settings-row lock.**
  - The transaction-level lock is the better of the three. It cannot leak onto a pooled connection if an unlock is missed, which a session-level `pg_advisory_lock` could.
  - A row lock on `instance_settings` would need a row to exist. The app role cannot DELETE, and a row lock would pull the seed into the AGENTS.md lock-order rules.
- **Key collisions.**
  - `grep pg_advisory` finds migrate (727274), roles (727275), setup (`hashtext('anson:setup-admin')`, an int4) and this seed.
  - 7 265 780 001 is above the int4 maximum of 2 147 483 647, so it cannot equal a `hashtext` result. It differs from 727274 and 727275 as well. No collision.
- **`idle_in_transaction_session_timeout`.** Nothing in `src`, `scripts`, `test`, `migrations` or the Docker files sets it, and the Postgres default is 0.
  - A managed Postgres that sets it would kill the idle lock connection mid-seed. The lock would then vanish silently and the window would reopen. The final `ROLLBACK` is already wrapped in `.catch`, so the run would not crash (LOW-2).

## 3. AGENTS.md lock order

"Step 0" is a fair label but it is not in AGENTS.md. The comment in `demo.ts` says it "sits at step 0 of the AGENTS.md lock order", and a reader will not find that.

The lock does fit the documented order. It is not a row lock and it is taken on its own connection. The holder takes no board or user lock on that connection, and every other connection takes only the board, user and dependent locks in the documented order. Waiters hold nothing else, so no cycle is possible.

Suggested addition to AGENTS.md, right after the Lock order bullet:

> - Advisory locks (`pg_advisory_lock` keys share one bigint space): migrations 727274, roles 727275, demo seed `SEED_LOCK_KEY` 7265780001; setup uses `hashtext('anson:setup-admin')`, which is int4 and cannot collide with the others. Take one only on a connection that holds no other lock; the demo seed holds its lock on a dedicated idle connection while its writes use other pool connections, so a seed needs a pool of at least 2 connections. Never take an advisory lock inside a transaction that holds a board or user lock. Pick new keys above 2147483647.

Also reword the `demo.ts` comment to "outside the row-lock order of AGENTS.md" instead of "step 0".

## 4. Tests

- **Race coverage.**
  - Test 2 polls the owner connection for the first human user (a 2 ms poll) and then starts run B. That is the exact window of the bug, and it is deterministic: it does not depend on timing.
  - Test 1 holds the advisory lock itself, proves run A has not started, releases it, then runs two seeds and asserts `[0, 6]` users created.
  - Test 3 covers the same-key case.
- **Fails without the fix?** Yes, on behaviour and not only on import. I extracted HEAD with `git archive` to a scratch directory (nothing in the repo was touched), put the pre-fix `demo.ts` in it, defined `SEED_LOCK_KEY` locally, and ran the new test file 3 times. All three tests failed every time:
  - Test 1: a board already existed after the 300 ms hold (expected 0, got 1).
  - Test 2: `second.ok && created` was false.
  - Test 3: the `[created, skipped]` result was `[1, 0]` where `[1, 1]` was expected (B failed instead of reporting that the board exists).

  So this is stronger evidence than the import failure. No further proof is needed.
- **Weaknesses (LOW-4).**
  - Test 1 uses `sleep(300)` for its negative check. It cannot fail spuriously, but it can pass vacuously on a slow machine. A deterministic version polls `pg_locks` for an ungranted advisory lock (`locktype = 'advisory' AND NOT granted`) before asserting.
  - If the assertion in test 1 throws, `first` is left running while `afterEach` drops the database. That shows up as noisy cascade errors, as the pre-fix run showed.
  - The comment in `seed-demo.int.test.ts` ("two boards at once ... the users race") is stale. That test now runs the seeds one after the other. It still passes and still checks the adoption path.

## 5. Regressions

None found. The guard logic is unchanged; the change is a wrapper. The seed.int tests (real user `demo-manager`, demo-alex without a marker, promotion with `--owner-admin`), seed-cli, seed-failure and seed-demo (production, `--force` at max 2) all pass, as do 10 of 10 repeated runs.

## Findings

HIGH: none. MEDIUM: none.

- **LOW-1.** Pool starvation with N or more concurrent in-process `seedDemo` calls on a pool of max N. Verified: it fails after 10 s with a connect timeout. No caller does this. Document the pool need, or take the lock from its own `pg.Client`.
- **LOW-2.** The lock lives only as long as an idle transaction. A server-side `idle_in_transaction_session_timeout` (a managed Postgres can set one) would drop the lock silently. Nothing sets it here.
- **LOW-3.** `pg_advisory_xact_lock` waits forever, and a failed `ROLLBACK` followed by `release()` returns the client to the pool. Consider `SET LOCAL lock_timeout`, and call `release(true)` when `ROLLBACK` fails.
- **LOW-4.** Test 1 uses a 300 ms sleep for its negative check, `first` is dangling if the assertion throws, and there is a stale "(the users race)" comment in `seed-demo.int.test.ts`.
- **LOW-5.** The "step 0" wording in the `demo.ts` comment and the notes has no counterpart in AGENTS.md. See item 3 for the line to add.
- **LOW-6.** The decision is only in `.agents/notes/seed-flake-decisions.md`. AGENTS.md says decisions go in `docs/decisions.md`; the orchestrator should copy the three entries there. Its P2-16 claim "two seeders at once share them" is still true but is now enforced by the lock.
