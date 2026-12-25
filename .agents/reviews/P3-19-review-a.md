# P3-19 review A (round 1)

Scope: warm-up, edit ratio, earned autonomy, suggestions (uncommitted working tree).
Verdict: **approved** (0 HIGH, 0 MEDIUM, 6 LOW).

## Commands run
- `npm test -- src/shared/editRatio`: 28 passed.
- `npx jest test/integration/earned-autonomy test/integration/isolation test/integration/proposals`: 119 passed.
- `npx jest src/server/anson src/server/commands`, `src/server/api`, `src/shared`: all passed.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- Fuzz of `editDistance` against a textbook DP: 4,000 random cases (alphabet 1–10 symbols with astral code points, lone surrogates, lengths 0–400, block-edge lengths 31/32/33/63/64/65/96/128/129) gave 0 mismatches. 100,000 code points of random text on both sides takes about 1.7 s (the real `item.create` ceiling is about 29,200, so milliseconds).
- Mutation run on a copy outside the repo (the copy is deleted). Killed by the tests: 95 to 94 percent; median `<=` to `<`; minimum 20 to 19; snooze check removed; `never` skip removed; window order reversed (earned and warm-up); `final_input` replaced by `input`; superseded and expired let into the window; board filter removed; Autopilot-only guard removed. Survived: the story-type SQL filter and the `updated_by` guard (L1, L2).

## Spec conformance (focus 1)
- **"`draft_story` becomes auto" only in Autopilot: correct.** Design 8.5 says "set the `draft_story` row to `auto` (Autopilot only)", 8.1 gives Supervised `draft_story` = ask, and REQ-DRAFT-07#1 sets the context to Autopilot. `autonomyPreset(..., {warmupDone})` agrees: a later switch to Autopilot gives auto. On Supervised only the flag clears, and the event says `levelChanged: false`. Tested.
- "Story-type" = `item.create` whose `action_types` include `draft_story` (epic, story, bug, spike). This is the right reading, because that is the cell warm-up changes. A task is `create_task`.
- Rate rules match REQ-AUTO-11 exactly: accepted (full, partial, edited) is approved; rejected is not; superseded, expired and pending are excluded from the query, so they do not fill places either; a warm-up ask counts to `draft_story` through the stored `deciding_action_type`. 50 decisions at `approved*100 >= 95*50` in integers; 49 vs 50 and 47 vs 48 of 50 are tested. Median compared exactly with 3/20; the even case takes the mean of the two middle values (tested at exactly 0.15 and just above).
- "What Anson did": the event is written with actor Anson, the run and trigger of the completing proposal, and shows in `listActivity` inside that run (tested).
- Explicit Owner set: `warmupEnded: true` and no `viaWarmup`, so it stays distinguishable. The automatic end writes both, which is also distinguishable.
- Carry-overs: dismiss sets `dismissed` and `snooze_until` on that row; "snoozed" is read from dismissed rows; the insert uses a savepoint and reads 23505 on `autonomy_suggestions_open_key` as "already open"; `suggestion.decide` locks the row, checks it is open and sets the status in the same transaction; an unchanged cell with `viaSuggestionId` records nothing but the suggestion is still marked accepted (tested).
- design.md is CRLF on all 1,570 lines. The amended 8.5 matches the code.

## Security (focus 2)
No hole found.
- Escalation: the only effect of a flood of decisions, from Anson or a colluding Member, is an open suggestion. An Owner must accept it through `suggestion.decide`, which has `minRole: owner` and `ansonAllowed: false` and is not proposable. The stats are counts only. Every query is scoped by `board_id`; the isolation walk covers the new route and command.
- Warm-up can be cleared by a Member's accepts. That is the design (Members can accept), and the effect is limited to Autopilot `draft_story` rows that a preset wrote.
- A guard (`before === 'ask'` and `updated_by IS NULL`) stops the automatic switch from overriding an Owner's cell. `autonomy.setLevel` clears the flag first, so the guard is defence in depth. Tested for `never`; see L2 for the `updated_by` half.
- `FollowUpEvents`: only `DelegatedRun.afterInsert` can return it, and a `DelegatedRun` needs an `OnBehalfOf` that only `proposals.ts` can mint (checked at run time by `isOnBehalfOf`). `insertEvents` refuses a foreign board id, and the type excludes a user actor. So it is not reachable from other commands today. It has no allow-list like `WRITES_OWN_EVENTS` (see L3).

## Concurrency (focus 3)
- Every decision runs under the per-board lock, so creation of a suggestion, double decides and a second warm-up clear are serialized. The unique index is the second line of defence. Tests cover three simultaneous accepts, accept against reject, and all four accept/dismiss pairs on one suggestion.
- The savepoint handling is correct: the success path releases it; on 23505 it rolls back to the savepoint and releases it; any other error rethrows into the aborted transaction. Nothing outside the transaction happens in these paths, so `withTx` retries are safe.
- Lock order: the suggestion `FOR UPDATE` is taken after the board lock and no users are locked, so there is no new edge.

## editRatio (focus 4)
Correct (fuzz above). The 100,000 code point cap is safe: far above the real maximum, prefix and suffix are trimmed first, and the worst case for the cap is under 2 s. The timing tests use 15 s and 30 s bounds, so they are not flaky.

## Events and audit (focus 5)
Same transaction, same command id, ids, enums and counts only, with `assertIdsAndCounts` called explicitly. `suggestion.decided` is audited with ids and the choice. No event for creating a suggestion (design 4.3).

## Findings

### HIGH
None.

### MEDIUM
None.

### LOW

**L1. A mutation of the warm-up count query survives.** `src/server/anson/warmup.ts:145-146`. Removing `AND 'draft_story' = ANY (action_types)` leaves all 92 tests green. The test "ignores task creates" only checks that the current accept is not a story draft. The earlier drafts that are counted go unchecked.
- Scenario: Owner sets `create_task` to ask. 10 task creates and 10 story drafts are accepted. A regression that counts all accepted `item.create` clears warm-up at 10 stories.
- Fix: add an integration or unit test with accepted `item.create` proposals whose `action_types` are `['create_task']`, mixed with 19 stories, and assert warm-up stays on until the 20th story.

**L2. The `updated_by` half of the "Owner's cell wins" guard is untested.** `src/server/anson/warmup.ts:191`. Replacing `presetWritten` by `true` keeps every test green, because the existing test uses `never`, which the `before === 'ask'` check already catches. The path is not reachable through the commands today.
- Fix: seed an `ask` row with `updated_by` = the Owner while the flag is on and assert it stays `ask` with `levelChanged: false`.

**L3. `FollowUpEvents` has no content check in the pipeline.** `src/server/commands/pipeline.ts:293-306`. The pipeline inserts whatever event list `afterInsert` returns. `proposals.ts` is the only producer today, but the P3-17 pattern (`assertWritten`/`WRITES_OWN_EVENTS`) restricts by command name.
- Scenario: a later change that makes some other delegated run return a follow-up could write arbitrary board events attributed to Anson.
- Fix: assert in the pipeline that follow-ups come only from `proposal.accept` and are `entityType 'board'` with `entityId === board.id`, and run `assertIdsAndCounts` on the payload.

**L4. The `announcer` system fallback is dead and untested.** `src/server/anson/warmup.ts:158-166`. A proposal whose `proposed_by` is not Anson, or whose trigger is `manual`, would write an event as `system` with job `warmup`. `proposal.accept` already throws for an Anson proposal without a run. `item.create` is not `proposable` for the system.
- Fix: delete it, or test it with a seeded system proposal.

**L5. Open suggestion goes stale when an Owner sets the cell by hand.** `src/server/commands/autonomy-commands.ts` (`autonomySetLevel`). If an Owner sets the type to `never` or `auto` while a suggestion is open, it stays open in "Needs you". Accepting it records nothing when the cell is already `auto`, and overrides a `never`. Deciding it later is harmless, since the Owner presses the button, but it is noise.
- Fix (later task): close, or hide in the Owner UI, an open suggestion whose cell is no longer `ask`.

**L6. Documentation and process.**
- The decisions are in `.agents/notes/P3-19-decisions.md`. AGENTS.md says to record them in `docs/decisions.md`; merge them when committing, as for earlier tasks.
- Design 4.2's description of the `afterInsert` hook (line 386) does not mention that it may return follow-up events; 8.5 does.
- Two documented deviations are acceptable but worth knowing. (a) No suggestion when the level is `never`: REQ-AUTO-11#2 reads unconditionally, but suggesting auto against an Owner's block is wrong. (b) The automatic warm-up end writes the event but no audit row: the cell can change from ask to auto with only the event as a trace. The Anson-attributed event for a setting change also sits oddly beside "Anson cannot change its own autonomy" (REQ-AUTO-04); the reason text says the code did it.
- Warm-up recomputes 20 ratios on every accepted story draft while the flag is on. Normal drafts trim to a sliver; a pathological 29k-character pair costs about 0.15 s each under the board lock. No action needed.
