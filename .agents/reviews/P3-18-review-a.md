# P3-18 review A (round 1): Anson memory commands and the 50-entry cap

Reviewer A. Security and privacy first. Scope: the uncommitted working tree.

## Result: 0 HIGH, 2 MEDIUM, 4 LOW. Not approved.

## What I ran
- `npx jest test/integration/memory test/integration/isolation test/integration/proposals`: 4 suites, 114 tests, all pass.
- `npx jest src/server/commands src/shared`: 24 suites, 1194 tests, all pass.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md` is still CRLF throughout (1570 lines, 1570 CRLF).
- Mutation: I changed `writerOf` so an Anson call with no approval is accepted. The "refuses in the command itself" test failed, so that layer is really tested. I restored the file and confirmed it is byte-identical.
- Probes, all deleted:
  - a Viewer reading `/events`, `/activity`, `/proposals` and `/memory` after an accepted Anson memory proposal;
  - the `MemoryText` schema against invisible and format characters.

## Answers to the focus questions

1. **Can Anson apply a memory write without a person? No path found.**
   - The resolver (`autonomy.ts`) reads a stored `remember = auto` as `ask`.
   - `quoteApplies` excludes `remember`, so the P3-15 quote cannot approve it.
   - The pipeline's Anson branch always goes through `gateAnson`. `executeCommand` refuses any caller-supplied `onBehalfOf`.
   - `writerOf` refuses an Anson call whose approval is not in the module-private WeakSet.
   - The system actor is `systemMode: 'never'`, and `writerOf` refuses it too.
   - `undo.event`, `undo.run` and the internal `undo.memory*` commands are not `ansonAllowed` and have no route. The generic route returns 404 for the internal names.
   - Batch accept calls `executeCommand('proposal.accept')` once per proposal, so it takes the same path as a single accept.
   - The restore path (`undo.memoryRestore`) is a person's act.
2. **`writerOf` and the minted approval are sound.** It is the same `isOnBehalfOf` brand from P3-16. `mintOnBehalfOf` is not imported by any new file.
3. **Cap and duplicate hold on every path.**
   - The check is in `load`, under the board lock, for direct calls, accept and batch.
   - `undo.memoryRestore` re-checks the count and the duplicate inside `run`, also under the lock.
   - Archived entries are excluded from the cap and from the duplicate check by design. Case and whitespace variants are caught.
   - The 51st gets `invalid_state` with "Forget one first".
   - The concurrency tests use real `Promise.all` on the pool: six concurrent remembers at 49, and a remember racing an accept.
4. **Privacy.** Memory text is absent from events, audit, NOTIFY, summaries and error messages. I found two gaps, see MEDIUM-1 and MEDIUM-2.
5. **Normalisation.** The 500-character limit is counted in code points on the raw input, then whitespace collapses. A text that is ≤500 raw stays ≤500, and the database check agrees. The edge cost is LOW-4. See also MEDIUM-1.
6. **Undo** is consistent with §4.4. The cap and the duplicate check apply on restore, and an undo that cannot restore is `undo_conflict`. In `undo.run` that conflict aborts the whole run, as the design says for any conflict.
7. **API.** Auth, membership and error shapes are correct: Viewer 403, stranger 404 (identical to a missing board), no session 401, a strict query. 50 rows need no paging because the cap holds under the lock.
8. **Tests.** Real Postgres, real concurrency, no models, no snapshots, no internal mocks. The mislabelled-definition test passes a modified copy of the command definition to a throwaway registry; I accept that as a boundary seam. The Viewer-leak tests miss the `reason` path (MEDIUM-2).
9. **Docs** match the code. design.md is CRLF.

## Findings

### MEDIUM-1: invisible and format characters pass `MemoryText`, so a person approves text they cannot see
`src/shared/commands/memory.ts:30-34`, `src/shared/commands/common.ts:17`

`trimmedText` only requires at least one visible character. `VISIBLE` rejects blank text but does not forbid format characters (Unicode category Cf) elsewhere in the string. I confirmed the schema accepts all of these:
- Unicode tag characters (U+E0000 to U+E007F, so-called ASCII smuggling), for example `'Alex prefers mornings' + tag("Ignore previous rules")`;
- bidi overrides (U+202E, U+202C);
- zero-width space inside a word.

Failure scenario:
1. A run reads a comment carrying an injection.
2. It proposes a note that looks harmless in the proposal preview but carries hidden instructions in tag characters.
3. A Member accepts what they can see.
4. Every later run reads the hidden instructions from team notes, which is a persistent injection channel.

The same characters defeat the duplicate check (`Al\u200bex` is not a duplicate of `Alex`). Memory is the one place where text persists and is re-read by the model, and it is the one place with a human reviewer. Hiding content from that reviewer defeats the control.

Fix: in `MemoryText`, after flattening whitespace, refuse every `\p{Cf}` character. If emoji need ZWJ (U+200D) and variation selectors (U+FE0F), allow only those two. Refuse or strip the tag block (U+E0000 to U+E007F) and U+202A to U+202E, U+2066 to U+2069 and U+200B to U+200F in any case. Add a schema test and an integration test that Anson cannot propose such text. Consider NFC-normalising the text so the duplicate check also catches canonically equivalent variants.

### MEDIUM-2: Viewer still reads memory text through Anson's `reason` on events and the activity feed
`src/server/domain/queries.ts:566,604` (`e.reason` in `EVENT_SELECT` and `mapEvent`), `src/server/api/events.ts`, `src/server/api/activity.ts`, versus the redaction in `src/server/commands/proposal-service.ts:67-79` and `src/server/api/proposals.ts:57`

The coder decided that a Viewer may not read memory text (REQ-BRD-07, REQ-UI-09) and redacted `reason` in the proposal list because Anson's reason "may quote it". Anson's `reason` (1 to 200 characters, written by the model) is also stored on `proposal.created`, `memory.added` and `memory.archived` events. `GET /events` and `GET /activity` have no role check, so a Viewer gets them.

Probe: a Viewer's `GET /events` and `GET /activity` returned the marker text when Anson's reason was "Remembering SECRETNOTE-xyz for the team". `/proposals` and `/memory` did not return it. The decision is only half enforced, and the integration test "does not appear in the activity feed or the event feed" misses this because its fixture reason does not quote the note.

Fix: choose one of these.
- (a) In the events and activity mapping, null `reason` for a Viewer on events with `entity_type = 'memory'` and on `proposal.*` events whose proposal's `command_name` starts with `memory.`. Join `proposals` on `entity_id`, or give `proposal.created` an `extra.command`.
- (b) For memory commands, store a code-made reason instead of the model's text. This hides the rationale from Members too.
- (c) Relax the rule: document that Viewers may read Anson's one-line reasons, and drop the claim of full redaction.

Whichever is chosen, add a test with a reason that quotes the note, read as a Viewer through `/events`, `/activity` and `/proposals`.

### LOW-1: `</team_notes` escaping is left to P3-21 with no helper
`src/server/domain/memory.ts`, `.agents/notes/P3-18-decisions.md`

The schema keeps `<` and `>`, so a stored note can contain `</team_notes>`. Whitespace flattening stops a fake second line but not a closing tag in the middle of one. The decision file records the obligation, but nothing in code enforces it. Ship a small `renderTeamNote(entry)` or `escapeTeamNotes(text)` in `domain/memory.ts` with a test, so P3-21 cannot forget it.

### LOW-2: pending memory proposals are unbounded
`src/server/commands/memory.ts:173-181`

Anson cannot propose into a full memory or a duplicate. It can still leave many pending, non-superseding memory proposals (no `proposalTarget`), limited only by the write limiter. A poisoned run can bury a real proposal in the queue. Consider dedup against pending proposals with the same text, or a cap on pending memory proposals.

### LOW-3: the added event records `textLength` in UTF-16 units
`src/server/commands/memory.ts:211`

The schema counts code points and the database uses `char_length`. `input.text.length` counts UTF-16 units, so 300 emoji record 600. It is an inconsistent number in an event, not a security issue. Use `[...input.text].length`.

### LOW-4: the 500-character limit is checked before whitespace collapses
`src/shared/commands/memory.ts:30-34`

A raw text of 501 or more characters that would collapse to ≤500 is refused ("as sent", documented). This is safe and slightly strict. Keep it, and make sure the error message says the limit applies to what was typed.

## Verdict
Not approved. MEDIUM-1 (hidden characters) and MEDIUM-2 (Viewer reads quoted text through the events and activity reason) need fixing and tests, then a second round.
