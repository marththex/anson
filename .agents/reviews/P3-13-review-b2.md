# P3-13 review B2 (round 2, delta check)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW).

## Runs
- `npm test -- src/server/commands/autonomy`: 2 suites, 135 tests pass.
- `npx jest test/integration/autonomy-commands test/integration/isolation`: 68 tests pass.
- eslint, prettier, `npm run typecheck` and `npm run check:test-leftovers`: clean.
- Mutations on a copy outside the repo (copy deleted afterwards). 10 of 11 killed:
  - Empty-list guard removed: killed.
  - Empty-list check moved before pause: killed.
  - `every` changed to `some`: killed.
  - `remember` allowed into the quote path: killed.
  - Unsorted `never` pick: killed.
  - Unsorted ask pick: killed.
  - Warm-up only when the row is `auto`: killed.
  - Warm-up applied to a `never` row: killed.
  - Any non-empty set counts as approved: killed.
  - Empty set counts as approved: killed.
  - Warm-up-first preference removed: survives. This is an equivalent mutant, not a test gap, because `draft_story` is index 0 of `AUTONOMY_ACTION_TYPES`, so the canonical-first ask is already the warm-up ask (L2).

## Findings on the delta
- **Empty `actionTypes` (my L4):**
  - Correct. Pause is still checked first, and user, system and `onBehalfOf` calls still apply (rule 1 comes first).
  - Fail-closed for Anson with `autonomy_blocked` and a null type. The type is widened to `AutonomyActionType | null`; no caller exists yet, so nothing breaks.
  - It adds no bypass.
- **`approvedTypes` (my L1):**
  - Correct. An ask applies only in Autopilot, on trigger `request`, when every asking type is in the set and none is `remember`.
  - `never` is resolved before it. An approved type that is not asking changes nothing. An empty set approves nothing.
  - A non-asking `auto` type no longer needs approval; that is right.
  - The "Member or Owner requester" check is still P3-15's job (unchanged from my L4).
- **Order independence (my L3):**
  - The `never` pick and the ask pick are sorted by canonical index. The test runs every permutation of the types, and the mutants without the sorts fail.
  - Outcome, deciding type, cause and blocked type no longer depend on input order. Duplicates are harmless.
- **Warm-up cause vs 8.5 and 8.3:**
  - During warm-up, a `draft_story` row of `ask`, `auto` or missing gives `ask` with cause `warmup`. A `never` row still blocks.
  - This matches 8.3 ("warm-up asks count to `draft_story`") and REQ-AUTO-11#5, and the warm-up ask decides when other asks exist.
  - The row of `ask` now reports `warmup` because the warm-up flag, not the row, is what is holding it back.
- **(my L5):** the `setMode` integration test now asserts `updated_by` is NULL for every row after a mode change that follows an Owner edit (lines 419 to 428 of the integration test). I did not re-run the round 1 `updated_by` mutation, so I have not confirmed that this assertion kills it; it targets exactly that case.
- **Design 8.2 signature line:** matches the code, including `onBehalfOf?`, the three outcome shapes, `cause` and the optional `actionType`.

## LOW
- **L1.** `AUTOPILOT_PRESET.draft_story` is `ask` and the resolver now reports `cause: 'warmup'` for it, but a quote can still upgrade a warm-up ask (round 1 L2). It is still safe only because 7.6's `ACTION_KEYWORDS` has no `draft_story` entry. P3-15 should keep it that way or make the resolver exclude warm-up asks from the quote path.
- **L2.** The warm-up-first preference in `deciding` is redundant while `draft_story` stays first in `AUTONOMY_ACTION_TYPES`, so it has no test that would fail without it. A one-line comment saying so, or a test that pins `AUTONOMY_ACTION_TYPES[0] === 'draft_story'`, would protect it against a reorder.
