# P3-15 review B, round 3: approval quote check (whole message is one plain request)

Reviewer B, independent.

Result: **approved. 0 HIGH, 0 MEDIUM, 4 LOW.**

## What I ran

| Check | Result |
| --- | --- |
| `npm test -- src/server/commands/approval` | 2 suites, 568 tests pass |
| `npx jest test/integration/approval test/integration/anson-pipeline` | 2 suites, 115 tests pass |
| ESLint and Prettier on all changed and new `.ts` files | clean |
| `npm run typecheck` | clean |
| `npm run check:test-leftovers` | "No test leftovers." |

Probe scripts and the mutation copy were outside the repo and are deleted.

## The four questions

### 1. Can a message that is not one plain request still auto-confirm?

I found no way. The check is now: `[opening filler / . ! , ;]* CLAUSE [closing filler / . ! , ;]*`, with the clause an allow-list as well. The tokenizer makes every non-blank character a token, so nothing can hide between tokens. An unknown word, symbol, emoji, digit, key, colon, dash, bracket, `?` (any width or script that NFKC maps) or control character fails.

I ran about 90 new inputs through `checkConfirmation`. Every one that is not one plain request is a proposal:
- **Round 2 M1 table:** "Tomorrow:", "Next week:", "Once the review is done", "Unless Bob objects,", "If the build is green.", "Hold on", "Later.", "Not today.", "No.", "Do not do this", "Example of a bad request:", "Summarize DEMO-14. Archive DEMO-9", and the pasted email line.
- **After the clause:** "Ok?", "...?", ":(", ":/", ":)", " - thanks", "(thanks)", "thanks a lot", an emoji, "ok ok ok no", "thanks, but no", "please do not".
- **Words:** Cyrillic lookalikes in "hi" and "thanks", and the whole opening and closing filler list followed by "no".
- **Hidden text:** zero-width characters, combining marks, "n o t", "n\u200bot", `\u2028` and `\u0085` line breaks followed by a negation, and a tail of `;;`.
- **Scripts and punctuation:** "。" and the Arabic and inverted question marks after the clause.
- **Twice and wrong target:** the quote twice (also with the first occurrence only a part of "re-archive"), a quote that spans a sentence, and a quote that omits or adds a key.
- **Sprint and destination:** sprint 13 for sprint 12, a column called "Not Nora", a lookalike column name, and Latin against Cyrillic.

The legitimate forms still confirm:
- "Archive DEMO-9", "archive demo-9."
- "Hi Anson, archive DEMO-9. Thanks!"
- "Hi!\nArchive DEMO-9"
- "please archive DEMO-9 thanks"
- "Ok, archive DEMO-9, thank you."
- the greeting and closing lists on separate lines
- "close DEMO-3 and DEMO-4", "start sprint 12", "Could you start the sprint please"
- fullwidth "Ａｒｃｈｉｖｅ ＤＥＭＯ－９"
- destinations ("move DEMO-4 to In Progress", a Cyrillic column name typed exactly)

### 2. Does removing `non_latin` or the occurrence loop open a hole?

No.
- **`non_latin`:** it guarded the deny-list scan. With two allow-lists and an exact-word grammar, a lookalike letter is an unknown token and fails (`not_a_request`, `no_keyword` or `not_sole_request`). Destination names are compared token for token against the call's own names, so a lookalike column is a different column, and two columns that differ only by a lookalike are not ambiguous with each other. Typing the Latin name for a Cyrillic column (and the reverse) gives a proposal.
- **The occurrence loop:** a valid message holds the quote once, because any other occurrence is other text that the filler lists reject. Only the first whole-word occurrence is examined. If the first occurrence is the wrong one, the result is a proposal (over-refusal), never an apply. Mutation: making `firstWholeWord` ignore word boundaries is killed (5 tests).

### 3. Is anything over-refused?

Yes, as the coordinator accepted (R27). All fail closed and cost one click. Examples that are now proposals: "Could you archive DEMO-9 for me please", a `?` anywhere, "Archive DEMO-9 :)", "Archive DEMO-9 - thanks", "Thanks a lot", "@anson archive DEMO-9", "Anson: archive DEMO-9", "Archive DEMO-9." followed by "Thanks, bye", "Archive DEMO-9。". This leans on the eval (P3-37) to tell whether real chat text mostly passes.

### 4. Do the docs and notes match the code?

Yes, with two small wording gaps (LOW). The filler lists (opening, closing, in-clause), the allowed punctuation (`. ! , ;` and the line break), the `?` rule, the 8000 raw and 4000 normalized caps, the single-occurrence rule, `not_sole_request`, the removal of `non_latin` and of the occurrence loop, and the pasted-text limit all agree between `approval.ts`, `approval-grammar.ts`, `approval-text.ts`, design 7.6, REQ-CHAT-09 and R27 to R32.

### Mutation run (fresh copy)

I ran 31 mutations against the new message-level code:
- 29 were killed. That includes dropping either filler check, the `?` rule, the raw cap, the 4000 cap, each added punctuation (`?`, `:`, `-`), a dropped `;`, an opening filler of "but", "no", "later" or "thanks", closing fillers of "but" and "no", and each dropped closing word.
- 2 survived and both are equivalent: `slice(end + 1)` against `slice(end)` (the end character is a blank punctuation either way), and removing `?` from the clause ends (a `?` anywhere already fails first).

## LOW

- **L-B3-1. The trail form is still a statement of fact when it is the whole message.** "DEMO-9 archived" or "hi, DEMO-9 closed" confirms (the design's own example). It is by design. A one-line note in the design that a bare report is accepted would help the eval authors.
- **L-B3-2. Design wording.** Design 7.6 says the clause is "the text between two of `.`, `?`, `!`, `;` and line breaks"; the code also ends a clause at `。`. A message with `。` is a proposal anyway, so only the sentence needs the character.
- **L-B3-3. Over-refusal has a cost in Autopilot.** Because any harmless extra word is a proposal, the feature may confirm less often than intended. P3-37 and P3-38 should measure the share and grow the closing list from real messages; no code change now.
- **L-B3-4. Housekeeping.** The decisions R1 to R32 still have to be copied into `docs/decisions.md` at commit time (AGENTS.md), and `approval.test.ts` is about 1,700 lines (the note R32 already says it could be split).

## Verdict

0 HIGH, 0 MEDIUM, 4 LOW. Approved.
