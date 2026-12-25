# P3-18 review A (round 2): Anson memory commands and the 50-entry cap

Reviewer A. Round 1 findings: MEDIUM-1 (hidden characters), MEDIUM-2 (Viewer reads `reason`) and four LOWs.

## Result: 0 HIGH, 0 MEDIUM, 5 LOW. Approved.

## What I ran
- `npx jest test/integration/memory test/integration/isolation test/integration/proposals test/integration/reads`: 5 suites, 154 tests, all pass.
- `npx jest src --testPathPatterns "memory|queries|activity|events"`: 94 suites, 3730 pass, 2 skipped (the old `--testPathPattern` flag is rejected by this Jest version).
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md`: 1570 lines, 1570 CRLF.
- Probes, all deleted: the schema against about 35 character classes, `escapeForTeamNotes` against 11 variants, and an integration probe. `git status` shows no probe files.

## Round 1 findings: verified fixed

**MEDIUM-1 (hidden characters): fixed.**
- Refused: tag characters, ZWSP, bidi overrides and isolates, soft hyphen, BOM at the edge and in the middle, U+034F, Hangul and Khmer fillers, private-use, unassigned and non-characters, the Mongolian format characters, variation selectors other than U+FE0F, and U+FFF9. Allowed: ZWJ and U+FE0F.
- The refine runs on the text as typed, before flattening, so a BOM at the edge is refused and not trimmed away.
- NFC runs after the filter. NFC cannot create a Cf, Cn or Co character from an assigned one. The length is re-checked after NFC (300 × U+0344 expands to 600 and is refused).
- The merged input in `proposal.accept` is re-parsed with the stored command's schema (`parseInput(stored.input, effective)`). I confirmed it: an approver edit with a tag character, and an edit with a ZWSP, both returned `validation_failed`. A valid edit was accepted.
- No pre-filter text exists: no seed or script inserts into `anson_memory`, migration 0006 is new, and the git log shows no earlier data.
- The duplicate check is now JavaScript NFC plus `toLowerCase` over at most 50 active rows, in `load` and in undo restore (with `exceptId`). It runs under the board lock.

**MEDIUM-2 (reason leak to Viewers): fixed.** I replayed the round-1 probe, with a reason that quotes the note and an approver edit, through these routes: `/events`, `/events?type=proposal.created,memory.added`, `/activity` and `/proposals`.
- A Viewer got `leak: false` on every route; a Member got `true`.
- `mapEvent` is the only place an event row becomes an API entry, and its three callers (board feed, item history, activity) now pass the role. Item history goes through `listEvents` in `items.ts`. `memory_related` also covers the `proposal.*` events of `memory.*` proposals through the `proposals` join.
- SSE frames select only id, type, entity, version and actor, with no `reason`. Undo and batch results and the command route are Member-only (`minRole: 'member'`).
- Role is read on every request (`boardFor` calls `loadBoardContext`). I demoted the Member to Viewer mid-session: `/events` no longer leaked and `/memory` returned 403.
- `canReadMemory` is the single rule for the memory list, the proposal list and the events.

**LOW fixes: verified.**
- The pending cap is under the board lock, in `load`, and applies only to Anson's direct call. It does not apply to people or to an accept.
- `escapeForTeamNotes` is exported and tested.
- `textLength` counts code points.
- The "as typed" message is present.

## Findings (all LOW; none blocks)

### LOW-1: ZWJ and U+FE0F are allowed anywhere, so an invisible character can sit inside a delimiter
`src/shared/commands/memory.ts` (`isHiddenCharacter`), `src/server/domain/memory.ts` (`escapeForTeamNotes`)

`<` + U+200D + `/team_notes` is stored as typed and `escapeForTeamNotes` does not match it, because its `\s*` does not cover ZWJ. Whether a model reads it as a closing tag is speculative, and the only carrier is two characters. P3-21 should either escape on a copy with ZWJ and FE0F removed, or the schema should allow ZWJ only between two emoji (`\p{Extended_Pictographic}`) and FE0F only after one.

### LOW-2: `escapeForTeamNotes` covers the literal tag only
I tested: `</team_notes>`, `<team_notes`, `< /team_notes` and `</ TEAM_NOTES` are neutralised. `&lt;/team_notes&gt;`, full-width `＜/team_notes＞`, `<team-notes>` and a Cyrillic homoglyph are not, and `<<//team_notes` is correctly left alone because it is not a close tag.

These are model-level confusions rather than parser breaks, since the block is quoted text in a user-role message. P3-21 should:
- keep one `- [source] text` line per entry;
- escape the approver's display name and the `kind` and `source` fields with the same function, because the design (§7.5, line 774) puts `approved by Priya` inside the block and a display name is person-controlled text;
- consider a per-prompt random delimiter instead of a fixed tag name;
- optionally NFKC-fold a copy before escaping, which also catches full-width variants;
- strip Cf characters once more when building the block, as defence in depth against a row written outside the command.

### LOW-3: duplicate check is not full case folding or NFKC
"Straße" and "STRASSE", and full-width "Ａb" and "Ab", count as different notes. This only costs slots (cosmetic).

### LOW-4: look-alike and filler text still passes
Runs of combining marks (Zalgo), braille blank U+2800 and U+FFFC pass. They are visible or blank to the approver, so they are not a hiding channel for readable instructions. Consider a cap on consecutive combining marks.

### LOW-5: other events in the same run can quote a note
`reason` is nulled for memory events and the events of memory proposals only. An Anson `item.updated` event whose model-written reason says "per team note X" shows its reason to a Viewer. That is inherent to model free text and out of scope for this task. The memory list, the memory events, the memory proposals and the feeds of memory events are covered.

## Answers to the coordinator's questions
1. The Unicode filter is complete for hidden content (see MEDIUM-1 above and LOW-1 for ZWJ). NFC and case folding reintroduce nothing the filter refused. The approver's edits are re-validated by the same schema. No stored text pre-dates the filter.
2. M2 redaction is complete across board events, item history, activity, the proposal list, conflicts (never set for memory), batch and undo results (Member-only), and SSE (no `reason`). The role is read per request, and a demoted member is handled.
3. The pending cap is correct and under the board lock (`load` runs after the lock). Two Anson proposals racing at 49 plus 0 pending serialise on the lock, and the second sees the first. Duplicates among pending proposals are not de-duplicated. That costs nothing but queue slots, and a reject frees them.
4. `escapeForTeamNotes` is sound for the literal tag, in any case and with any whitespace after the bracket. What P3-21 must add: see LOW-1 and LOW-2.
5. Docs match the code, and `design.md` is still CRLF. Design §4.3 says "ignoring case" where the code is NFC plus case-fold; that is accurate enough.

## The embedded-pg one-off
I could not reproduce it: `test/integration/embedded-pg.int.test.ts` passed on my run. That file and `scripts/embedded-pg.ts` are untouched by P3-18.

A plausible cause: the "leaves no directory after stop" test spawns a throwaway Postgres in `.anson-dev/pg-itest-<pid>` under a 25 s timeout and then asserts the directory is gone. On Windows, a stopping `postgres.exe` can hold files for a moment, and virus scanners or other parallel verify runs can also delay deletion. Another case is a leftover `pg-itest-<pid>` directory from a killed earlier run with a recycled pid. Neither relates to memory code. If it recurs, make the test wait for the directory with a short retry before asserting.
