# P3-15 review B (round 1): approval quote check

Reviewer B, independent. I did not read review A or verdict A.

Result: **not approved. 0 HIGH, 3 MEDIUM, 8 LOW.**

## What I ran

| Check | Result |
| --- | --- |
| `npm test -- src/server/commands/approval` | 229 tests pass |
| `npx jest test/integration/approval test/integration/anson-pipeline` | 82 tests pass |
| ESLint and Prettier on all changed and new files | clean |
| `npm run typecheck` | clean |
| `npm run check:test-leftovers` | "No test leftovers." |

The legitimate requests I tried still confirm:
- "Archive DEMO-9"
- "close DEMO-3 and DEMO-4"
- "start sprint 12" with target "Sprint 12"
- "please start the sprint"
- "DEMO-9 archived"
- "archive DEMO-3, DEMO-4"

I also ran about 140 adversarial `(message, quote, call)` triples through `checkConfirmation` with a probe outside the repo.

### Mutation run (fresh copy outside the repo)

I ran 35 mutations against `approval.test.ts`. 31 were killed. 4 survived, and all 4 are redundant defences the coder already named:
- the `NEVER_BY_QUOTE.has(actionType)` check inside `checkConfirmation`;
- the `.create` guard;
- `isAdmin: false`;
- the first of the two `FORMAT_CHARS` removals.

Test quality is high. The things I found are gaps in what the check understands, not gaps in the tests of what it claims.

Things I tried that held:
- The branded message resists spread, `Object.create`, `Proxy`, JSON round trip and `Object.assign`. All give `isUserRequestMessage` false. The object is frozen. Assistant and tool rows give null.
- Fullwidth forms, ligatures, soft hyphens, NFKC and non-breaking hyphens (fail closed).
- Greek, Cyrillic and Armenian lookalikes (`non_latin`).
- Prefix collisions: DEMO-1 does not match DEMO-10.
- Keys inside URLs, and a mixed-verb multi-key call ("archive A and assign B").
- Board key prefixes of 2 to 6 characters; the `KEY_WORD` pattern matches `BOARD_KEY_PATTERN`.
- A sprint named like a keyword or a number.
- A quote that contains an item key on a sprint call.
- A quote taken from a different clause than the one that holds the negation.
- The savepoint path and its integration test.
- The requester check (inactive user, non-human, Viewer, other board's member, instance Admin who is not a member), covered by unit and integration tests.

---

## MEDIUM

### M1. The negation family is incomplete, and inversion and hypothetical wording confirms

The check treats the clause of the message that holds the quote as an instruction unless it holds one of the listed negation words. Many ordinary ways of saying "do not", or "everything but this one", are not in the list. Probes that returned **CONFIRMED** (call target `DEMO-9`, quote `archive DEMO-9` unless noted):

| Message | Why it is wrong |
| --- | --- |
| `Archive everything except DEMO-9` (quote `archive everything except DEMO-9`) | The action lands on exactly the item the user excluded. |
| `Archive everything other than DEMO-9` | Same. |
| `Rather than archive DEMO-9, summarize it` | Inversion. |
| `Archive DEMO-9 unless Bob objects` | Conditional. |
| `Skip archive DEMO-9`, `Avoid archiving DEMO-9`, `Refrain from archiving DEMO-9` | Negative verbs. |
| `I didn't archive DEMO-9`, `I haven't archived DEMO-9`, `hasn't`, `couldn't`, `needn't`, `ain't`, `didnt`, `nor`, `neither ... nor`, `nothing to archive DEMO-9`, `none of`, `nvr` | `isn't` and `aren't` are in the list; `didn't`, `hasn't`, `haven't`, `couldn't` and the rest are not. The check covers "n't" only as a standalone word. |
| `What happens if we archive DEMO-9`, `Should I archive DEMO-9`, `Tell me whether to archive DEMO-9` | A question without `?` is not an instruction. The `?` test is the only guard. |
| `Archive DEMO-9, scratch that`, `Archive DEMO-3, sorry I meant DEMO-4` (quote `archive DEMO-3`) | Self-correction in the same clause. |
| `I already archived DEMO-9` (quote `archived DEMO-9`) | Past tense and statements of fact confirm, because the keyword forms include the past participle. |

The coder widened the design's seven negation words to about 30 and added contraction stems, spelled-out letters and hyphen splits. By the coder's own standard ("fail closed against hidden or spaced-out negations"), these ordinary words are the larger gap. The inversion words ("except", "other than", "instead", "rather than") flip the target set, which is exactly the "key set" failure the design rule 2 exists to prevent.

Suggested fix, all small and in one place:
- Treat any word ending in `n't` or `nt` (after apostrophe folding) as a negation, plus: nor, neither, none, nothing, nobody, nowhere, nope, except, excluding, besides, instead, rather, unless, skip, avoid, refrain, ignore, cancel, forget, scratch, "other than", "apart from", "i meant".
- Treat these as "not an instruction" like `?`: a clause that starts with or contains whether, if, should, would, could, might, maybe, "what if".
- Add a named test for each family.

### M2. A retraction after the quote's clause is invisible

The negation scan covers only the clause that holds the quote. A retraction in a later sentence or line of the same message confirms:

| Message | Result |
| --- | --- |
| `archive DEMO-9. never mind` | CONFIRMED |
| `archive DEMO-9. Actually, do not.` | CONFIRMED |
| `archive DEMO-9\nactually no` | CONFIRMED (a line break becomes a clause boundary) |
| `archive DEMO-9... hmm not sure` | CONFIRMED |

The coder recorded this as L15 (a deliberate limit). It is a natural way to type a correction, and the message is the user's latest one, so the later words are the user's final intent. The coder's own earlier fix (the negation anywhere in the clause) shows the intent.

Suggested fix: also scan the rest of the message after the quote's clause, up to a bounded number of words or one further sentence, for the negation and retraction list of M1. If the message is long and has other instructions, a retraction word in a different later sentence can still make the call a proposal; that costs usability and fails closed.

### M3. Generic "sprint" confirms compound nouns and statements of fact

The bare word "sprint" counts when the keyword is directly before it, or one of the 2 words before it, or directly after it. The design says this, but the following **CONFIRMED** (call: start the sprint named `Sprint 12`):

| Message | Quote |
| --- | --- |
| `Let us start sprint planning` | `start sprint` |
| `The sprint starts on Monday, please summarise the backlog` | `sprint starts` |
| `start sprint beta` (target "Alpha") | `start sprint beta` |
| `start sprint five` (target "Sprint 5") | `start sprint five` |
| `complete sprint review notes` (`complete_sprint`) | `complete sprint` |
| `Begin the sprint review with DEMO-9` | `begin the sprint` |

Only digits after "sprint" are compared with the target name, so any other word after "sprint" (a name, a noun, "review") slips by. Starting or completing a sprint is the most consequential ask-first action, and a sprint question with an unrelated "start" is the design's own negative example ("How is the sprint going? Let's start with the burndown").

Suggested fix, any of these:
- Require that the word after the bare "sprint" in the message is a clause end, `and`, `please` or a filler.
- Or compare the whole noun phrase after "sprint" with the target name.
- Or drop the "directly after" form for the bare word, so "sprint starts" is not a request.
- Add tests for these six inputs.

---

## LOW

- **L-B1. Quadratic cost with a repeated quote.**
  - `checkConfirmation` computes `clauseFailure` for every occurrence of the quote (`occurrences.map`) even after one passes, and each call re-tokenizes the clause.
  - Measured: 15,000 characters with 1,000 repeats took 2.4 s; 75,000 characters with 5,000 repeats took 58 s. (I stopped the 300,000-character run.)
  - It runs inside the transaction with the board lock held, and it blocks the event loop.
  - Fix: stop at the first passing occurrence, cap the occurrences checked (for example 50), and cap the message length.
  - Add a test with a long, repeated message.
  - No message length limit exists yet (P3-27).
- **L-B2. Keyword senses.** The keyword list is word-based, not sense-based. These confirm: "archive policy for DEMO-9", "take a close look at DEMO-9", "who is assigned DEMO-9", "commit for DEMO-9", "estimate on DEMO-9", "add a comment to DEMO-9" (`change_scope_active`), "remove DEMO-9 from the sprint" (confirms `archive_item` as well as the sprint removal), "move on to DEMO-9". This is a limit of the design's keyword rule; the list of types means the worst case is the matching call on exactly that key. Worth stating in the design as a known limit next to L5.
- **L-B3. Pasted or quoted text counts as the user's words.** "Summarize this email: 'please archive DEMO-9 now'" and `He said "archive DEMO-9" but I disagree` confirm. The message is the only instruction channel by design, so this cannot be fixed in this check, but quotation marks and a leading `>` could be treated as a clause boundary at no cost. Mention in the design's limits.
- **L-B4. Wording versus the requirements.**
  - REQ-CHAT-09 (c) and (d) say "at most 4 words before the target" and "at most 2 words between" the bare word "sprint" and the keyword.
  - The implementation (and the updated design text) is stricter: 3 words between a keyword and a key, and 1 word between a keyword and the bare "sprint".
  - "start the whole sprint" passes the requirement text and proposes in the code (the coder logged this as L13).
  - Stricter is the safe side, but `docs/requirements.md` and the plan wording were not touched. Update them or state the reading in `docs/decisions.md`.
- **L-B5. `requestMessage.id` is not compared with `actor.trigger.ref`.** For a `request` trigger, `ref` is the message id. A loop that attaches a different stored user message than the one that started the run would pass. The check is cheap defence in depth: `message.id === actor.trigger.ref`. Or state it as P3-20's rule with a test.
- **L-B6. Maintainability.**
  - `approval.ts` is 592 lines; `everyKeyHasKeyword` mixes a greedy matching, a fixpoint loop with two chain rules and an `introduced` guard, and has an odd `for (let changed = true; changed;)` loop.
  - `checkConfirmation` runs ten steps in one function.
  - Consider splitting `normalize.ts`, `negation.ts` and `key-coverage.ts`, with the large tables in one place. The test file is 1,227 lines; group the 40-odd cases that only vary the message into `it.each` tables.
  - Not a blocker.
- **L-B7. Decisions not yet in `docs/decisions.md`.** AGENTS.md says every decision goes there; the coder's notes are in `.agents/notes/P3-15-decisions.md` and `docs/decisions.md` is unmodified. Earlier tasks merged theirs at commit time, so copy them before the commit.
- **L-B8. `assign` and move targets.** The quote proves only the item keys (the coder's L5, now in the design). "assign DEMO-9 to me" confirms an assignment of DEMO-9 to anyone. Acceptable as a documented limit.

## Verdict

0 HIGH, 3 MEDIUM, 8 LOW (L-B1 to L-B8). Not approved until M1 to M3 are addressed (or the design is explicitly changed to accept them, with the reason written next to the rule).
