# P2-17 review (a): seed integration tests

Verdict: **approved** (0 HIGH, 0 MEDIUM, 4 LOW). No source file was changed by this review (one temporary mutation of `src/server/commands/items.ts`, reverted; `git status` shows it clean).

## Checks run

| Command | Result |
|---|---|
| `npx jest test/integration/seed --detectOpenHandles` (run twice) | 4 suites, 17 tests passed both times (about 30 s each); no open-handle report |
| `npx jest src/server/seed` | 3 suites, 21 tests passed |
| `npx eslint src/server/seed test` | clean |
| `npx prettier --check` on the P2-17 files, `src/server/seed`, `docs/decisions.md` | clean |
| `npx tsc -p tsconfig.server.json --noEmit` | clean |
| `npx tsc -p tsconfig.test.json --noEmit` | no error outside `src/web` |
| `npm run check:test-leftovers` | No test leftovers |

## Acceptance coverage

| Line | Where | Verdict |
|---|---|---|
| `seedDemo(db, opts)` reusable | `test/support/seed.ts` (defaults seed 1, `DEMO`, known password, owner admin; throws on refusal) plus `runSeedCli` | met |
| One board `DEMO`, 5 completed sprints with committed/completed values, 1 active, 6 members | `seed.int.test.ts:28-60` | met (real DB assertions) |
| No event timestamps after the fake now | `seed.int.test.ts:62-74` (events and item timestamps) | met |
| Events and counters match items, no orphan or cross-board rows | `seed.int.test.ts:76-132` (max number = count, `next_item_number`, `next_sprint_number`, FK-style orphan query for items and sprints, one `item.created` per item, max event version = row version, stray rows per table) | met |
| Same seed byte-identical, different seed differs, second run changes nothing | `seed-demo.int.test.ts` (P2-16 file, still the home of these tests): id-masked dumps of items and events by event id, three boards on two DBs; seed 2 differs; row counts equal after a rerun | met. The tests live in the P2-16 file, not `seed.int.test.ts` (`seed.int.test.ts:9-11` says so). Strings are compared, not a hash, which is stricter |
| Carry-over: exact `DEMO_PEOPLE` names, real `demo-manager` trips the guard | `seed.int.test.ts:151-164`, `demo.ts:744-746` | met |
| Carry-over: real mid-run failure, no marker, rerun exits 1 | `seed-failure.int.test.ts` | met (see below) |
| Carry-over: random password printed exactly once | `seed-cli.int.test.ts:98-130` | met, with LOW-1 |
| Carry-over: `--anchor today` cap at the real now | `seed-cli.int.test.ts:98-130` (CLI) and `:132-143` (library, fixed cap) | met |
| Carry-over: promotion of an existing demo-alex | `seed.int.test.ts:166-189` (role becomes admin, old hash kept, other users untouched) | met |
| Carry-over: `--help` recommends `ANSON_DEMO_PASSWORD` | `cli.ts:31-34`, `seed-cli.int.test.ts:90-96` (real spawn) | met |

## Evidence for the specific questions

1. **Determinism test bites.** I replaced `compareByNumber` in `src/server/commands/items.ts` with `Math.random() - 0.5`, ran `npx jest test/integration/seed-demo`: exactly one test failed, "gives the same items and the same events (with their items) for the same seed". I restored the file from a backup; `git diff --stat src/server/commands/items.ts` is empty afterwards.
2. **The failure test is a real mid-run crash.** The mocked `executeCommand` runs the real pipeline for 59 commands and rejects from the 60th. The test then asserts: the board row exists, more than 10 events exist, no marker row exists, the library rerun returns "did not finish", and the real CLI (a separate process with no mock) exits 1 with that text on stderr and no "already exists" on stdout. `await expect(...).rejects.toThrow(/injected failure/)` proves the injection fired.
3. **The mock is at a module boundary.** `jest.mock('../../src/server/commands/pipeline')` wraps the module the seed writes through, spreads `jest.requireActual`, and is a pass-through until `failFrom`. `demo.ts` (the unit under test) is real. This follows AGENTS.md. No test-only option was added to production code.
4. **"Printed once" checks uniqueness.** `first.stdout.split(password)` must have length 2, so a second occurrence fails it. It also checks stderr, that the stored hash verifies against the printed password, and that a rerun prints nothing. See LOW-1 for what it does not see.
5. **Leftovers.** The helper spawns with `close`-based resolve and awaits every child, so none outlives a test unless the test times out (LOW-2). The test databases are dropped in `afterAll` (and swept with `with (force)` in global teardown, `test/support/db.ts:64`). The data dir is removed in an `afterAll` registered by the helper. `check:test-leftovers` is clean and `--detectOpenHandles` reported nothing in both runs.
6. **Speed.** The four seed suites take about 30 s together, which is small against the 239 s total. The suites do not share a DB, but a clone of the migrated template is cheap and each suite needs different users, so sharing would add coupling for little gain.
7. **No snapshots**; every test asserts behaviour on the database or process output.

## Findings

### LOW-1: the "printed once" check runs with `LOG_LEVEL=silent`

- `test/support/seed.ts:54` sets `LOG_LEVEL: 'silent'` and the test does not override it (`seed-cli.int.test.ts:100`).
- Scenario: someone adds a debug log of the options (password included) in `cli.ts` or `demo.ts`. At the default level the test still passes, but the carry-over wanted "exactly once", and the P2-16 review checked it at debug level.
- Fix: pass `{ LOG_LEVEL: 'debug' }` as the `env` argument of the first `runSeedCli` call in that test, and keep the split-count assertion on `stdout + stderr`.

### LOW-2: `runSeedCli` has no timeout and does not kill the child

- `test/support/seed.ts:46-73`. If the child hangs (tsx or DB stall), Jest's timeout fires, the promise never settles and the child stays alive until it ends on its own. The final sweep drops the DB with `force`, which makes the child fail later, but the process lingers, and AGENTS.md's leftovers rule is about this case.
- Fix: a timer (for example 100 s, below the 150 s test timeout) that calls `child.kill()` and resolves or rejects; clear it on `close`.

### LOW-3: a real user named exactly `demo-alex` is treated as the demo Owner

- `demo.ts:744-746`, `ensureUsers`. The coder's decision (`docs/decisions.md`, P2-17 block 1) is that `demo-alex` cannot be told from the demo Owner. The literal carry-over wording "a real demo-alex is never adopted or promoted" and "promotion of an existing demo-alex" cannot both hold without a discriminator, so the reading is defensible.
- Judgement: it matters little. The seed is a dev/test tool run by someone with host or DB access, already guarded by `NODE_ENV`, the real-user rule and the no-Admin rule. The gap needs a real person to have picked exactly `demo-alex`: if that person is the only user (for example the first Admin from the setup wizard), `checkSafety` sees no real users and seeds five more known-password accounts next to it. That is the one path the guard was meant to close.
- A cheap discriminator exists. Adopt or promote an existing `demo-alex` only when it is part of an earlier seed, that is when any `instance_settings` key `demo_seed:*` exists, or when all six `DEMO_PEOPLE` users exist. Otherwise count it as real. The P2-16 LOW-3 scenario (seed one board, then another with `--owner-admin`) still works because the first board left a marker. The promotion test would then insert the marker row first. Not required for approval; a later task or a decision note that accepts the gap is enough.

### LOW-4: small hygiene

- `docs/decisions.md` (last four lines): the P2-17 entries have no `- ` bullet and use ` - ` instead of the ` — ` of all other entries, with a blank line before them.
- `test/integration/seed-demo.int.test.ts:8` still says "P2-17 owns the metrics-on-seed tests", which is not what P2-17 contains.
- The `--anchor today` cap check in the CLI test (`seed-cli.int.test.ts:116-120`) can only fail on a Monday before 12:00 UTC, so on any other day it passes whatever the cap does. The library test at `:132-143` is what really guards the cap. It would fail without `Math.min(... cap)` because the default seed's last event (about 10:13 on that Monday) is later than the 09:30 cap. Nothing flaky: both checks use a fixed cap or the real clock read after the child exits, and no assertion depends on the weekday or midnight.

## Verified without findings

- The shape test uses a fixed anchor and no cap, so it is independent of the clock.
- `help.stdout` equals the exported `SEED_HELP`, so the help test checks the real output of the spawned process.
- The helper's `ANSON_DEMO_PASSWORD: ''` yields a generated password in the CLI (the first CLI test finds a password and verifies the hash).
