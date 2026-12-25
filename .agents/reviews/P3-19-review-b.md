# P3-19 review B (round 1)

Scope: warm-up, edit ratio, earned autonomy, suggestions (uncommitted working tree, after the fixes for A's LOW items).
Verdict: **approved** (0 HIGH, 0 MEDIUM, 6 LOW). I read review A only after finishing this one.

## Commands run (all green)
- `npm test -- src/shared/editRatio`, `npx jest src/server/anson src/server/commands src/shared`: 28 suites, 1264 tests passed.
- `npx jest test/integration/earned-autonomy test/integration/isolation test/integration/proposals`: 4 suites, 125 tests passed.
- Regression run of the neighbours: `autonomy-commands`, `undo-run`, `anson-pipeline`, `approval`, `pipeline`, `proposals-api`, `migration-0006`, `api-commands`: 8 suites, 383 tests passed.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- No `jest.mock`, snapshot, spy or network call in the new tests. `design.md` is CRLF on every line (1571 CRLF, 0 bare LF). No migration changed.

## What I probed myself (scratch files outside the repo, deleted)
- **editRatio fuzz** against a textbook DP over code points: 6,000 random and mutated pairs (alphabets of 1 to 300 symbols, astral code points, lone surrogates, lengths 0 to 300 around the 31/32/33/63/64/65/96/97/127/128/129 block edges, both argument orders) plus 30 pairs of 1,000 to 4,000 code points with 200 edits: 0 mismatches. Empty texts give 0, no NaN.
- **editRatio cost**: two disjoint 40,000-char texts 86 ms; 100,000 code points of a wide alphabet 0.85 s, of binary text 1.4 s (the cap). One max-size `item.create` pair (title 200, description 20,000, 30 criteria of 300) is about 125 ms for random text.
- **Real races** on the test database with 16 connections: a `suggestion.decide(accept)`, an `autonomy.setLevel` (ask or never), an accept and a reject at once, six rounds. No round left more than one open suggestion, every outcome was one of the two serial orders (once `invalid_state` for the decide after setLevel had dismissed it), no error other than `invalid_state`. 22 concurrent accepts of story drafts: all applied, exactly one `viaWarmup` event, `draft_story` ends `auto`.
- **Escalation**: `suggestion.decide` is `minRole: owner`, `ansonAllowed: false`, `systemMode: never`, not proposable, so neither Anson, the system, a Member nor a Viewer can decide one (tested for Anson, Member, Viewer, stranger, Admin). Every read and write is scoped by `board_id` (decisions window, warm-up drafts, snooze, insert, the settle UPDATE, the suggestion lock). The GET route checks the role before it parses the query; a stranger gets the 404 of a missing board.

## Spec conformance
- Warm-up: 20 accepted story drafts (`item.create` with `draft_story` in `action_types`), median of the latest 20 (`decided_at`, `created_at`, `id` descending), exact fraction compare against 3/20 (even count takes the mean of the middle two). Clears at most once because it runs only while the flag is true. `draft_story` becomes `auto` only in Autopilot, only when the row reads `ask` and was written by a preset; otherwise only the flag clears and the event says `levelChanged: false`. The announcement is a `board.autonomyLevelSet` event in the same transaction and command id, actor Anson, run and trigger of the completing proposal, `undoable: false`, ids, enums and counts only, shown in `listActivity` inside that run. `undo.run` skips it as `not_undoable`.
- Explicit Owner set: `warmupEnded: true`, actor a user, no `viaWarmup`. The automatic end carries both `viaWarmup` and `warmupEnded`, so the two stay apart by `viaWarmup` and by actor.
- Rates: accepted (full, partial, edited) approved, rejected not, superseded, expired and pending never enter the window, the stored `deciding_action_type` carries the warm-up ask to `draft_story`. 50 decisions and `approved * 100 >= 95 * 50` in integers (47 refused, 48 taken). `remember`, `auto`, `never`, an open suggestion, an active snooze all skip. Warm-up runs before earned autonomy, so a `draft_story` just made `auto` gets no suggestion.
- Suggestions: one open per (board, type) by the partial unique index; the insert is under a savepoint and 23505 on `autonomy_suggestions_open_key` reads as "already open" (tested without breaking the transaction). Accept goes through `autonomy.setLevel` with `viaSuggestionId` and sets the status itself in the same transaction; dismiss sets `dismissed` and `snooze_until = now + 30 days` on that row; `load` locks the row and refuses a decided one, and the UPDATE repeats `status = 'open'`.
- `FollowUpEvents`: only `proposal.accept` may return any (`WRITES_FOLLOW_UPS`), the actor must be Anson or the system, every event must be a `board` event of this board, the payload passes `assertIdsAndCounts`; unit-tested. The events are inserted after the delegated events and notified with ids only.
- Lock order: board lock, then (for decide) the suggestion row `FOR UPDATE` in `load`; `withTx` retry is safe (the closures only write inside the transaction, the savepoint name is per transaction).
- Docs: design 4.2 and 8.5 match the code; `docs/plan.json` and `docs/progress.md` untouched as AGENTS.md requires.

## Findings

### HIGH
None.

### MEDIUM
None.

### LOW

**L1. `autonomy.setLevel` called directly with `viaSuggestionId` leaves the suggestion open and records a false acceptance.** `src/server/commands/autonomy-commands.ts:203-212` (the check) and `:249-266` (the settle UPDATE excludes `viaSuggestionId`).
- Scenario (confirmed by a probe): an Owner posts `autonomy.setLevel {edit_text, never, viaSuggestionId: <open id>}` on the generic command route. The cell becomes `never`, the suggestion stays `open` (the settle skips it, `suggestion.decide` never runs) and the `board.autonomyLevelSet` event and the `autonomy.level_set` audit row claim `viaSuggestionId`. The open row also blocks any new suggestion for that type through the unique index. Owner-only and self-inflicted, so no escalation.
- Fix: in `load`, require the named suggestion to be `open` and `level === 'auto'`; better, accept `viaSuggestionId` only on the child run from `suggestion.decide` (for example refuse it when `ctx.approver`/a flag on the parent context is absent), or drop the exclusion and let the settle mark that row too.

**L2. `autonomy.setMode` leaves open suggestions stale.** `src/server/commands/autonomy-commands.ts:147-175`.
- Scenario (confirmed): a Supervised board has an open `edit_text` suggestion; the Owner switches to Autopilot. The preset makes `edit_text` `auto`, the suggestion stays `open` and shows "Let Anson do edit text automatically?" for a cell that already is `auto`. Accepting records nothing but a `suggestion.decided` audit row. This is the setMode twin of A's L5, which fixed only `setLevel`.
- Fix: after `writeAutonomyPreset`, settle the open suggestions whose cell the preset made `auto` (accepted) or close the others as dismissed with the snooze; or have the Owner read hide open suggestions whose cell is no longer `ask`.

**L3. An Owner who reverts an accepted suggestion is asked again at the next decision.** `src/server/anson/earned.ts:120-146`.
- Scenario (seen in a race probe, round 0, and follows from the code): Owner accepts, the cell becomes `auto`, later the Owner sets it back to `ask`. Nothing is open and no dismissal exists, so the next decided proposal of that type finds the old 50 decisions (no asks arose while the cell was `auto`) at 95 percent or more and creates a new suggestion at once. REQ-AUTO-11 only snoozes after a dismissal, so this follows the text, but it nags exactly when the Owner just said no.
- Fix (design decision, not a defect): when `setLevel` moves a cell off `auto`, also write a snoozed `dismissed` row, or make the window start after the last cell change. If the text is kept as it is, record it in decisions.md.

**L4. `assertFollowUps` does not pin the event type.** `src/server/commands/events.ts:235-256`.
- Scenario: any later code in `proposal.accept`'s `afterInsert` could return, as Anson, any `board.*` event (for example `board.memberRemoved`, `board.renamed`) or an `undoable: true` one without an inverse; only the entity, the actor and the payload content are checked. Not reachable today.
- Fix: allow-list the types (`board.autonomyLevelSet`) and require `undoable === false`, with a unit case for each.

**L5. Warm-up recomputes every ratio on every accepted story draft, even when fewer than 20 exist.** `src/server/anson/warmup.ts:138-153` and `:183-184`.
- Scenario: `latestAcceptedDrafts` computes `editFraction` for up to 20 rows before `warmupClears` checks that there are 20. While the median stays above 0.15 this repeats on every accept, under the board lock, on the event loop. Normal drafts cost microseconds, but 20 max-size drafts (description 20,000 and 30 criteria of 300) took about 2.5 s of synchronous CPU in my run (A measured a single pair at 0.15 s).
- Fix: count first (a cheap `count(*)` or fetch the rows and compute only when 20 are there), and later store the ratio on the proposal row (P6's `draft_feedback.edit_ratio`) so each accept computes one ratio.

**L6. No test races warm-up or `setLevel` against the other writers.** `test/integration/earned-autonomy.int.test.ts`.
- The concurrency tests cover simultaneous suggestion creation and double `suggestion.decide`. They do not cover two accepts that both would end warm-up, or `setLevel` against `suggestion.decide`. My probes pass, so this is a gap in the tests, not in the code.
- Fix: add a test with 21 to 22 concurrent accepts that expects one `viaWarmup` event, and a `setLevel` against `suggestion.decide` round that expects at most one open suggestion and a consistent final status.

## Notes, not findings
- A Member alone can end warm-up (20 near-unedited accepts) and flip Autopilot `draft_story` to `auto`. That is REQ-DRAFT-07#2 as written, and the effect is limited to a preset-written row.
- The `announcer` throws for a story draft that is not an Anson proposal with a run. Unreachable today (`item.create` is not `proposable`), and A's fix made it fail loudly; a future `proposable` create would block its own accept, so revisit then.
- No event or push for a new suggestion or a dismissal (documented carry-over), so another Owner's open page is stale until it polls.
- Decisions are in `.agents/notes/P3-19-decisions.md`; AGENTS.md wants them in `docs/decisions.md`, so merge on commit as for earlier tasks.
