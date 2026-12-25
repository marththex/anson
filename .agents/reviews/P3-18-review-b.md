# P3-18 review B (round 1): Anson memory commands and the 50-entry cap

Reviewer B, independent. I read Reviewer A's reviews only after my own pass, to drop duplicates.

## Result: 0 HIGH, 1 MEDIUM, 5 LOW. Not approved.

## What I ran
- `npx jest test/integration/memory test/integration/isolation test/integration/proposals test/integration/reads`: 5 suites, 154 tests, all pass.
- `npx jest src --testPathPatterns "memory|queries|activity|events"`: 94 suites, 3730 pass, 2 skipped.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md`: working copy is CRLF throughout (1570 of 1570 lines). The edits match the code.
- My own probe suite (real Postgres, deleted afterwards, `git status` shows no leftovers):
  - six concurrent remembers of the same text, written with different case and spacing, from a Member and an Owner: exactly 1 applied, 5 `invalid_state`;
  - two proposals of the same text under different `kind`, accepted at once by two people: 1 applied, 1 `invalid_state` and still pending;
  - 8 concurrent Anson `remember` calls at 47 active entries: exactly 3 proposed, 5 `invalid_state` (the pending cap holds under the lock);
  - a person's `remember` racing `undo.event` of a forget, at 49 active: `applied` and `undo_conflict`, 50 active;
  - a forged `onBehalfOf` on a direct `executeCommand` (`forbidden`), Anson calling `undo.run` (`forbidden`), the system actor calling `undo.event` and `memory.remember` (both `forbidden`);
  - `proposal.accept` with `fields: ['text']` only, with `edits` on `memoryId`, and with an edit holding a ZWSP: all `validation_failed`;
  - the `MemoryText` schema against about 18 character classes (see MEDIUM-1).

## Answers to the focus questions
1. **Anson applying memory without a person: no path found.** Checked: the resolver reads a stored `auto` as `ask`; `quoteApplies` excludes `remember`; the P3-15 check returning "yes to everything" still proposes; `executeCommand` refuses any caller-supplied `onBehalfOf`; `writerOf` needs the module-private brand; the system actor is refused in `checkPermission` and again in `writerOf`; `undo.*` is not `ansonAllowed`, takes a person as actor, and the internal inverses are not in the registry (404 on the generic route). Batch accept is one `executeCommand('proposal.accept')` per proposal.
2. **Cap and duplicate under concurrency: correct on every path.** Direct call, accept, batch, undo restore and the pending cap all run under the board lock, and my probes above confirm it. NFC, case and whitespace variants are one note. Archived entries do not count.
3. **Privacy: no leak of the text found.** Events, audit, NOTIFY, summaries and error messages carry no text. The Viewer redaction covers `/events`, item history, `/activity` and `/proposals`, and the role is read per request (`boardFor` -> `loadBoardContext`). The run `task` in the activity feed is a template name (at most 64 characters), not user text.
4. **Unicode filter:** leaky in one place and over-refusing in another, see MEDIUM-1 and LOW-1.
5. **Undo and the cap (§4.4):** consistent. A restore into a full memory or next to the same note is `undo_conflict`, inside `undo.run` the whole run is refused as the design says for any conflict.
6. **API:** Viewer 403, stranger 404, no session 401, strict query, `Cache-Control: no-store` through `boardFor`. One nit in LOW-5.
7. **Tests:** real Postgres, real `Promise.all` concurrency, no model, no snapshots. The "approval check bypassed on purpose" and "mislabelled action type" tests go through the documented seams (`anson.approvedTypes`, a throwaway registry). Gaps are in LOW-4.
8. **Docs:** match the code. CRLF kept.

## Findings

### MEDIUM-1: the filter refuses normal Persian, Hebrew/Arabic and Indic text, and still leaves a covert channel
`src/shared/commands/memory.ts:37-63` (`FORMAT_OR_UNASSIGNED`, `isHiddenCharacter`)

The filter refuses every `Cf` character except U+200D and U+FE0F. Probe results (`MemoryText.safeParse`):

| input | result |
|---|---|
| Persian `می` + U+200C + `خواهم` (ZWNJ, required by Persian spelling) | refused |
| Hebrew `שלום` + U+200F + ` hello` (RLM, produced by keyboards and by copy-paste of mixed RTL/LTR text) | refused |
| England flag (tag sequence U+E0067 ... U+E007F after the black flag) | refused |
| `Alex prefers mornings` + U+200D U+FE0F U+200D U+200D U+FE0F U+FE0F U+200D | **accepted** |
| `a` U+200D `b` | **accepted** |
| U+FE0F alone, U+2800 alone (a note that looks empty) | **accepted** |

Scenarios:
1. A Persian, Urdu, Kurdish, Malayalam or Sinhala team cannot save most sentences, because the error ("must not contain invisible or formatting characters") cannot be fixed without misspelling the text. A Hebrew or Arabic note pasted next to English fails on a direction mark the person cannot see. REQ-TOOL-09 asks for a note a Member can write; the review brief says normal multilingual text must still work.
2. The reason for the refusal is "a Member approves what they can see". ZWJ and U+FE0F are allowed anywhere, so the two symbols are a free binary channel: 500 characters can carry a hidden bit string that no preview shows. The refusal of ZWNJ and the direction marks therefore costs real users and does not deliver the guarantee. (Reviewer A's LOW-1 found the same hole from the delimiter side.)
3. A note that consists only of U+FE0F or U+2800 passes `trimmedText`'s "visible" test, so a blank-looking entry can fill one of the 50 places.

Fix: keep one rule for the five characters that real text needs (U+200C, U+200D, U+FE0F, U+200E, U+200F; add U+061C if wanted), and make it contextual and bounded:
- each must have a non-space, non-format character on both sides (never at an edge, never two in a row);
- U+200D and U+FE0F only next to `\p{Extended_Pictographic}` or a Regional Indicator (or a letter/mark for ZWJ in Indic scripts), U+200C only between letters or marks;
- at most about 8 of them in one note, which caps the covert channel at a few bits;
- require at least one character that is not `\p{Cf}`, `\p{M}` or U+2800 after removing those.
Add schema tests for Persian, Hebrew with RLM and the emoji cases, and for the refusals above. Tag sequences for the three subdivision flags can stay refused (note it in the docs) or be allowed as a whole sequence.

### LOW-1: a Node 22 host refuses the newest emoji and letters that Node 24 accepts
`src/shared/commands/memory.ts:37` (`\p{Cn}`)
`\p{Cn}` ("unassigned") comes from the runtime's Unicode tables. AGENTS.md says development is on Node 22 and production on Node 24. A code point assigned in a newer Unicode version is refused on one and accepted on the other. A stored note is not affected, but the same text can be valid in production and refused in dev tests. Fix: pin the refusal of unassigned characters to a fixed table or drop `Cn` and refuse only the ranges that matter (private use, noncharacters, tags).

### LOW-2: pending proposals of `memory.forget` and exact duplicates of a pending `remember` are unbounded
`src/server/commands/memory.ts:83-90, 196-212`
The pending cap counts only `memory.remember`. I made 70 pending forget proposals for one entry from 70 runs without a refusal (the write limiter is per run and per board). Fix: in `load` for Anson's direct call, refuse a forget when a pending `memory.forget` of the same entry exists, and a remember whose normalised text equals a pending one (or add a total cap on pending memory proposals, for example 50).

### LOW-3: no structural backstop for text in memory events
`src/server/commands/events.ts:102` (`IDS_AND_COUNTS_ONLY`)
Events of entity `retro` are checked by `assertIdsAndCounts`; `memory` is not, although its payload is only enums, ids and numbers (`kind`, `source`, `archived`, `textLength` all pass the check). Adding `'memory'` makes a future edit that puts the note into an event throw, rather than rely on tests.

### LOW-4: test gaps
`test/integration/memory.int.test.ts`
The code is right (my probes), but the suite does not pin: two concurrent remembers of the same text (the duplicate rule under a race, only the cap is raced); two concurrent Anson proposals at 49 active and 0 pending (the pending cap is tested sequentially); a `remember` racing an undo restore at the cap; two concurrent accepts of the same proposal. Add them with `Promise.all`, as the existing cap race does.

### LOW-5: small API and docs points
- `src/server/domain/memory.ts:53`: `ORDER BY m.created_at, m.id` makes two entries made in the same millisecond (one batch accept) appear in random UUID order. Design §7.5 says the prompt block is "sorted by id"; say in `design.md` which order P3-21 must use (the list order) so the cache-stable block and the Settings list agree.
- `src/server/api/memory.ts:25-31`: a Viewer who sends a bad query gets 422 before 403. Check the role first.
- No database backstop for the cap or for duplicates (only the command). The board lock makes it safe today; a trigger in a later migration would cover a future writer that skips the lock.

## Verdict
Not approved: one MEDIUM (MEDIUM-1). The authorization, cap, duplicate, undo, privacy and API work is sound and the tests are real; the schema filter needs the contextual rule above, with tests, and then it can pass.
