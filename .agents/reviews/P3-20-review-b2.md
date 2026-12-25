# P3-20 review B, round 2 (delta check of the fixes for L1–L11)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW notes).

## Runs
- `npx jest test/integration/agent-loop`: 94/94.
- `npx jest src/server/anson`: 11 suites, 88 tests, pass.
- `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers`: clean.
- `docs/design.md` is still CRLF throughout (1572 CRLF, 1572 LF).

## Mutations (on a copy outside the repo, removed afterwards)

Each mutation ran agent-loop and `src/server/anson`.

| Fix | Mutation | Result |
| --- | --- | --- |
| L1 | `tokenCount` returns `n` unclamped | killed (4 tests) |
| L1 | non-finite branch removed | killed |
| L5 | top-of-loop cancel check removed | killed ("cancel during the last step's tools is cancelled, not max_steps") |
| L5 | top-of-loop pause check removed | killed |
| L2 | input always appended | killed (a request run does not get a duplicate user turn) |
| L2 | input never appended for non-request runs | killed (2 tests) |
| L11 | calibration key is the tier only | killed |
| L3 | schema built after `insertRun` | killed ("refuses the run before it writes the run row") |
| L8 | `safeLogger` off | killed |
| L4 | notice leaks `error.message` and `bodyPrefix` | killed (2 tests). In round 1 this mutation survived all tests |
| L8 | `finished` set after the done event | survived. It is equivalent: `emit` already swallows throws, so the order cannot change the outcome, and the logger half of L8 is covered by the `safeLogger` mutation |

## Regression questions
- **L11 and an Admin remap mid-run.**
  - Correct. `calibrationKey(setup)` is computed every step from the setup the loop just re-read.
  - A remapped tier gets a new key and starts at `CALIBRATION_START` (1.0). The old model's ratio is kept apart under its own key, and returns if the Admin maps it back.
  - This also covers a remap between runs, which was the point of L11.
  - The in-run `reset` was only needed for the old shared key, so removing it is right.
- **L5 and the pause or budget semantics.**
  - The budgets are unchanged and still checked only in the guard.
  - The pause is now also read at the top of the loop, so a pause or cancel wins over `max_steps` and `tier_unavailable`. That is the intent.
  - A pause is still read again in the guard. The cost is one extra `loadGuardInputs` read per step (LOW-1).
  - The paused-board test (no call is started) and the pause-mid-run test still pass.
- **L2 and a duplicated user turn.**
  - `input` is appended when the trigger is not `request`, or when the history is empty. A request run with history never gets a second user turn, and the mutation test proves it.
  - A request run with empty history and `task.input` (no stored message) gets `input` once.
  - A non-request run with a prior user turn gets `input` after it, which is intended.
- **L3.** The strict schema is built before the run row exists, and a bad schema returns `internal` with no `running` row. The log call uses the raw `deps.logger`, and only the error name is passed.
- **L1.** `tokenCount` rounds and clamps to 0..100,000,000, with NaN and ±Infinity handled. Raw `usage.input` still feeds truncation detection and calibration, so those are not affected by the clamp.
- **L6 and L10.** AGENTS.md now states the conversation row is a leaf lock. design §7.1 no longer lists `budget.ts` twice or names a `context.ts`.
- **L7.** The unused NOTICE is gone.

## HIGH
None.

## MEDIUM
None.

## LOW notes (no action needed for approval)
- **LOW-1.** `src/server/anson/run.ts:300-301`. Each pass now reads the guard inputs twice, once in `isPaused()` and once in `loadGuardInputs`. This costs one extra query per step. If it matters later, share one read.
- **LOW-2.** `src/server/anson/budget.ts:150`. The comment says the clamp keeps the run's sums inside `integer`. That holds only while the budgets stop the run. With a huge `budget_run_tokens` and a hostile provider, more than 21 charged fields at the cap can still overflow `anson_runs.tokens_in`. Real budgets (default about 100k) stop the run first, so I do not rate it above LOW. A `bigint` column or a note in the comment would settle it.

## Cleanup
My copy and its node_modules junction are removed, and the repo's `node_modules` is intact. I wrote no files in the repo apart from the review and verdict, and started no processes that are still running.
