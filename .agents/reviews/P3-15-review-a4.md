# P3-15 review A (round 4): approval quote check, allow-list grammar

Verdict: **not approved**. 0 HIGH, 1 MEDIUM, 6 LOW.

The grammar itself is a large improvement: inside the quote's clause every inversion, hedge, second verb and contraction round 1 to 3 found now fails, and the destination slot is sound. The remaining MEDIUM is the part after the clause, which is still a deny-list.

Run results (working tree):
- `npx jest src/server/commands/approval` (`approval.test.ts`, `approval-check.test.ts`): 432 passed.
- `npx jest test/integration/approval test/integration/anson-pipeline`: 100 passed (real Postgres).
- eslint and `prettier --check` on `src/server/commands`, `test/integration`, `docs`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a fresh copy outside the repo (65 mutants over `approval.ts`, `approval-grammar.ts`, `approval-text.ts`): 61 killed. Survivors: `not sure` phrase removed (redundant, `not` is its own retraction word); apostrophe mapping before NFKC removed (redundant, the `don t` split is caught by the `t` pairing); the `others` ambiguity list dropped in `confirmsUserRequest` (killed only by the integration twin test, not the unit test); `on second thought` removed (a real gap, see L22). The copy and its `node_modules` junction are deleted; the repo is untouched.

## MEDIUM

### M3. A retraction or condition in a later sentence or line is missed unless it uses one of about 45 listed words
`lastRetraction` scans from the clause start to the end of the message, but it is a deny-list. These all confirm `archive DEMO-9` for call {DEMO-9}, the retraction standing after the quote's clause (probed through `checkConfirmation`):

```
Archive DEMO-9. Oops, wrong item.        Archive DEMO-9. Just kidding. / jk.
Archive DEMO-9. Leave it as is.          Archive DEMO-9. Keep it for now.
Archive DEMO-9. But first check with Bob. Archive DEMO-9. Only if the tests pass.
Archive DEMO-9. Maybe. / Perhaps later.  Archive DEMO-9. Later. / Pause. / Postpone that.
Archive DEMO-9. Let me think about it.   Archive DEMO-9. Belay that. / Strike that. / Scrap that.
Archive DEMO-9. Disregard that.          Archive DEMO-9. Revert that. / Wrong ticket.
Archive DEMO-9. I changed my mind.       Archive DEMO-9. That was a mistake.
Archive DEMO-9. On reflection leave it.  Archive DEMO-9. Check with Bob first.
Archive DEMO-9\nOops, wrong item         Archive DEMO-9\njk / Leave it / Keep it
```

The user plainly retracted or conditioned the request in the next sentence, and the design text promises the opposite ("the clause and everything after it ... must hold no ... retraction or hedge"). This is the same class as reviewer B's M2, for a larger vocabulary, and a word list cannot be complete here.

Fix (small, same shape as the clause grammar): make the text after the quote's clause an allow-list too. After the clause, only filler clauses are allowed (`thanks`, `thank you`, `please`, `ok`, `cheers`, an emoji or smiley), optionally keep the current scan as a second layer. A later plain request for another action then also fails, which is a proposal and costs one click ("Archive DEMO-9. Then summarize DEMO-14." can pass if the later clause is itself a plain summarize request is not required; simply fail closed). Add a test with the list above as `it.each`.

## LOW

### L22. Test gaps
- `on second thought` and the phrase `not sure` have no test that needs them (mutant survives); add `Archive DEMO-9. On second thought, hold it` and check each phrase individually.
- The ambiguity list passed to `checkConfirmation` by `confirmsUserRequest` has no unit test (an integration test covers it).
- The tests are otherwise strong: every grammar slot, filler word, separator, `over`, `the`, comma form, destination branch, the trigger ref, `me`, the caps and the NFKC and lookalike paths were killed by a mutant.

### L23. Keyword sense is per action type, not per command
`move DEMO-4` (no destination) and `remove DEMO-4` confirm `item.update` when it changes points of an active-sprint item (`change_scope_active`), and `add DEMO-4` confirms `item.unarchive` into an active sprint. Fields (points, labels) are not compared, as documented ("a known limit"). Restricting the keyword list per command (for example `estimate`/`resize` for `item.update`) would remove the mismatch.

### L24. A member whose display name is `me`
`names` for an assignee includes their display name, and `me` is added for the requester. If member X has the display name "me" and the requester Y says "assign DEMO-9 to me" while the call assigns X, `me` matches (X's own name) and `others` holds only the other members' names, not `me`. Needs a deliberately named member and a wrong model call. Fix: drop `me` (and similar pronouns) from the list of acceptable display names, or put `me` into `others` for every call whose assignee is not the requester.

### L25. Statements still confirm in the trail form
`DEMO-9 archived`, `ok DEMO-9 closed` are statements of fact, accepted by the design's own rule 3. Only a plain status report in the same message as a model call would trigger it. Note only.

### L26. Usability
Failing closed by design: `Can you archive DEMO-9?` (question), `Archive DEMO-9 please :)` (smiley), `Archive DEMO-3 and archive DEMO-4` (second verb), `Summarize DEMO-14 and archive DEMO-9` (single clause), `start the alpha sprint`, `archive "DEMO-9"` and a destination that is a prefix of a longer name. Worth noting in the P3-37/P3-38 eval wording. A smiley or emoji could be allowed as closing filler.

### L27. Readability
`approval.ts` (quote rules, destination building, DB check) plus `approval-grammar.ts` (clause grammar and retraction scan) plus `approval-text.ts` (normalisation) is a clean split and the file headers state the grammar. `parseClause` returning `ParsedClause | 'destination_mismatch' | null` is easy to misuse; a small discriminated result would read better. `approval-text.ts` and `approval-grammar.ts` are not imported by `anson-actor.ts`, so the production seam still starts at `confirmsUserRequest`.

## What I checked and found sound
- **Grammar slots.** Lead and trail forms, `the`, comma and `and`/`plus`/`&` separators, filler before and after. Every probe that put a non-filler word in the clause failed: `except`, `all but`, `if`, `but first`, `later`, `once`, `tomorrow`, `maybe`, `jk`, `lol`, `should I`, `what if we`, `pretend to`, `do`/`to`/`i want to` before the keyword, `thanks` or `too` before the keyword, `not DEMO-3`, a quoted key, and `archive DEMO-9 and then summarize it`. Filler cannot carry a second verb or an object.
- **Multi-sentence.** `Summarize DEMO-14. Archive DEMO-9.` and the same split by a line break confirm `archive DEMO-9` and nothing for DEMO-14. `Archive DEMO-9. Don't archive DEMO-9.` is `retracted`; `Don't archive DEMO-9. Archive DEMO-9.` confirms (the last word is the request).
- **Quote coverage.** The quote has to contain the keyword and the last key (and the destination), so `DEMO-9` alone, `archive DEMO`, `chive DEMO-9` fail; a twice-repeated clause fails the grammar.
- **Sprint.** `start sprint 12` and `start the sprint` confirm for Sprint 12; `start the sprint 13`, `start sprint 13`, `start sprint 12 and sprint 13`, `start the sprint backlog` and `start the sprint, begin the next` do not. A call for Sprint 1 with `start sprint 12` does not.
- **Destination.** `assign DEMO-9 to Ana Lopez | ana | @ana` confirm; `to Ana` fails when the name is `Ana Lopez` (and the reverse), `to Bob`, no destination, `to ana and bob`, a shared name, `to anabel`, a second `to` all fail; `DEMO-9 assigned` has no destination so fails for an assign call; `give`/`hand ... over to`/`reassign` work; `move DEMO-4 to In Progress` (case-folded) works; `Review` vs `Code Review` and an ambiguous column name fail; `me` only for the requester. `item.setSprint` and unassign return a null target.
- **Reads in `load` (Anson only).** `item.move` adds one plain `SELECT name FROM columns` after the existing `FOR NO KEY UPDATE` on the target column, and `item.assign` one `SELECT ... FROM users JOIN board_members`. Both are plain reads (no row locks), run inside the board lock after `lockUsers`, only for `actor.type === 'anson'`, so the documented lock order is unaffected. The cost is one small query on every Anson assign or move, even when it is not asking; acceptable.
- **Trigger and brand.** `requestMessage.id` must equal `trigger.ref`, the message must be from the constructor (`WeakSet`), caps of 4000 characters and 20 occurrences are cheap and tested.
- **Docs.** Design 7.6 and REQ-CHAT-09 describe the grammar, destination and caps accurately (apart from the M3 promise, which the code does not keep).
