# P3-15 review A (round 5): approval quote check

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 6 LOW (none blocking).

Run results (working tree):
- `npx jest src/server/commands/approval` (`approval.test.ts`, `approval-check.test.ts`): 510 passed.
- `npx jest test/integration/approval test/integration/anson-pipeline`: 103 passed (real Postgres).
- eslint and `prettier --check` on `src/server/commands`, `test/integration`, `docs`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a fresh copy outside the repo (17 mutants: the after-clause filler check, the clause scan, punctuation, each filler word, the keyword intersection, a wrong keyword added to each command): all killed. The copy and its `node_modules` junction are deleted; the repo is untouched.

## M3 is closed
`onlyFillerAfter` makes the text after the quote's clause an allow-list (punctuation, blanks, thanks, thank you, thx, please, ok, okay, cheers, great, perfect). Probes, call {DEMO-9}, `archive_item`, tail after `Archive DEMO-9.`, all refused as `retracted`: Oops/wrong item, Just kidding, jk, Leave it as is, Keep it for now, But first check with Bob, Only if the tests pass, Maybe, Perhaps later, Later, Not yet, Let me think, Belay/Strike/Scrap that, Pause, Postpone, Hold that thought, Disregard/Revert that, Wrong ticket, I changed my mind, That was a mistake, Ignore this, On reflection leave it, Actually, Hmm, Wait, Sorry, Cancel, Undo, Check with Bob first, Forget it, Never, No, `Thanks, but no`, `Thanks but wait`, `Ok, wait`, `Great, now summarize DEMO-14`, `Please wait`, an emoji, a cross mark, `thx jk`, `Thank you. Actually`, symbols (`+`, `<3`, `~`, `|`, `^`, `$`, a backtick, `=)`), a digit, and the same forms on the next line. Plain tails still confirm: `Thanks`, `Thanks!`, `thank you`, `thx`, `Please`, `ok`, `Okay?`, `cheers`, `Great.`, `Perfect!!!`, `Thanks, please.`, `...`, no tail, a following line `thanks`, and `Summarize DEMO-14. Archive DEMO-9. Thanks`. Each filler word has a killing test.

## Per-command keywords
`ApprovalTarget.keywords` (typed union) is intersected with the action type's keywords, an empty result is `no_quote_path`, and a test pins that each command's keywords belong to its types and that every type of the call has one.

| Command | Keywords | Types it can ask | Result |
| --- | --- | --- | --- |
| `item.archive` | archive, remove, close | `archive_item` (all three), `change_scope_active` (only `remove`) | `remove DEMO-9` confirms both in an active sprint; `archive DEMO-9` confirms only `archive_item`, so it proposes there. Right sense. |
| `item.move` | move | `change_scope_active` (and `move_item`, no row) | `move DEMO-4 to <column>` with destination. Right. |
| `item.assign` | assign, reassign, give, hand | `assign`, `reassign_in_progress` | With destination. Right. |
| `item.update` | estimate, resize | `change_scope_active` (points of an active-sprint item) | `move`, `remove`, `add DEMO-9` now refused (`no_keyword`). Right. |
| `sprint.start` / `sprint.complete` | start, commit, begin / complete | `commit_sprint` / `complete_sprint` | Right. |
| `item.unarchive`, `item.setSprint`, unassign | none | `edit_fields` + scope, `plan_sprint` or scope, `assign` | No quote path (`null` target); always a proposal. |

Every other Anson-allowed command (`item.create`, `item.rank`, `item.toggleCriterion`, `item.link`, `item.unlink`, `comment.*`, `sprint.create`, `sprint.update`, `sprint.setCapacity`) has no `approvalTarget` and no keyword row for its types, so it always proposes (verified against the registry list and the existing tests). No command has a keyword of the wrong sense.

## Regressions
None found. Round 4 results all hold: grammar slots, destination and `me`, sprint forms, trigger ref, brand, caps. `me` is now ambiguous when any name (a display name) folds to `me`, so the L24 case is closed (killed by a test).

## LOW (non-blocking)
- **L28.** Messages with several requests: because the tail must be filler, only the last plain request of "Archive DEMO-3\nArchive DEMO-4" can apply; the earlier one proposes. Consistent and safe, but surprising; say so in the eval wording.
- **L29.** `Thank you very much`, `thanks a lot`, `cheers mate` fail (allow-list is small); `Thanks :)` and `Thanks :(` pass as punctuation. Cosmetic.
- **L30.** In an active sprint `archive DEMO-9` always proposes; only `remove DEMO-9` applies (both asking types must be confirmed). Documented, arguably a design question.
- **L31.** `estimate DEMO-9` confirms an `item.update` for any new points value and any other fields in the same call; fields are not compared (known limit, documented).
- **L32.** The text before the quote's clause is unconstrained: an earlier hedge that governs the later sentence ("Hold on, I am checking. Archive DEMO-9.") confirms. The last sentence wins, which matches how people write, so left as is.
- **L33.** The trail form `DEMO-9 archived` is a statement; it is the design's own rule 3.
