# P3-18 review B (round 3): Anson memory commands and the 50-entry cap

Reviewer B. Round 2 had 1 MEDIUM (unassigned default-ignorable code points) and 3 LOW.

## Result: 0 HIGH, 0 MEDIUM, 2 LOW. Approved.

## What I ran
- `npx jest src/shared/commands/memory src/server/commands/memory test/integration/memory test/integration/isolation test/integration/proposals test/integration/reads`: 8 suites, 207 tests, all pass.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md`: 1570 of 1570 lines are CRLF. The text matches the code (default-ignorable set including the reserved ranges, budget 32, a flag counts once, Node 22/24 sentence, pending rules, backstop).
- Probes with `tsx` against `MemoryText` (deleted, no probe files in the repo).

## Round 2 findings
- **MEDIUM-1 (default-ignorable unassigned code points): fixed.**
  - Re-run of my all-code-points probe: of every `\p{Default_Ignorable_Code_Point}` placed between two letters, only U+200C, U+200D, U+200E and U+200F are accepted (the contextual characters; U+FE0F fails here because it needs an emoji before it). U+2065, U+FFF0-FFF8, U+E0080-E00FF and U+E01F0-E0FFF are refused.
  - `'Alex prefers mornings' + U+E0080 x 400`: refused.
  - Every default-ignorable, `Cf` and `Co` code point at the start, at the end, and between spaces: all refused except the contextual ones, which have the context rules. Nothing leaked.
- **LOW-1 (word-final ZWNJ/ZWJ, RLM next to a space, budget):** fixed. Urdu `کیا‌ آپ`, Malayalam `ന്‍ അവന്‍ ക`, `abc ‏ def` pass. A ZWNJ at the very end of the note, or a second ZWNJ right after a space (`a‌ ‌ b`), is refused. 32 ZWNJ pass, 33 fail.
- **LOW-2 (message), LOW-3 (comment):** fixed.

## Answers
1. **Hole closed:** yes (see above). The property is the same on Node 22 and 24, because Unicode defines `Default_Ignorable_Code_Point` over reserved ranges.
2. **Exhaustive test:**
   - It runs about 1.1 million code points through the schema in the "between letters" place and a sample (all non-visible ones, one in 101 of the visible ones) in four more places, and it checks what is stored, not only the accept/refuse flag.
   - It is independent in structure (it uses its own `isVisible`, a hand list of known blank characters, and checks the stored note for strangers), but it is not independent in its Unicode properties: it uses the same `Default_Ignorable_Code_Point`, `Cf`, `Co` and `Cs` classes. A wrong choice of property (not an implementation slip) would pass both. I covered that gap with my own probes above and found none.
   - One assumption is baked in and unchecked: non-default-ignorable unassigned code points count as "visible". They draw as a box in most fonts, but not on every platform (see LOW-1).
   - The 400 x U+E0080 test, the spread-payload test and the 6,000-note seeded loop would fail if the default-ignorable check were removed; I confirmed the behaviour from outside with my probe rather than by editing source.
3. **New word-final and space rules:** no channel beyond the budget. Every such character is counted in the 32, needs a letter or mark before it, a space plus more text after it (never at the note's end), and cannot be doubled. The budget therefore bounds the hidden data to 32 positions, each one of four characters; that is a few bytes at most, and the position is only readable to something that decodes offsets. Acceptable.
4. **Real text:** Thai, Devanagari with nukta, Korean, Vietnamese, Arabic with tashkeel, Persian, Hebrew with RLM, Bengali ZWJ, Hindi ZWJ, Urdu, Malayalam, keycaps, the three flags, CJK, accents, and all 19 of my emoji ZWJ sequences pass. `❤`+U+FE0F+ZWJ+`b` and a flag with a wrong name are refused, as intended.
5. **Node 22/24 note:** acceptable. The refused sets use properties that do not depend on assignment; the context rules use `\p{L}`, `\p{M}`, `\p{Extended_Pictographic}` and friends, which differ only for characters newly assigned in a later Unicode version (a joiner next to such a character can be refused on the older Node). That is a rare, dev-side-only case and the docs say what differs.
6. **Docs:** match; CRLF kept.

## Findings (LOW, none blocks)

### LOW-1: unassigned code points that are not default-ignorable are accepted without a limit
`src/shared/commands/memory.ts` (`NEVER_ALLOWED`)
They render as a visible box in common fonts, so a Member sees a run of boxes, which is the reason the rule allows them. If a platform draws nothing for them, they become a hidden channel with no budget. Consider counting `\p{Cn}` code points against the same 32 budget (cheap, and it keeps the Node-version note: a newly assigned character would then count too, never be refused).

### LOW-2: the exhaustive test shares its Unicode properties with the code
`src/shared/commands/memory-unicode.test.ts`
See answer 2. A short comment saying which assumptions are shared (default-ignorable, `Cf`, `Co`) and which are independent (the blank list, the stored-note check) would help the next reader. No code change needed.

## Verdict
Approved: 0 HIGH, 0 MEDIUM. Authorization, cap and duplicate rules, privacy, undo, API, tests and docs are sound, and the Unicode filter now closes the hidden-character hole while letting real multilingual text through.
