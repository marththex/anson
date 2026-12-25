# P3-18 review A (round 3, delta check)

## Result: 0 HIGH, 0 MEDIUM, 3 LOW. Approved.

## What I ran
- `npx jest src/shared/commands/memory src/server/commands/memory test/integration/memory test/integration/isolation test/integration/proposals test/integration/reads`: 8 suites, 207 tests, all pass.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md`: 1570 lines, 1570 CRLF.
- Probes, both deleted (`git status` shows none): the schema against about 40 inputs, and an integration probe of the pending rules.

## Round 1 and round 2 conclusions
They still hold. I re-read the changed files: `src/shared/commands/memory.ts`, `src/server/commands/memory.ts`, `src/server/api/memory.ts` and `src/server/commands/events.ts`.
- **Approval paths.** Unchanged: the resolver, `writerOf`, `executeCommand` refusing a caller-supplied `onBehalfOf`, and the internal undo commands having no route.
- **Reason redaction.** Unchanged, and the redaction tests still pass.
- **Cap.** The active cap is still checked in `load` under the board lock, on direct, accept and undo-restore paths.
- **Order of checks.** In the memory route, the role check now comes before query validation, so a Viewer learns 403 whatever the query. That is better than before.
- **`'memory'` in `IDS_AND_COUNTS_ONLY`.** `insertEvents` now rejects free text in memory event payloads. This is a good backstop. The payloads use only enum codes (`working_agreement` is 17 characters of the allowed pattern) and numbers.

## Unicode filter probes
Refused:
- ZWSP, word joiner, soft hyphen, invisible operators, deprecated format characters, the Arabic letter mark, Hangul fillers, FFF0, E0080, U+1D159, the CGJ, Mongolian selectors, a tag character with no flag base, and a tag with a bad name.
- A lone ZWJ and a lone braille blank (a note must have a visible character).
- 33 ZWNJs (the budget); 32 are accepted.
- A ZWNJ or ZWJ at the edge of the text or next to `<`.
- VS16 after a letter, and LRM or RLM at an edge.

Accepted, as designed:
- ZWJ between emoji or letters.
- The England flag.
- A keycap sequence.
- A blank braille cell inside text.
- Unassigned, non-ignorable code points.
- LRM next to a space or a letter.

The probe results match the documented rules.

## The specific checks you asked for
1. **LOW-1 (ZWJ) is resolved for ZWJ.** `<` + ZWJ + `/team_notes>`, `a<` + ZWJ + `/team_notes>`, and `a</` + ZWJ + `team_notes>` are all refused, and so are the ZWNJ and VS16 variants. **A residue remains** (LOW-1′ below): `<` + LRM + `/team_notes>` is accepted, because LRM is allowed next to punctuation, and `escapeForTeamNotes` does not neutralise it.
2. **Pending rules cannot block a person or an accept.** All three rules run only when `actor.type === 'anson' && onBehalfOf === undefined`:
   - in `remember`'s `load`, the rules are no duplicate pending text and active plus pending below 50;
   - in `forget`'s `load`, the rule is one pending forget per entry.

   A person's call and the accept's child context are skipped. I confirmed it: with a pending `Beta note` proposal, a person's own `remember` of `Beta note` was applied, and the later accept of the proposal failed with `invalid_state` as a duplicate. That is the existing duplicate rule and the proposal stays pending. Accepting a pending forget worked. A second Anson forget of an entry that already has a pending forget was refused, for lower-case and upper-case ids.
3. **Docs match the code.** Design §4.3 and §7.5 describe the contextual rules, the pending rules and `escapeForTeamNotes`. design.md is CRLF throughout.

## Findings (all LOW)

### LOW-1′: invisible characters that remain allowed can split a delimiter
`src/shared/commands/memory.ts` (`contextProblem`, the LRM/RLM branch), `src/server/domain/memory.ts` (`escapeForTeamNotes`)

`<` + LRM + `/team_notes` is stored as typed, and `te` + ZWNJ + `am_notes` is also accepted (ZWNJ between two letters). `escapeForTeamNotes` matches neither. Whether a model reads such text as a closing tag is speculative, and the 32-character budget bounds it.

**What P3-21 must still do:**
- Escape using a pattern that allows any of U+200C to U+200F and U+FE0F between the characters of `<`, `/` and the tag name. Alternatively, match against a copy with those characters removed and escape the original at the same offsets.
- Apply the same function to the approver's display name, `kind` and `source`. The design's block (§7.5) puts `approved by <name>` inside the block, and a display name is person-controlled text.
- Entities, full-width `＜`, and look-alike letters (Cyrillic) are still not neutralised. They are model-level, not parser-level, so the safest defence is a per-prompt random delimiter in place of the fixed `team_notes` tag.
- Strip all Cf characters again when building the block, as defence in depth against a row written outside the command.

### LOW-2: Unicode data version dependence
Unassigned, non-ignorable code points are accepted and the default-ignorable ranges are listed by property. The coder notes that these properties do not change between Node 22 and 24. I could only run Node 22 here, so I did not verify Node 24.

### LOW-3: pending rules compare stored text, not freshly normalised text
`pendingRememberTexts` reads `input->>'text'`. This relies on the pipeline having normalised it before storing, which it does (the schema runs before the proposal is stored). A row inserted by another path would not be normalised. This is documented in the code, and no such path exists.
