# P3-15 review A (round 1): approval quote check

Verdict: **not approved**. 0 HIGH, 1 MEDIUM, 10 LOW.

Run results (all on the working tree):
- `npx jest src/server/commands/approval`: 114 passed.
- `npx jest test/integration/approval test/integration/anson-pipeline`: 81 passed (real Postgres).
- eslint on the changed files: clean. `prettier --check`: clean. `npm run typecheck`: clean.
- `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a copy outside the repo (42 mutants of `approval.ts`, unit tests only): 39 killed. The 3 survivors are discussed under "Tests".

## MEDIUM

### M1. The coder's "a number after `sprint` points at another sprint" guard is defeated by quoting less (approval.ts, `generic` in rule 4)

Decision note: "the bare word 'sprint' does not count when a number follows it". The code only looks at the token after `sprint` **inside the quote**. The quote only has to be a whole-word substring of the message, so it can stop before the number. Probe against the real implementation:

```
quote "start the sprint", message "Please start the sprint 12", sprint named "Sprint 1"  => {confirmed:true}
```

So when the user names one sprint and the model starts another planned one, it applies in Autopilot. The user asked for a different sprint than the call's. That is the case rule 4 exists to stop, and the stricter addition only works when the model happens to quote the number. The unit tests only pin the number inside the quote (`start sprint 13`), so the gap is not tested.

Fix: for the generic "sprint" path, look at the message occurrence of the quote. A quote occurrence followed by a digit or a name-like word that is not this sprint's name does not count. Or: when the message has any `sprint <digits>` token, require the exact name. Add a test with the truncated quote.

This is MEDIUM rather than HIGH because design 7.6 rule 4 itself lets "start the sprint" confirm any sprint. The defect is that a stricter documented rule does not hold, and sprint start commits scope.

## LOW

### L1. Keyword distance is one word looser than the literal text of rule 3
Design: "at most 4 words before the target key". The code allows 4 words *between* the keyword and the key, so the keyword is the 5th word before the key. The unit test `allows the keyword up to 4 words before the key` pins `archive one two three four DEMO-9`. The notes defend the reading with rule 4's "at most 2 words between", and the plan text does use "before" loosely ("start the sprint" has the keyword before and the noun after). It is a genuine ambiguity, and the decision is recorded, so it is not a MEDIUM. Because the check should fail closed, I would take 3 between (the keyword is one of the 4 words before the key) and pin the boundary in the design with an example. The design owner should pick; the current reading is not wrong, just the permissive one.

### L2. Zero-width, soft-hyphen and homoglyph characters hide a negation in the message
NFKC does not remove U+200B or U+00AD and does not fold Cyrillic lookalikes. Probes (message / quote `archive DEMO-9`, all confirmed):
- `Don\u200b't archive DEMO-9`
- `Don\u00ad't archive DEMO-9`
- `do n\u043et archive DEMO-9` (Cyrillic о)

The prefix-negation extra and the in-quote negation both miss these, since `\u200b` splits the token to `don` / `t`. The fail-closed side works: `arch\u200bive`, `DEMO\u200b-9`, en dash and Cyrillic in keywords or keys all fail. It needs a message with hidden characters (for example pasted text), so LOW. Cheap fix in `fold`: strip `\p{Cf}` (and `\u00ad`) and treat messages that contain letters from mixed scripts in one word as non-matching. Add a test.

### L3. Nothing after the quote is read, so questions and later retractions confirm
`Should I archive DEMO-9?` with quote `archive DEMO-9` confirms. So does `archive DEMO-9, actually no, do not`. Contractions other than `don't` (`won't`, `can't`, `shouldn't`) are not negations. All of this follows 7.6 as written (negation counts before the keyword only), so LOW. P3-20 and P3-23 should tell the model to quote only direct requests. Consider refusing when the clause's terminator is `?` or when the clause continues with a negation.

### L4. A multi-key call is satisfied by one keyword for all keys
`archive DEMO-9 and summarize DEMO-14` with call keys {DEMO-9, DEMO-14} confirms (3 words between). It needs a call that really touches both keys, which today is only `archiveChildren`. It matches the design's rule 3 distance, so LOW. A per-key "no non-keyword verb between" rule would be stricter.

### L5. The key set is the only thing compared
Assignee (`assign DEMO-9 to Ana` vs a call that assigns Sam), move destination (`move DEMO-9` vs a move into Parking Lot) and points are not compared with the quote. This is the design's model (keys and sprint name only), so LOW. Worth one line in 7.6 so it is a known limit.

### L6. A DB error inside `requesterMayApprove` is caught, but the transaction is then aborted
The `catch` returns the empty set (a proposal), as required. A failed statement leaves the Postgres transaction aborted, so the `proposals.create` that follows fails with an internal error instead of storing the proposal. The queries are two plain SELECTs on a validated UUID, so it is unlikely. Either wrap the two reads in a savepoint or note it in the decisions.

### L7. Rule 4 order is stricter than the design
Design: the word "sprint" with at most 2 words *between it and the keyword*. The code accepts the keyword before `sprint` (up to 2 between) or directly after it, but not `sprint ... start` with 1 to 2 words between. Fail-closed, and all design examples pass. Note only.

### L8. Missing or weak tests
- Survived mutants: `.create` guard removed (equivalent: `item.create` has no `approvalTarget`, so the guard is redundant defence); `isAdmin: true` (equivalent: `membershipRole` is what is checked); the prefix terminator set without `。` and `…` (no test has a negation before `。` or `…`).
- No test for M1 (truncated quote), L2 (hidden characters) or L3 (question).
- Test titles and acceptance: `two-request-quote` (both the `"DEMO-14 and archive"` form from the plan and the `"DEMO-14 and archive DEMO-9"` form from the design), wrong item, missing quote, tool-result text, negation (10 forms plus the cut-out form), multi-item, create and `draft_story` never, `remember` never, requester roles (Viewer, outsider, removed, inactive, Admin non-member, Anson, unknown id, other board), Supervised, `schedule`, `event`, and the "no DB read when nothing asks" test all exist and assert the right `reason` code or outcome.

### L9. The `requestMessage` contract is by convention, not by type
`Actor.requestMessage` is a plain optional `{id, userId, text}` and `confirmsUserRequest` a plain string. Nothing in the types stops a later caller from filling `text` with a comment or tool result. What does hold today: nothing sets either field (grep finds only the type and `approval.ts`), command inputs are strict Zod schemas that cannot carry them, and the check reads them only from the actor. Tasks that must fill them: **P3-20** (agent loop) or **P3-27** (chat service, which starts the run with the stored user message) builds `requestMessage` from the stored `anson_messages` row of role `user` of the current conversation; **P3-23** (write tools) strips the `confirmsUserRequest` argument before Zod and puts it into that call's actor, with the tool description; **P3-37** owns the real-model eval `confirm-quote-two-item-message`. Each needs a test that a tool result or comment can never end up in `requestMessage.text`. A branded constructor (for example `userRequestMessage(row)`) would make this structural.

### L10. Notes
- `.agents/notes/P3-15-decisions.md` names "the tool layer (P3-27)"; the write tools are P3-23 (P3-27 is the chat service). Fix before the notes are merged into `docs/decisions.md` (AGENTS.md requires the decisions there; the notes file is the staging place, as in earlier tasks).
- I ran the mutation copy under the shared scratchpad directory `mut`, which already existed (rm reports it busy; its contents are removed and the `node_modules` junction was deleted first). Nothing in the repo was touched.

## Checklist answers

1. **Four rules.**
   - Rule 1: matches. Terminators `. ? ! ;` and newlines are refused after NFKC (so full-width forms count), plus `。` and `…`. Length is 4 to 120 on the normalized quote (tests at 3/4 and 120/121). Whole-word containment in the normalized message is stricter than "found", fail-closed. Message line breaks become clause boundaries.
   - Rule 2: exact set equality on key-shaped words (`[a-z][a-z0-9]{1,5}-\d+` matches `BOARD_KEY_PATTERN`). Sprint calls need no key in the quote. Repeated keys count once. `DEMO-140` ≠ `DEMO-14`.
   - Rule 3: keyword lists match the design, with `complete` added (below). Every key needs a usable keyword beside it. Negation words: the design's seven plus `dont`; checked before the keyword in the quote. Distance: see L1.
   - Rule 4: exact name, or generic `sprint` with at most 2 words between. Generic `sprint` elsewhere does not count (tested). See M1 for the number addition.
   - Stricter additions: negation in the message clause before the quote (good, and tested; it does not cover L2) and `dont`: both fail closed and are fine. The bare-`sprint`-plus-number rule is the M1 defect. `complete_sprint: complete` is needed (rule 4 names "complete sprint" as a positive case, and `complete_sprint` can be set to ask) and the design edit is accurate. Without it an Owner's `ask` on `complete_sprint` could never apply.
2. **Normalisation.** NFKC, case fold, curly apostrophes, whitespace and NBSP collapse all tested. Key case is handled (`demo-9` vs `DEMO-9`, `targetKeys` folded). `DEMO-9s`, `archive_DEMO-9`, `DEMO-90` fail. Non-breaking hyphen (U+2011) works through NFKC; en dash fails closed. Zero-width and homoglyph: L2.
3. **`approvalTarget`.** `item.archive` and `item.unarchive` use the same `affected(...)` list as `run`, so descendants touched with `archiveChildren` are named (unit test and integration test with parent plus child). `item.move`, `item.setSprint`, `item.update`, `item.assign` name the one item; `sprint.start` and `sprint.complete` name the sprint. Every other Anson-allowed command (`item.create`, `item.rank`, `item.toggleCriterion`, `item.link/unlink`, `comment.*`, `sprint.create/update/setCapacity`) has no target, so the check returns the empty set and it always proposes. `sprint.update` (which can be `change_scope_active`) is in that group. Verified by the "names no target" tests and by the pipeline default.
4. **Never-confirmed types.** `draft_story`, `create_task`, `remember`, `update_style_guide` are in `NEVER_BY_QUOTE` and have no keyword row; any create name is refused first and has no target; `remember` is also refused by the resolver. Unit and integration tests cover warm-up, create-in-active-sprint and mixed types.
5. **Requester.** Order: trigger and message, create guard, never-types, target, per-type text check, then (only if something passed) the two reads: active human user, then `loadBoardContext` with `isAdmin:false`, same board id, role `member` or `owner`. Viewer, removed, inactive, Admin non-member, Anson, other-board member, non-UUID all propose (integration). No lock taken. Seam gating (`mayBeApproved` in `gateAnson`) means no DB reads when nothing asks, and the integration test asserts it.
6. **Failure falls back to propose.** Every failure returns the empty set; whole body is in try/catch. See L6 for the aborted-transaction edge.
7. **Source of `requestMessage`.** Not wired; L9.
8. **Test quality.** Good: 114 unit and the integration tests assert the failure reason code, not only the boolean. Gaps in L8.
