# P3-13 review A (round 1)

**Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 4 LOW.**

## What I ran

- `npm test -- src/server/commands/autonomy`: 2 suites, 115 tests pass.
- `npx jest test/integration/autonomy-commands test/integration/isolation`: 2 suites, 68 tests pass.
- `npx jest src/server/commands src/server/audit src/shared`: 575 tests pass.
- ESLint and Prettier on all changed files: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a copy outside the repo (node_modules junctioned), 37 mutants, against `src/server/commands/autonomy`, `test/integration/autonomy-commands` and `test/integration/isolation`. **All 37 were killed:**
  - Resolver: pause check removed; never/ask strictness swapped; the `remember` guard on the quote removed; warm-up rule removed; `onBehalfOf` ignored; trigger `request` ignored; Autopilot check ignored; a missing row read as `auto`; a bad `remember: auto` row honoured; the warm-up cause dropped.
  - Preset: Autopilot `assign` changed to ask; `isLevelAllowed` allowing `auto` for `remember`.
  - Commands: `custom` not set by setLevel; setLevel not clearing warm-up; setMode not clearing `custom`; setMode ignoring the warm-up flag; setMode keeping `updated_by`; `board.create` writing the post-warm-up preset; no-op shortcuts removed for setLevel, budget and pause; `custom` set on any write.
  - Scoping and roles: the `viaSuggestionId` board check and the action-type check removed; the settings read made unscoped; pause open to Viewer; setMode open to Member; `ansonAllowed: true` on `budget.set`.
  - Others: pause writing the wrong column; budget bounds widened (run min, day max); event type renamed.
- The copy's `mut` directory could not be fully deleted (a process still holds it). It is under the scratchpad, outside the repo, and the repo itself is untouched.

## What was correct

1. **Presets.** `AUTOPILOT_PRESET` and `SUPERVISED_PRESET` match the 8.1 table row by row, all 20 types, both modes. The unit test repeats the table literally and checks the row order against `AUTONOMY_ACTION_TYPES`. `remember` is never `auto`.
2. **Resolver.** All six rules of 8.2 are implemented in order.
   - Users, the system and anything with `onBehalfOf` apply before the pause check (the approved path skips pause).
   - Pause blocks with `paused` before `never` is looked at, and also for a command with no action types.
   - The strictest level wins, whatever the order of the types.
   - `never` blocks with `autonomy_blocked` and names the type, with or without an approved quote.
   - `ask` applies only in Autopilot, on trigger `request`, with the approval flag, and never when `remember` is among the types.
   - Warm-up turns an `auto` `draft_story` row into `ask`; `never` stays `never`.
   - A `remember` row of `auto` and a missing row both read as `ask`.
   - The table-driven tests cover each of these, plus a sweep of every type in both presets with and without a quote.
3. **Return shape.** `{outcome, decidingActionType, cause}`, `{outcome:'block', code:'paused'}` and `{outcome:'block', code:'autonomy_blocked', actionType}` carry what P3-14 needs (the error code) and what P3-16 and P3-19 need (`deciding_action_type`, warm-up ask counted to `draft_story`). `loadAutonomyState` returns the resolver's `board` and `settings` inputs directly, so the pipeline can call it under the lock.
4. **Commands.**
   - Roles: Owner for mode, level and budget; an instance Admin acts as Owner; Member for pause and resume; Viewer gets `forbidden`; a non-member (also an Owner of another board) gets `not_found`. Archived boards give `invalid_state`. Anson and the system are `forbidden` (`ansonAllowed:false`, the default). All are tested.
   - `board.create` seeds the preset, always in the warm-up form. `setMode` picks the form by the current flag.
   - `setLevel` marks the board custom and keeps the mode label. `remember` with `auto` is rejected by the input schema (error on `level`), the DB check and the audit schema. Setting `draft_story` explicitly clears the flag, including when the cell already holds that level, in which case `custom` stays as it was.
   - The `viaSuggestionId` check is scoped by board and action type.
   - `budget.set` bounds match 4.3 (run 1000..2,000,000; day 10,000..200,000,000), with tests at both edges.
   - Pause and resume are idempotent and leave the warm-up flag and the matrix alone. The `board_state` write is an upsert.
5. **Audit and events.** Details hold only the board id, enums, token counts and a suggestion id. The audit test checks every value is a uuid, a short enum word, a number or a boolean. Events are `board`-typed, not undoable, and carry before and after values plus enums and ids. The audit schemas are strict. `AUTONOMY_LEVELS` is now the one list for the audit schema and the commands.
6. **Lock order.** No new locking: the pipeline takes the board lock first, then the actor user rows, and these commands then touch only the locked board's rows, `board_state` and `autonomy_settings`. They write no user, provider or session rows. The reads in `load` run under the lock. Tests hold the board lock from outside and show every command waits. Concurrent tests cover edits of different cells, edits of the same cell (consistent `from` values), setMode against setLevel, and two Members pausing at once.
7. **Two-board isolation.** It covers state, matrix rows including `updated_by`, and event and audit counts for B while A changes, then the reverse. It also checks that a person who owns A gets `not_found` on B. The mutation that removed the board scope from the settings read was caught.
8. **Coder decisions (3a), each judged against the design:**
   - A missing row reads as `ask`: sound and conservative.
   - Autopilot `draft_story` holds `ask` during warm-up: matches REQ-DRAFT-07#1 ("starts with draft_story set to ask in Autopilot") and 8.5 ("set the draft_story row to auto"). The added 8.1 sentence is accurate. The resolver still maps an `auto` row to `ask` while the flag is true, which covers 8.2 rule 3.
   - `setMode` always writes the event and audit row: right, because choosing a mode is a reset to the preset.
   - No run <= day rule: 4.3 lists only the ranges. Acceptable.
   - `viaSuggestionId` checks board and action type only: fine, status handling belongs to `suggestion.decide` in P3-19.
   - No version bump: 4.3 gives these commands no `expectedVersion`. Fine, and tested.

## Findings

All LOW. None blocks approval.

- **L1 (docs/design.md:847).** Design 8.2 still shows `resolveAutonomy(...): 'apply' | 'propose' | 'block'`, but the implementation returns an object. The coder added a sentence to 8.1 but not to 8.2, so P3-14, P3-16 and P3-37 read a signature that no longer matches. Fix: one line in 8.2 giving the object shape and the `cause` field, or have the orchestrator carry the decision into `docs/decisions.md`.
- **L2 (src/server/commands/autonomy.ts:96, `quoteApplies`).** A warm-up ask for `draft_story` is turned into `apply` by an approved quote in Autopilot (the test "a warm-up ask applies with an approved quote in Autopilot" pins this). This follows rule 6 of 8.2 literally. It would let a quote defeat warm-up, though 7.6 has no keyword for create, so today it cannot happen. Fix: when P3-14 writes `approval.ts`, make sure a create or `draft_story` call can never pass the quote check, and add a test there. No change needed in P3-13.
- **L3 (src/server/commands/autonomy.ts:55-69, deciding type).** With several `ask` types the first listed decides; a warm-up ask on `draft_story` listed after another `ask` type would count to the other type (REQ-AUTO-11#5 says warm-up asks count to `draft_story`). A `draft_story` row of `ask` during warm-up also reports `cause: 'level'`, not `'warmup'`, although the deciding type is correct. This matters only for a future multi-type command that includes `draft_story`; creates today list only `draft_story`. Fix, if P3-14 or P3-19 needs it: prefer a warm-up ask over a plain ask as the deciding type, and report `warmup` for a warm-up-period `draft_story` ask.
- **L4 (src/server/commands/autonomy-commands.ts:188, `viaSuggestionId`).** `setLevel` with `viaSuggestionId` and an unchanged cell succeeds with no event, so the suggestion link is not recorded. `suggestion.decide` in P3-19 must set the suggestion status itself, in the same transaction (documented by the coder as intended). Fix: note it in the P3-19 task, or no action.
