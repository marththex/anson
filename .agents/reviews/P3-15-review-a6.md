# P3-15 review A (round 6): approval quote check, whole message is one plain request

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 6 LOW (none blocking).

Run results (working tree):
- `npx jest src/server/commands/approval` (`approval.test.ts`, `approval-check.test.ts`): 568 passed.
- `npx jest test/integration/approval test/integration/anson-pipeline`: 115 passed (real Postgres).
- eslint and `prettier --check` on `src/server/commands`, `test/integration`, `docs`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a fresh copy outside the repo (28 mutants of the new rule: before and after filler checks off, the `?` check, both caps, the retraction scan, whole-word search, every punctuation token of the blank set, each opening and closing filler word, `would you` back, an opening or closing word added, the allow-list loop skipping unknown tokens): 27 killed; the survivor is L34. The copy and its `node_modules` junction are deleted; the repo is untouched.

## Is there any way left for a message that is not one plain request to confirm?
I found none. The rule: text before the quote's clause may hold only `hi hey hello anson please ok okay` and `. ! , ;`; text after only `thanks thank you thx please ok okay cheers great perfect` and the same four marks; the clause itself must parse; any `?` fails; the quote occurs once. Probes (call {DEMO-9}, `archive_item`):
- Refused `not_sole_request`: `Tomorrow:\nArchive DEMO-9`, `Summarize DEMO-14. Archive DEMO-9.`, `Archive DEMO-9. Summarize DEMO-14.`, `Hold on. Archive DEMO-9`, `Wait. …`, `Maybe. …`, `Bob said no. …`, `Not sure.\n…`, `Thanks. Archive DEMO-9.`, `Great. …`, `Then. …`, `And. …`, `Also. …`, `Now. …`, `Archive DEMO-9. Too.`, `Archive DEMO-9. Now.`, `Archive DEMO-9. Can you.`, `Archive DEMO-9; archive DEMO-9`, `Archive DEMO-9. Archive DEMO-9.`, a Cyrillic `Wаit`/`оk`, a zero-width character before `Wait`, a braille blank or ideographic space plus an emoji, a second request on the next line or after `and`.
- Refused as `question`: any `?` including full-width, `﹖`, `⁇`, `⁈`; refused `not_a_request`: `Please: …`, `(Archive …)`, a quoted request, `Hi Anson - …`, `Cheers, archive DEMO-9`, `Perfect archive DEMO-9`, an Arabic `؟`, a Cyrillic `Аnson`.
- Filler that is a keyword or target: `Archive. DEMO-9.` (quote not in one clause), `Then\narchive DEMO-9\nand also`, `Archive DEMO-9\nand DEMO-3`, `Archive DEMO-9. And DEMO-3.`, `DEMO-9 archived. DEMO-3 archived` are all refused. The trail form `DEMO-9 archived`, `Hi. DEMO-9 archived. Thanks`, `please DEMO-9 archived thanks` confirm (the design's own form).
- Odd characters: zero-width, soft hyphen, variation selectors and combining marks are removed before comparison; every other symbol, digit, private-use or invisible letter is a token outside the filler lists and fails. Punctuation outside `. ! , ;` fails in the opening and closing text; inside the clause it fails the grammar.

## Did removing `non_latin` or the occurrence loop open a hole?
No.
- With an allow-list, a lookalike letter in any filler, keyword, key or "to" is an unknown token (`not_a_request`, `no_keyword` or `not_sole_request`), so the deny-list guard is no longer needed. Probes: `Wаit`, `оk`, `Аnson`, a zero-width `Wait`.
- Names and destinations: a destination is matched whole and exactly after folding, so a Cyrillic-lookalike member name matches only a message that types the lookalike; `Assign DEMO-9 to Ana` for a call whose assignee is the lookalike `Аna` is `destination_mismatch`; for the real `Ana` it confirms even when a lookalike member exists (`others` holds the different spelling). A member or column named `Not Ana`, or holding a retraction word, is refused (`retracted`). A name equal to a filler word (`Thanks`, `ok`) confirms only when typed in full as the name.
- `firstWholeWord` returns the first whole-word occurrence and `messageFailure` derives the clause from that same offset. A message holding the quote twice has the other occurrence in text that must be filler, so it fails whichever one is picked (`Archive DEMO-9. Thanks. archive DEMO-9`, `Unarchive DEMO-9. Archive DEMO-9`, `Archive DEMO-9s. Archive DEMO-9`).
- Caps: raw 8000 and normalized 4000 (both mutants killed); `firstWholeWord` is linear in the message.

## Over-refusal
`Hi Anson, archive DEMO-9. Thanks!`, `Hi Anson, archive DEMO-9`, `Hi Anson.\nArchive DEMO-9\nThanks`, `archive DEMO-9`, `Please archive DEMO-9.`, `Hello! Please archive DEMO-9, thanks`, `Hey Anson,\n\nplease archive DEMO-9.\n\nThank you!`, `ok. archive DEMO-9. thx`, `Anson, archive DEMO-9 please`, `Hi Anson, can you archive DEMO-9 please. Thanks!`, `Please. Archive DEMO-9. Cheers.`, `Okay, now archive DEMO-9, thanks.`, `Hi Anson… archive DEMO-9` all confirm. Sprint (`Hi Anson, start the sprint. Thanks!`), move, assign and trail forms still confirm. What is refused: see L35.

## Docs and notes
- design 7.6 and REQ-CHAT-09 describe the rule as implemented: opening and closing lists, allowed punctuation, `?` anywhere, 8000/4000 caps, first occurrence only, keywords per command, `not_sole_request`. The retraction-word list in the design matches `RETRACTION_WORDS` and its phrases.
- Notes R27 to R32 match the code (R21 and R26 are marked as amended by R27). The notes still have to be copied to `docs/decisions.md` at commit time (R32 says so).
- `docs/design.md` line endings: the working copy is **CRLF on all 1560 lines** (uniform, no mixed endings) while HEAD is LF; `core.autocrlf=true` with `.gitattributes` `* text=auto eol=lf` means git warns on every touch and normalises to LF when staged. `git diff -- docs/design.md` is clean: 3 inserted and 2 removed lines, no whole-file rewrite. `docs/requirements.md` is LF throughout (1029 lines) and its diff is one line. So the CRLF is preserved and nothing is converted by the coder's change.

## LOW
- **L34.** Test gap: adding `wait` (or another retraction word) to the opening filler list is not caught by any test; `Wait. Archive DEMO-9` passes only because the word is not listed. Add one `it.each` over opening retraction words (wait, no, not, hold on, maybe, never mind) that must give `not_sole_request`.
- **L35.** Over-refusals worth knowing for the eval wording: `Hi Anson, archive DEMO-9, ok` (a comma then `ok` inside the clause; `ok` is closing filler only as its own sentence), `Thanks Anson, archive DEMO-9`, `Archive DEMO-9 :)`, `Hi Anson - archive DEMO-9`, any message holding two requests, a closing line longer than the list. All end in a proposal.
- **L36.** The closing filler inside the clause (`please now too thanks thank you`) and in later sentences (`thanks thank you thx please ok okay cheers great perfect`) are two lists; one list would be simpler to explain.
- **L37.** Trail form `DEMO-9 archived` is a statement; design-sanctioned.
- **L38.** CJK full stop `。` ends a clause but is not in the blank set, so `Hi。 archive DEMO-9` is refused (fail closed).
- **L39.** `docs/decisions.md` is still not updated; the notes must be merged at commit.
