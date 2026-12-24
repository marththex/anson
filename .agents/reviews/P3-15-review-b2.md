# P3-15 review B, round 2: approval quote check (allow-list grammar)

Reviewer B, independent. I did not read the review A files; the findings below come from my own probes.

Result: **not approved. 0 HIGH, 1 MEDIUM, 8 LOW.**

The rewrite closes all three round 1 MEDIUM issues. One new MEDIUM remains: the text *before* the quote's clause is not examined at all, and the design says so on purpose.

## What I ran

| Check | Result |
| --- | --- |
| `npm test -- src/server/commands/approval` | 2 suites, 510 tests pass |
| `npx jest test/integration/approval test/integration/anson-pipeline` | 2 suites, 103 tests pass |
| ESLint and Prettier on every changed and new `.ts` file | clean |
| `npm run typecheck` | clean |
| `npm run check:test-leftovers` | "No test leftovers." |

### Round 1 bypass list, re-run

Every round 1 input that confirmed now returns a proposal:
- except, other than, rather than, unless, skip, avoid;
- didn't, haven't, nor, nothing;
- should I, what if, whether;
- scratch that, "sorry I meant";
- "I already archived";
- "archive DEMO-9. never mind", "Actually, do not.", the next-line "actually no", "...hmm not sure";
- "start sprint planning", "sprint starts", "start sprint beta", "start sprint five", "complete sprint review notes", "start the whole sprint", "begin the sprint review".

The reason codes are `not_a_request` or `retracted`. The plain requests still confirm:
- "Archive DEMO-9"
- "Please close DEMO-3 and DEMO-4"
- "Start sprint 12" (target "Sprint 12")
- "please start the sprint"
- "DEMO-9 archived"
- "Archive DEMO-9. Thanks!"
- "complete the sprint"
- the Oxford list "archive DEMO-3, DEMO-4, and DEMO-5"
- "move DEMO-4 to In Progress", "assign DEMO-9 to @ana", "hand DEMO-9 over to @ana"

### Other probes (about 170 triples)

Held up:
- Grammar: duplicate keyword, "the the", "and and", a missing separator, a range, a trailing "and", a key glued to another key, and a markdown quote (`>`), bullet, strikethrough or numbered list all fail.
- After the clause: a digit, `+1`, `%`, `_no_`, `ok-not`, an emoji, Cyrillic or Arabic lookalikes, a zero-width space, a combining dot and a second key all fail.
- Sprint slot: "start sprint alpha", "start sprint 13" for Sprint 12 and "sprint 12 started" fail.
- Destination slot: a wrong column, no destination, a quote that stops before the destination, a prefix of a name, "In Progress Review", two columns with the same name, a column called "Not Started", "me" for a non-requester, "everyone" and "to Ana and Bob" fail.
- Per-command keywords: "remove DEMO-9" and "move DEMO-9" do not approve a points change; "estimate DEMO-9" does.
- Caps: a 5,000,000-character message returns in 263 ms (`message_length`); a 3,994-character message with 266 repeats of the quote takes 7 ms; 3,000,000 combining marks take 89 ms. No quadratic case remains.

### Mutation run (fresh copy outside the repo)

I ran 98 mutations against the unit tests. 83 were killed. 15 survived:
- 8 are equivalent or redundant:
  - `slice(end + 1)` instead of `slice(end)`;
  - the key-set size check and the key-subset check, each alone;
  - the destination `undefined` guard;
  - the second key comparison;
  - the empty destination name filter;
  - the `.create` guard and `isAdmin: false`.
- 3 are one-sided formatting redundancies: one of the two `FORMAT_CHARS` removals, the apostrophe map before NFKC, and `actually` in the retraction list (the grammar fails the word anyway).
- 4 show test gaps:
  - Widening `KEY_WORD` from 6 to 8 prefix characters survives.
  - Adding `but` to the lead, closing or after fillers survives.
  - Removing the empty-name guard of the sprint reference survives.
  - Dropping the longest-first sort of phrases survives.

The tests are strong. The gaps are LOW.

---

## MEDIUM

### M1. The text before the quote's clause is unconstrained, so a condition or hold in an earlier sentence or line is ignored

`onlyFillerAfter` makes everything *after* the clause an allow-list. Everything *before* it is not examined (design 7.6: "text before the clause is not examined"). A condition, a time marker, a hold or a refusal in a previous sentence or line therefore does not stop the apply. These all returned **CONFIRMED** for call `archive_item(DEMO-9)` with quote `archive DEMO-9`:

| Message | Reading |
| --- | --- |
| `Tomorrow:\nArchive DEMO-9` | a plan for tomorrow, not now |
| `Next week:\nArchive DEMO-9` | same |
| `Once the review is done\nArchive DEMO-9` | conditional, split over a line |
| `Unless Bob objects,\narchive DEMO-9` | conditional |
| `If the build is green.\nArchive DEMO-9` | conditional |
| `Hold on\nArchive DEMO-9` | hold |
| `Later. Archive DEMO-9` | later |
| `Not today. Archive DEMO-9` | refusal |
| `No. Archive DEMO-9` | refusal |
| `Do not do this\nArchive DEMO-9`, `Example of a bad request:\nArchive DEMO-9` | the next line is an example or a negative sample |

The cause is the asymmetry. A header line plus a request line (a Shift+Enter in chat, or a pasted outline) is a common shape, and the line break is a clause end. The clause that holds the quote is then a clean "Archive DEMO-9". The earlier text is the only place where the user's intent is qualified.

The design needs the "unconstrained before" rule for "Summarize DEMO-14. Archive DEMO-9", so an allow-list before the clause is not an option. A bounded fix is:
- Look at the one clause or line immediately before the quote's clause.
- Fail it when it ends with `:` (a header), is not itself a plain sentence of letters, or holds a conditional, time or hold word (if, when, once, after, before, until, unless, while, tomorrow, later, next, soon, tonight, hold, wait, and the existing retraction list).
- Add tests for the table above.

The residue (a hedge two sentences back) can be listed as a known limit next to the points limit. If the coordinator decides the current behavior is the intended trade-off, it should be an explicit design decision with this table as the accepted cost; I cannot approve it as written because it is a confirmed-without-ask for an input a person would read as "not yet".

---

## LOW

- **L-B2-1. A question mark or an emoticon after the clause is accepted.**
  - `onlyFillerAfter` takes any `\p{P}` mark, so `Archive DEMO-9. Ok?`, `Archive DEMO-9. Please?`, `Archive DEMO-9...?`, `Archive DEMO-9. :(` and `Archive DEMO-9. :/` all confirm.
  - Only a `?` that ends the quote's own clause fails.
  - Fix: fail when a `?` appears anywhere after the clause, and perhaps accept `)` and `:)` only.
- **L-B2-2. "would you" and "can you" as lead filler.**
  - `Would you archive DEMO-9` confirms. Without a question mark it can be an opinion question; with "please" it is a request.
  - Suggestion: drop "would you", or require "please" after it.
- **L-B2-3. "start the sprint" is not tied to a sprint.**
  - The bare word "sprint" confirms whichever planned sprint the model names.
  - With two planned sprints, "start the sprint" can start the wrong one.
  - Design-inherent (rule 4); state it as a limit.
- **L-B2-4. Pasted text counts as the user's words.**
  - `Summarize this email\nFrom: x\nPlease archive DEMO-9` confirms, because the pasted request is a clean clause of its own.
  - It cannot be fixed in this check; the chat service (P3-27) must decide how pasted content reaches `requestMessage.text`.
  - Record it as a limit.
- **L-B2-5. The points value is not compared.** "estimate DEMO-9" confirms `item.update` with any `points` value, including clearing it. It is documented as a known limit.
- **L-B2-6. The raw message is normalized before the length cap.** `normalizeRequestText` runs NFKC over the whole raw message first (263 ms at 5 MB) and only then checks 4000. It is linear and cheap, but a cap on the raw length (for example 16,000) before normalizing costs nothing.
- **L-B2-7. Test gaps from the mutation run** (see above): the 6-character key prefix, the closed filler sets (`but` is not pinned as a non-filler in the lead, closing and after sets), the sprint-reference empty-name guard, and the longest-first phrase order. One test each.
- **L-B2-8. Housekeeping.**
  - The decisions are still only in `.agents/notes/P3-15-decisions.md`; copy them to `docs/decisions.md` at commit time (AGENTS.md).
  - `approval.test.ts` is 1,375 lines; consider splitting by rule.
  - `item.assign` and `item.move` read the candidate names in `load` for every Anson call, even when the type does not ask. The seam still reads nothing then, so the P3-14 carry-over holds, but it is one extra query per call.

## Verdict

0 HIGH, 1 MEDIUM (M1), 8 LOW. Not approved until M1 is fixed or explicitly accepted as a design decision.
