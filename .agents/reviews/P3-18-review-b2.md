# P3-18 review B (round 2): Anson memory commands and the 50-entry cap

Reviewer B. Round 1 had 1 MEDIUM (the Unicode filter) and 5 LOW.

## Result: 0 HIGH, 1 MEDIUM, 3 LOW. Not approved.

## What I ran
- `npx jest test/integration/memory test/integration/isolation test/integration/proposals test/integration/reads`: 5 suites, 163 tests, all pass.
- `npx jest src --testPathPatterns "memory|events"`: 94 suites, 3742 pass, 2 skipped.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md`: 1570 of 1570 lines are CRLF. The new text (contextual rules, 16 limit, pending rules, backstop, order) matches the code.
- Probes with `tsx` against `MemoryText` over every code point (deleted; no probe files in the repo).

## Round 1 findings
- **M1 (Persian, Hebrew, emoji refused):** fixed. Persian with ZWNJ, Hebrew with RLM, Hindi, Thai, Devanagari with nukta, Korean, Vietnamese, Arabic with tashkeel, Bengali ZWJ, the three flags, keycaps, and 19 emoji ZWJ sequences (gender, hair, skin tone, family, couples, `🧔🏽‍♂️`, `🏃🏿‍♀️‍➡️`, `🏳️‍🌈`, `👁️‍🗨️`) all pass. Blank-looking notes (only U+FE0F, only U+2800) are refused. 16 ZWNJ pass, 17 fail, so the budget works.
- **M1 (covert channel through ZWJ/FE0F):** closed for those characters (context rules plus the budget of 16, so at most 16 bits). But the round-2 change opened a new hole, MEDIUM-1 below.
- **L2 (pending bounds):** fixed and race-safe (see answer 2).
- **L3 (`memory` in `IDS_AND_COUNTS_ONLY`), L4 (race tests), L5 (order, role before query, backstop note):** fixed.
- **L1 (Node 22 vs 24):** the refusal no longer uses `\p{Cn}`, but see MEDIUM-1.

## Answers
1. **Filter.**
   - *Can the bound on the five contextual characters be beaten?* No. The count includes all five and U+2800, every one needs a flanking letter, emoji or mark, none may be doubled, and an edge is refused. Alternating ZWNJ between letters is capped at 16. Stacked `\p{M}` marks render (Zalgo is visible, I accepted 300 acute accents on one letter), and every invisible mark I know of (U+034F, variation selectors, Mongolian selectors, the Khmer vowels) is refused. The residual channel of 16 bits is acceptable; the visible-text channels (spelling, homoglyphs) cannot be closed by any filter.
   - *Real text:* passes, see above. Only the over-refusals in LOW-1.
   - *Node 22 vs 24:* the new code uses `\p{Cf}`, `\p{Co}`, `\p{Cs}`, fixed ranges and, for the context rules, `\p{L}`, `\p{M}`, `\p{N}`, `\p{P}`, `\p{S}`, `\p{Extended_Pictographic}` and `\p{Emoji_Modifier}`. The first group is stable. The second changes only for characters newly assigned in a later Unicode version (a new letter or emoji is "unassigned" on Node 22, so a joiner next to it can be refused there). That is a rare, dev-only edge and acceptable. The real gap is that dropping `Cn` leaves invisible unassigned characters through (MEDIUM-1).
2. **Pending rules:** the checks run in `load`, after the board lock, only for Anson's direct call (`actor.type === 'anson' && onBehalfOf === undefined`). A person's call and an accept never see them, so they cannot block a person. They free up on accept, reject, supersede or expiry. Races: my round-1 probe style plus the new `Promise.all` tests (same note from two runs, forget twice, last place at 49) all pass. One pending forget per entry can only delay Anson's own re-proposal, not a person.
3. **Docs:** match; CRLF kept.

## Findings

### MEDIUM-1: unassigned default-ignorable code points pass the filter, with no limit, so the tag-plane smuggling channel is open again
`src/shared/commands/memory.ts` (`isAlwaysHidden`, the removal of `\p{Cn}`; `FORMAT_OR_PRIVATE`)

Round 1 refused `\p{Cn}`, and Reviewer A's first MEDIUM (ASCII smuggling in the tag block) relied on it. Round 2 stopped refusing unassigned code points "because they show as boxes". That is not true for the default-ignorable ones: Unicode makes U+2065, U+FFF0 to U+FFF8, U+E0080 to U+E00FF and U+E01F0 to U+E0FFF default-ignorable even though they are unassigned, and renderers draw nothing for them.

Probe over all code points (`\p{Default_Ignorable_Code_Point}` placed between two letters): the schema accepts U+2065, U+FFF0-FFF8, U+E0080-E00FF and U+E01F0-E0FFF, 3,742 code points in total. The 16-character budget does not apply to them, because `contextProblem` only counts the five contextual characters and U+2800. So `'Alex prefers mornings' + '\u{E0080}'.repeat(400)` is accepted (confirmed). Mapping an ASCII payload to U+E0080 + code point gives the same smuggling as the tag block, which is invisible in the proposal preview, and the same attack as round 1: a poisoned run proposes it, a Member approves what they see, every later run reads it.

Fix, either one:
- Refuse `\p{Default_Ignorable_Code_Point}` in `isAlwaysHidden` except the five contextual characters and the tag characters that the flag rule handles. That property is the same on Node 22 and 24 because reserved default-ignorable ranges are part of its definition.
- Or keep `\p{Cn}` for the code points that are default-ignorable only (the ranges above).
Add a test for U+2065, U+FFF0, U+E0080, U+E00FF, U+E01F0 and U+E0FFF, between letters and at an edge, from a person and from Anson, and a test that the refused set equals every default-ignorable code point minus the five and the tags (a loop over the code points, so a future change cannot reopen it). Update the docs sentence "unassigned code points are not refused" to say default-ignorable ones are.

### LOW-1: a few real spellings are still refused
`src/shared/commands/memory.ts` (`contextProblem`)
- ZWNJ or ZWJ at the end of a word, followed by a space: Urdu `کیا‌ آپ` (ZWNJ before a space) and legacy Malayalam chillu `ന്‍ ` (virama, ZWJ, space) fail ("between two letters"). Allow the next character to be a space or the end for ZWNJ and ZWJ when the previous one is a letter or mark.
- An RLM or LRM with a space on both sides (`abc ‏ def`) fails.
- Emoji-rich notes hit the 16 budget quickly (a family emoji is 3 joiners): about 5 family emoji. Consider counting only the characters that are not part of a valid emoji sequence, or raise the budget to 24-32. This is a trade-off, not a bug.

### LOW-2: the budget is not shown in the error for U+2800 and the message wording
Minor: the message "must not have more than 16 joiners, selectors and direction marks" does not mention blank braille cells. Say "joiners, selectors, direction marks and blank cells".

### LOW-3: the duplicate rules for pending proposals compare `input->>'text'` of stored rows
`src/server/commands/memory.ts` (`pendingRememberTexts`)
Stored inputs are normalised by the schema, so this is right today. A system-created or older proposal row would not be, because `proposal.create` is not allowed for memory. No action needed except a comment that the rows are normalised because the schema ran when they were stored.

## Verdict
Not approved: MEDIUM-1 reopens the hidden-character hole that round 1 closed. The fix is one property check and a loop test; everything else in round 2 is correct and race-safe.
