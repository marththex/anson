# P3-19 review B (round 2, delta check)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 0 new LOW). All of round 1's LOW items except L3 are fixed. L3 was left as it is and is recorded as accepted in `.agents/notes/P3-19-decisions.md`; it follows REQ-AUTO-11#3.

## Commands run (all green)
- `npx jest test/integration/earned-autonomy test/integration/autonomy-commands test/integration/proposals test/integration/isolation`: 5 suites, 187 tests passed.
- `npx jest src/server/anson src/server/commands src/shared`: 28 suites, 1265 tests passed.
- `npm run lint`, `npm run typecheck` and `npm run check:test-leftovers`: clean.
- `docs/design.md` is still CRLF throughout (1571 CRLF, 1571 LF, no bare LF).
- The probe file I wrote is deleted.

## Checks
- **L1: `RunContext.viaSuggestion` cannot be set by anyone but `suggestion.decide`, and it does not leak.**
  - The only assignment is `{ ...ctx, viaSuggestion: suggestion.id }` in `suggestions.ts:76`. It is passed to `applyCommand` for the child `autonomy.setLevel` only.
  - The pipeline builds the `RunContext` for every command with `viaSuggestion: undefined` (`pipeline.ts:232`), so a caller's `CommandContext` cannot carry one. `proposal.accept`'s child context spreads that undefined.
  - `setLevel.load` compares `ctx.viaSuggestion !== input.viaSuggestionId`. A missing flag is also refused, so every direct call with a `viaSuggestionId` gets `validation_failed` on `viaSuggestionId`. That holds whatever suggestion it names and whatever level it sets.
  - A flag value that does not equal the named id is refused too, so the flag cannot be reused for another suggestion.
  - The context is a spread copy, so it does not outlive the child call. Nothing else spreads the decide child's context.
  - The rewritten P3-13 test covers a direct call with `auto` and `never` against an own, a foreign and an unknown id. The state is unchanged and the suggestion stays open. It also covers the proper path through `suggestion.decide`: the event and the audit row then name the suggestion.
- **L4: the allow-list is correct.** `assertFollowUps` requires an event type in `FOLLOW_UP_EVENT_TYPES` (`board.autonomyLevelSet` only) and `undoable === false`. It is checked before the insert, together with the existing command, actor, entity and payload checks. The doc line in `design.md` §4.2 says the same.
- **L5: the early stop is exactly equivalent to the full median rule.**
  - The count runs first (`count(*)` capped at 20). With fewer than 20 drafts nothing is read or measured.
  - The loop stops only when more than 10 of the 20 ratios are above 3/20, compared exactly with integers. In that case at most 9 values are within the limit, so the 10th and 11th sorted values are both above it and the mean of the two is above it too. The median rule would also return false.
  - With 10 or fewer above, the loop runs to the end and `warmupClears` decides, so the boundary case is untouched.
  - I fuzzed it: 200,000 random lists of 20 fractions, early stop plus `warmupClears` against `warmupClears` alone, 0 differences.
  - The row order (`decided_at`, `created_at` and `id` descending) and the 20 limit are unchanged.
- **L2: `autonomy.setMode` settles correctly, in the same transaction.**
  - It runs inside `run`, right after `writeAutonomyPreset`, with the command's transaction, under the board lock. It uses the shared `settleOpenSuggestion`.
  - It touches only types that have an open suggestion and whose level the preset changes (stored level, or `ask` when there is no row, against the preset level).
  - A preset `auto` marks the suggestion `accepted`. Any other level marks it `dismissed` with the 30-day snooze. `decided_by` is the Owner and `decided_at` is the command time.
  - A cell the preset leaves alone keeps its open suggestion, which is correct. The settle statement is board-scoped.
  - The `setLevel` settle uses the same helper with `exceptId` for the decide path, and the behaviour is unchanged.
- **L6: the new race tests pass.** They cover warm-up ended by 22 concurrent accepts, and `setLevel` against `suggestion.decide`.
- **Docs:** `design.md` §4.2 (allow-list, not undoable) and §8.5 (`setMode` settling, `viaSuggestionId` only from `suggestion.decide`, direct call `validation_failed`) match the code. `.agents/notes/P3-19-decisions.md` has one entry per fix.

## Findings
- HIGH: none.
- MEDIUM: none.
- LOW: none new. Round 1's L3 (an Owner who reverts an accepted suggestion to `ask` can be asked again at the next decision) stays as an accepted, documented design choice.
