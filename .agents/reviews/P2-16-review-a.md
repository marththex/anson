# P2-16 review (a): deterministic seed generator and `seed:demo`

Verdict: **not approved** (1 HIGH, 2 MEDIUM, 5 LOW).

## Checks run

| Command | Result |
|---|---|
| `npm run typecheck` | Server and test configs have no error in P2-16 files. The only errors are in `src/web/app/boards.ts:44` and `src/web/features/live/streamFakes.ts:150` (P2-19, mid-edit). `tsc -p tsconfig.test.json` shows only that web error. |
| `npx eslint src/server scripts test` | clean |
| `prettier --check` on the P2-16 files | clean |
| `npx jest src/server test/integration --detectOpenHandles` | 62 suites passed, 1728 tests passed, 2 skipped |
| `npm run check:test-leftovers` | No test leftovers |
| Seed coverage in that run | `demo.ts` 14%, `cli.ts` 57%, `prng.ts` 98%, `scenario.ts` 100% |

Throwaway experiments (temporary `test/integration/zz-p216-*.int.test.ts`, already deleted; the throwaway databases were dropped and no `zz-` file is left):
- Two seed runs of seed 1 and one of seed 2, each on its own cloned DB, compared as id-free dumps.
- Row counts of every table before and after a second run.
- A simulated crash at command 200.
- Seeds 1 to 6 with anchor 2026-12-23.
- The real CLI spawned through `main.ts seed-demo` against a migrated DB.

## Findings

### HIGH-1: the seed creates known-password accounts with no guard, in an image that ships the subcommand

Where:
- `src/server/seed/scenario.ts:9` (`DEMO_PASSWORD = 'demo-password-1'`)
- `src/server/seed/demo.ts:216-244` (`ensureUsers`)
- `src/server/seed/cli.ts:93-124` and `src/server/main.ts:117-120`

Facts:
- `ensureUsers` inserts six human, active users with that fixed password into whatever database `DATABASE_URL` points at. With `--owner-admin`, `demo-alex` is an instance Admin.
- The Dockerfile copies `dist/` and runs `node dist/server/main.js serve` with `NODE_ENV=production`.
  - So `docker exec anson node dist/server/main.js seed-demo --owner-admin` works on a production instance.
  - The CLI checks nothing: not `NODE_ENV`, not existing users, no confirmation. It prints no warning, only "Sign in as demo-alex with password demo-password-1".
- On an instance that is already set up, this adds six login-capable accounts with a published password. With `--owner-admin` that includes an Admin, which is a full takeover from the network.
- On a fresh instance, `humanExists` (`src/server/api/setup.ts:57-60`) turns true after the seed. `needsSetup` becomes false and `POST /api/setup/admin` returns 404 forever.
  - Without `--owner-admin` the instance has no Admin and no way to create one: it is bricked without SQL.
  - With `--owner-admin` it has a known-password Admin.
- The decision entry says "Demo only, never for production data", but nothing enforces it. design 2.4 and REQ-CMD-13 describe a dev/test seed (embedded Postgres, e2e, `SEED_DEMO=1`) and do not allow demo accounts on a real instance.
- A hard-coded demo password in source is not a secrets-rule violation.
  - AGENTS.md forbids real secrets in the repo, and this one is a documented demo credential.
  - `security.yml` runs gitleaks with its default ruleset, and a low-entropy `demo-password-1` is not a gitleaks pattern.
  - It becomes a real problem only through the missing guard.

Fix (any one of the first two, plus the third):
1. Refuse to run when `NODE_ENV === 'production'`, or when `users` holds a human whose username does not start with `demo-`, unless `--force` is given. Print a clear message and exit 1. Test it: the seed refuses on a DB with a non-demo user, and runs on an empty one.
2. Make the password configurable.
   - Add `--password <text>` or `ANSON_DEMO_PASSWORD`, checked with the normal 10 to 128 length rule.
   - Default to a random per-run password, printed once.
   - Fixed `demo-password-1` only when explicitly asked for (`--password demo-password-1`), so the e2e server, which signs in as the owner, passes it on purpose.
3. On a database with no human users and no `--owner-admin`, print a warning that first-run setup will be closed, or refuse without `--owner-admin`. `--owner-admin` should refuse when another Admin already exists.

### MEDIUM-1: same seed does not give identical events (carry-over order uses random UUIDs)

Evidence: two fresh DBs, seed 1, default anchor. Item and sprint dumps are identical (hash `b5d3ca26` both). The event dumps differ in 9 to 11 of 604 events. The first differing event is id 151 (`item.sprintSet`, `extra.carryOver`): one run carries an item with 2 points at entity_version 5, the other a 3-point item at version 6.
- The sets of event types and times are equal. Only the item to event-id assignment inside the same-timestamp `sprint.complete` carry-over differs. Seed 2 differs from seed 1 as it should.
- Cause: `src/server/commands/sprint-lifecycle.ts:36-47` (`loadSprintItems`) returns items in `ORDER BY id` order, which is a random `gen_random_uuid()`. The carry-over loop (`:345`, `for (const item of unfinished)`) emits one event per item in that order. The seed has no way to control this.
- Acceptance: "the same seed gives identical data (items, events, timestamps)". P2-17 ("byte-identical item and event sets, compare a hash") would be flaky.
- Fix: keep `ORDER BY id` for the lock order, then sort the loaded list by `number` before the carry-over loop (and wherever events are emitted in item order, e.g. `sprint-planning.ts:141` and `undo-commands.ts:579`). Add a determinism test: seed twice and compare events ordered by id.
- No other source of nondeterminism was found:
  - No `Math.random`, `Date.now` or `new Date()` in the generator. The only `systemClock` use is the CLI's `--anchor today`.
  - There is no Map or Set iteration into output.
  - Ranks, version counters, times, usernames and all other columns matched across runs.

### MEDIUM-2: a failure midway leaves a half-built board that is reported as "already exists" (exit 0)

Evidence: I made the command pipeline throw at command 200. Result: board `DEMO` with 45 items, 202 events, one completed and one active sprint, and 7 users. The seed threw as it should.
- The rerun returned `created:false`, which the CLI prints as "Board DEMO already exists: nothing to do." with exit 0, with the half data left in place.
- The runtime role cannot delete, so the only recovery is dropping the database or using another key.
- Where:
  - `demo.ts:695-698` (the existence check is only `boards.key`).
  - Users are also written before `board.create`, outside any transaction, and survive a failed run. Two concurrent seeders would hit a unique violation on `username` that nothing handles.
- Fix:
  - Write a completion marker as the last step, for example an `instance_settings` row `demo_seed:<KEY>` holding the seed, anchor and finish time.
  - A board that exists without the marker is an error: "Board X was only partly seeded; use another --board-key or recreate the database", exit 1.
  - A board with the marker is the no-op.
  - Alternatively create the board in a savepoint-free single run and only report success from the marker.
  - Catch the `users` unique violation and re-read.

### LOW-1: no item is blocked at the end

- Evidence: seeds 1, 2, 3 and 6 end with 0 items that have a `blockedReason`. Seeds 4 and 5 end with 1.
- Blockers are set and cleared (10 sets and 10 clears for seed 1, in sprints 2 to 6), so the "a few blocked" events criterion is met.
- But `blocks` links exist only between unstarted To Do items (`demo.ts:655-660`), and `close()` clears blockers (`:622-625`). The demo has no standing blocker in the active sprint, so blocker views, a standup digest and risk cases have nothing to show.
- Fix: make one In Progress item of the active sprint blocked on the last day, never cleared, and add one `blocks` link from an open sprint item.

### LOW-2: the default and `--anchor today` do not look current in dev; `dev.ts` still ignores the seed

- `scripts/dev.ts:56-57` still prints "SEED_DEMO=1 is ignored: not available until P2-16". design 2.2/§2.4 says `npm run dev` supports `SEED_DEMO=1`.
- The file is not in P2-16's list, so it can follow in the next task or be wired now. Suggested wiring: `SEED_DEMO=1` runs `seed-demo --anchor today --owner-admin` against the dev DB (only when the DB has no humans), and tests and e2e pass a fixed anchor.
- With the fixed default 2026-03-09, today (2026-12-23) shows an active sprint ending 2026-03-13, nine months overdue.
- With `--anchor today`, the clock ends on the Monday of the anchor's week at 12:00 UTC. When run on a Monday morning, those events are dated after the real `now`. Cap `nowMs` at the real clock, or use `min(nowMs, now)`.

### LOW-3: `--owner-admin` is ignored when `demo-alex` already exists

- In `demo.ts:221-243` the role of an existing user is only read, never promoted.
- Evidence: seed 1 without the flag, then seed 2 with `--owner-admin` on another key, leaves `demo-alex` as `user` and prints nothing.
- Fix: warn, or promote through the existing user-update path.

### LOW-4: no regression tests for the generator itself yet

- The unit tests cover `prng`, `scenario` and the arg parser. The real run (`demo.ts`, 14% coverage) is covered only through `main-entry` (not-migrated refusal and `--help`).
- That is by plan (P2-17), but nothing guards determinism, idempotency or the shape today. The two findings above would have been caught by a small integration test.
- The `main-entry.int.test.ts` change is legitimate: it asserts that `--help` exits 0 and names `--board-key`, and that an unmigrated DB exits 1 with a "migrate" hint instead of "not implemented". It passed.

### LOW-5: first-run race on users

- `ensureUsers` does select-then-insert per user (`demo.ts:221-240`). Two concurrent seeders can both miss the row and one fails on the unique index. Handle `23505` by re-selecting. This goes together with MEDIUM-2.

## Verified without findings

- **Writes:** every board row is written through `executeCommand` with a fake clock: `board.create`, `member.add`, `item.*`, `sprint.*`, `comment.add`. Users are inserted by SQL, as `setup.ts:138` and `invites.ts:276` do (no `createUser` helper exists). No `Math.random`, `Date.now` or new Date in the generator.
- **Allow-list entry:** `registry.test.ts` adds only `src/server/seed/demo.ts` to `executeCommand`, with a comment and a decision entry. It is narrow and explicit. The CLI and `main.ts` go through `seedDemo`.
- **Idempotency:** a second run on the same key wrote nothing. Row counts of all 17 tables were identical before and after: events 604, items 96, users 7, comments 12, links 7, sprint_commitments 80, audit_log 6.
- **Scenario shape (seed 1, default anchor):**
  - 6 human members (one Owner) plus Anson.
  - 5 completed sprints with committed/completed values (22/25, 30.5/24, 34/32, 35.5/30, 26.5/19.5 points; 12 to 15 committed items each).
  - 1 active sprint started 2026-03-02, ending 2026-03-13, with fake "now" at 2026-03-09 12:00 (working day 6 of 10), plus a planned sprint 7.
  - 6 epics, 34 stories, 19 bugs, 31 tasks, 6 spikes; 22 unstarted backlog items.
  - Carry-over (3 or 4 items per sprint, `extra.carryOver`), 89 `item.sprintSet` events (scope changes), re-estimates, comments, ticked criteria, and 7 links (4 blocks, 3 relates; the `duplicates` link was refused or not created).
  - Last event 2026-03-09 10:13, not in the future of the fake now.
- **Pre-done rule and sprint guards:** `sprint.start` and `sprint.complete` succeeded for all 6 sprints, and review to done moves are made by someone other than the assignee.
- **CLI (real spawn):**
  - `--help` exits 0.
  - Missing value, an unknown option, a bad anchor (`nonsense`, `2026-02-30`) and a bad board key each exit 1 with a plain message.
  - A second run says "already exists" with exit 0.
  - `--anchor today --seed hello` seeds with anchor 2026-12-23.
  - A second board key reuses the six users.
  - The PRNG: whole-number seeds are used as is, other text is FNV-1a hashed; "1" and 1 agree; negative and huge numbers are handled.

---

# Round 2

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW). I changed no source files. My temporary `test/integration/zz-p216-r2-tmp.int.test.ts` is deleted and its databases dropped.

## Checks run

| Command | Result |
|---|---|
| `npx jest src/server test/integration --detectOpenHandles` | 63 suites passed, 1736 tests passed, 2 skipped (includes the new `seed-demo.int.test.ts`) |
| `npx eslint src/server scripts test` | clean |
| `npm run typecheck` | fails only in `src/web` (`boardContext.tsx:52`, `router.tsx:56`, `Shell.tsx:13`; P2-20 mid-edit). `tsc -p tsconfig.server.json` is clean, and `tsc -p tsconfig.test.json` has no non-web error. |
| `npm run check:test-leftovers` | No test leftovers |

## Round-1 findings, re-verified

- **HIGH-1 (guards): fixed.** `demo.ts` `checkSafety`, `cli.ts`. Probed through a real spawn of `main.ts seed-demo`:
  - `NODE_ENV=production` without `--force` exits 1 ("Refusing ... NODE_ENV is production").
  - An empty instance without `--owner-admin` exits 1 ("no Admin yet"). `--force` does not override it.
  - A weak `--password` exits 1.
  - A real active user (non-`demo-` username) refuses without `--force`. `--owner-admin` is refused when a real Admin exists; `--force` goes ahead with a warning. The integration test covers these.
  - Nothing is written before the checks. The refused PROD board does not exist.
  - Password handling: with no `--password` and no `ANSON_DEMO_PASSWORD`, a random 15-byte base64url password is generated. With `LOG_LEVEL=debug`, the spawned run's combined stdout and stderr contains it exactly once (the single "shown once" line). All 6 new hashes verify against it. It is not in `audit_log`. A second board key says the users already exist and keep their earlier password.
  - The fixed `demo-password-1` is no longer a default. It appears only in `scripts/dev.ts` (`DEV_DEMO_PASSWORD`) and in the tests.
- **MEDIUM-1 (event order): fixed.** I seeded two fresh DBs with the same seed and compared events in event-id order, UUIDs replaced by first-appearance ordinals, payloads included. The hashes are identical for seed 1/2026-03-09 (`f2a4baa5ba8f`), seed 7/2026-12-23 (`7324c8dc5483`) and seed `abc`/2027-06-15 (`6c1dbc932d3c`). A different seed differs (test). The new integration test also compares two DBs and two board keys.
- **Regression check of the four command files.**
  - `compareByNumber` (`items.ts`) only reorders lists after `loadItems`, which still locks `ORDER BY i.id FOR NO KEY UPDATE`. In `loadSprintItems`, `loadFamily` and `undoSprintCreated`, the ids are fetched and locked in id order first and sorted afterwards.
  - `column.archive` still moves rows in one `UPDATE`; only the event order after `RETURNING` changed (it now returns `number`).
  - Event payloads and anchors are unchanged. Only the emission order differs.
  - The existing undo, archive, column and sprint-lifecycle suites pass in the run above.
- **MEDIUM-2 and LOW-5 (marker): fixed.**
  - I crashed the pipeline at command 200. The marker count is 0 and the rerun fails with "exists but an earlier seed run did not finish ... Use another --board-key" (exit 1, not a silent no-op). Another key seeds fine.
  - A complete run writes `demo_seed:DEMO` = `{"seed":"1","anchor":"2026-03-09","commands":588}`.
  - The marker fits `instance_settings` (key under 100 characters, jsonb value) and the runtime role has `select, insert, update` on that table (`0001_init.sql:211`); the run went through the `anson_app` pool.
  - Users use `ON CONFLICT DO NOTHING` and are re-read (the integration test seeds two boards at once on one DB).
- **LOW-1 (blocker): fixed.** `standingBlocker` and the `blocks` link from an open sprint item. The integration test asserts both.
- **LOW-2 (dev and clock cap): fixed.**
  - `scripts/dev.ts` runs `seed-demo --anchor today --owner-admin --if-empty --password demo-password-1`, only under `SEED_DEMO=1`, after the migrations. `--if-empty` makes a later start skip once any human exists.
  - It uses `src/server/main.ts` with tsx, and `scripts/` and `src` are not copied into the runtime Docker image, so it cannot run in a production path. `buildServerEnv` copies the environment, but `NODE_ENV` is in the strip list (`dev-support.ts:40`), so the dev seed never sees production mode.
  - Cap probe: anchor Monday 2026-12-21 with cap Monday 03:00 gives 0 events after the cap (max event is the previous Friday).
- **LOW-3 (`--owner-admin` on an existing demo-alex): fixed.** `ensureUsers` now promotes an existing demo-alex, behind `checkSafety`.

## New findings

### LOW-R2-1: the safety check identifies demo users by the `demo-` prefix only

- Where: `src/server/seed/demo.ts` `isDemoUser` (`username.startsWith('demo-')`), used by `checkSafety`.
- Scenario (probed): a real Admin named `demo-manager` on the instance. `seedDemo` without `--force` ran and created the board. A real user invited as `demo-alex` would also be adopted as the seed's Owner (and promoted with `--owner-admin`).
- Fix: compare against the exact six names in `DEMO_PEOPLE`, not a prefix.

### LOW-R2-2: new tests do not cover the CLI paths and the crash marker end to end

- `seed-demo.int.test.ts` covers determinism, the no-op, the guards and the marker (by deleting it), but not:
  - a real mid-run failure,
  - the random-password print or the `cap`,
  - `--owner-admin` promotion of an existing demo-alex.
- Also, `--password` on the command line is visible in the process list. `ANSON_DEMO_PASSWORD` avoids that; this is acceptable for dev, and `--help` could say so.
- Neither blocks approval.
