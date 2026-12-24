# P3-13 review B (round 1)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 6 LOW). Written without reading review A.

## Runs
- `npm test -- src/server/commands/autonomy`: 2 suites, 115 tests pass.
- `npx jest test/integration/autonomy-commands test/integration/isolation`: 68 tests pass.
- eslint and prettier on all changed files: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: clean.
- Mutation runs on a copy outside the repo (deleted afterwards; an empty folder may linger in the scratchpad):
  - Resolver, 9 mutations (drop `!remembers`, drop the `remember`-auto guard, swap never/ask strictness, drop pause, drop warm-up, drop the trigger check, drop the mode check, drop `onBehalfOf`, change `>` to `>=` in the tie rule): all killed.
  - Commands, 12 mutations: 11 killed. Survivor: `setMode` no longer resets `updated_by` to NULL (L5).

## What I attacked and found sound
- **Who can change autonomy or budget?**
  - All five commands are `ansonAllowed:false` and `systemMode:'never'`, and `autonomy.*` and `budget.set` need Owner. Viewers, strangers and Members are rejected in the pipeline, which is the only path.
  - The HTTP route builds a `user` actor and never sets `onBehalfOf`, so there is no spoofing from the client. The route runs the same pipeline.
  - `viaSuggestionId` is an extra check (board and action type must match) and cannot widen access.
  - The board lock serializes setLevel against setMode and against pause. The lock order is board, then users, then dependent rows. The suggestion SELECT takes no lock.
- **Autonomy bypass in the resolver:**
  - `never` is checked before `ask`/approval. A quote never upgrades it, or a missing or bad row (`ask`).
  - `remember` can never apply for Anson: a stored `auto` is read as `ask`, and `!remembers` blocks the quote path even next to other types.
  - Pause is checked before everything for Anson without `onBehalfOf`, so proposals are also blocked while paused (matches 4.2 and permissions.ts). User and system actors, and the approved path, apply.
  - Whether the outcome kind (apply, propose, block) depends on the order of `actionTypes`: it does not.
- **Presets and seeding:** `board.create` writes all 20 rows through the same `writeAutonomyPreset`, for both modes, with `updated_by` NULL. DB CHECKs (level, `remember`≠auto, action type regex) are satisfied. `setMode` rewrites every row and clears `custom`. `board.update` cannot touch `autonomy_mode`, so the label cannot drift from the matrix.
- **Budget:** ranges equal 4.3 (1000 to 2e6, 1e4 to 2e8, integers). Validation happens in the schema before `run`, so a no-op request still validates. A real change writes a before/after event and an audit row with counts.
- **Audit and events:** audit details hold only ids, enums and counts. Event payloads hold enums, ids and token counts only; there is no free text. The audit schema was tightened to use `AUTONOMY_LEVELS`.
- **Warm-up:** setLevel on `draft_story` ends warm-up even with an unchanged level, without marking the board custom. `setMode` leaves the flag alone and picks `draft_story` from it, which stays consistent with 8.5 and with P3-19.

## Findings

### LOW
**L1. One `approval` boolean covers every `ask` in a multi-type command.**
- `resolveAutonomy` applies when `approval` is true and Anson is in Autopilot on a request, whatever the asking types are. The test `one approved quote covers every ask of a multi-type command` writes this down as intended.
- Design 7.6 checks the keyword per action type. P3-15's `checkConfirmation` takes a single `actionType`. So a quote for `commit_sprint` ("start the sprint") could also wave through a `change_scope_active` ask that the same command touches.
- Not reachable yet, and the design signature has one boolean. But the resolver is the cheapest place to close it.
- Suggestion: take `approvedActionTypes: ReadonlySet` (or require approval for every asking type), or add a note that P3-14 and P3-15 must call the check for every asking type and AND the results.

**L2. A warm-up ask can be upgraded by a quote.**
- With warm-up running in Autopilot, `draft_story` plus an approved quote gives `apply`. This follows the letter of 8.2 rule 3 then rule 6, and the test says so.
- It is safe today only because 7.6's `ACTION_KEYWORDS` has no `draft_story` entry. P3-15 must keep it that way (or the resolver should say that a warm-up ask is never quote-upgraded). Worth one line in the P3-15 task.

**L3. Ties are broken by input order.**
- Both the deciding type of an `ask` and the type reported by `autonomy_blocked` depend on the order of `actionTypes`.
- Example: `[edit_text(ask), draft_story(warm-up)]` gives deciding `edit_text` and cause `level`; the reverse order gives `draft_story` and `warmup`. P3-19 counts approval rates per deciding type, so the order can skew the stats.
- Suggestion: break ties by the order of `AUTONOMY_ACTION_TYPES`, or prefer a warm-up ask (8.3 says warm-up asks count to `draft_story`).

**L4. An empty `actionTypes` list resolves to `apply` for Anson (fail-open).** `defineCommand` defaults `actionTypes` to `[]` today, so P3-14 must make a non-empty list a golden-tested rule for every `ansonAllowed` command. 7.6 also says the quote requires a Member or Owner requester, and the pure resolver cannot see that, so P3-15 must do it inside the `approval` boolean.

**L5. Test gap.** Mutating `setMode` to stop resetting `updated_by` to NULL (after an Owner edited a cell) survives. Add one assertion after a setLevel then a setMode.

**L6. `budget.set` and `viaSuggestionId` leniency.**
- `runTokens` may exceed `dayTokens` (the design lists only the ranges). A closed or dismissed suggestion, or one whose `to_level` differs, can still be cited as `viaSuggestionId`. This is audit noise only and Owner-only; P3-19's `suggestion.decide` should own that check.
- Also, the explicit-set warm-up event uses `extra.warmupEnded`, whereas 8.5 names `viaWarmup:true` for the automatic clear; P3-19 should keep the two distinguishable in "What Anson did".

## Acceptance
All three P3-13 acceptance lines are met:
- Pure resolver with six rules and table-driven tests.
- `board.create` seeding; `setMode`, `setLevel`, `budget.set`, `pause` and `resume` with roles, audit and `ansonAllowed:false`.
- The two-board isolation test.

The decisions in `.agents/notes/P3-13-decisions.md` are reasonable. They still need to be merged into `docs/decisions.md`, as for earlier tasks.
