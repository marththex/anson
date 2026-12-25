# P3-21 review A (round 1): prompt assembly

Verdict: **not approved** (0 HIGH, 2 MEDIUM, 7 LOW).

## What I ran
- `npx jest src/server/anson src/server/domain`: 20 suites, 269 tests passed.
- `npx jest test/integration/context-fit test/integration/agent-loop test/integration/memory`: 3 suites, 165 tests passed.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- design.md is still all CRLF (1580 of 1580 lines).
- About 45 payloads against `untrusted()` / `escapeTags` / `safeSource` (closing-tag case and spacing variants, full-width, Cf/ZWSP/ZWJ/RLM/VS16/soft hyphen/tag characters, braille blank, Hangul filler, `&lt;` `&#60;` `&#x3C;` `&LT;` `&#0000060;`, `\u003c`, `\x3c`, nested and partial tags, lone surrogates, attribute injection through the source). Every one is neutralised and escaping twice changes nothing. The only forms left are ones no NFKC fold maps to `<` or `/` (see L5).
- About 60 mutants of the source in a copy outside the repo (unit tests, then integration). Survivors are listed under M1 and L4.
- Time zone probe (midnight, DST gap, Kiritimati, invalid zone): correct.
- Fixed part at the DEMO test: 3,291 estimated tokens (system 1,039, tools 2,004 when padded to the 2,000-token allowance, notes and status 248). The 50% line at 16,384/2,048 is 6,348, so the calibration ratio can reach about 1.9 before `context_too_small`.

## MEDIUM

### M1. A Viewer's chat quotes reject reasons of memory proposals
`src/server/anson/context-data.ts:233-239` reads `decision->>'rejectReason'` of every rejected proposal, including `memory.%` ones, and `mayReadMemory` is only applied to the notes (line 240). `domain/memory.ts:73` says `canReadMemory` is "the one rule the memory list, the proposal list and every event read use", and `withoutMemoryText` (`proposal-service.ts:68`) blanks `decision` of memory proposals for such a reader because a reason can quote the note.
Scenario: a Member proposes "remember: Priya's salary band is X"; the Owner rejects it with "do not store the salary band X". A Viewer then asks Anson anything. Block 5 holds `rejection:<id>` with that reason, so the Viewer can read text the memory API, the proposal list and the activity feed hide from them.
Fix: load `memoryAllowed` first, and when it is false add `AND command_name NOT LIKE 'memory.%'` to the rejection query. Mutant "memory proposals excluded" survives the whole suite, so add an integration test: a rejected `memory.remember` with a reason, asked as a Viewer (reason absent) and as a Member (reason present).

### M2. `escapeTags` is quadratic on `<` followed by whitespace (event-loop DoS)
`src/server/domain/escape-tags.ts:60`: `${OPEN}${GAP}(/?)${GAP}(name)` has two adjacent `[\s\u2800]*` runs that can split the same whitespace in many ways. Measured on `'<' + ' '.repeat(n)`: 10k = 42 ms, 50k = 1.0 s, 100k = 4.0 s, 200k = 15.8 s. An item description may be 20,000 characters (about 0.2 s each), and every item in a `list_items` result, every comment, every transcript and every board-channel message goes through `untrusted`/`escapeForTeamNotes` synchronously on the one Fastify thread. A member can plant one such comment, and every run that reads it blocks the server.
Fix: make the gap unambiguous, `${OPEN}${GAP}(?:(/)${GAP})?(${alternatives})` (I checked in a copy: 200k spaces take 17 ms, `'< ' * 100k` takes 13 ms, all 12 escape and untrusted tests still pass; `match[1]` is already read with `?? ''`). Add a test that escapes `'<' + ' '.repeat(200_000)` within a time bound (for example 500 ms).

## LOW

### L1. Board-channel runs get team notes that Viewers can read (judgement asked for)
`context-data.ts:132` (`conversationId === null` returns true) with the decision in the notes. A scheduled standup or risk post on the board channel is readable by every member, Viewers included, and the model may quote a note. This is a bounded leak (only what the model chooses to repeat, and no such run exists yet; the daily summary is built by code), so it is not a blocker now. Do not drop the notes for these runs (the team's working agreements should shape the standup). Instead: (a) say in the system prompt that notes are internal and must not be quoted or named in posts to the board channel, and (b) carry it to the task that first posts to the board channel (Phase 4 standup) with a test, and record the decision in design 7.5 or `docs/decisions.md`.

### L2. Tool groups cannot shrink in the builder (judgement asked for)
Acceptable. The design's order (7.5) is style guide, then notes, then `context_too_small`, and the group limit is `request_tools` returning `tools_unavailable`; the acceptance line "tool groups or board block shrink" is met by that. Carry-over for P3-22: the refusal must use the same calibrated estimate and the same `FIXED_PART_SHARE` over the notes-at-0 fixed part, or a chat that loads a group (or auto-grants one by calling its tool, REQ-TOOL-08#1a) will end in `context_too_small` mid-run. Put a test for that on P3-22. The board block (many columns) cannot shrink either; only the style guide does.

### L3. `mayReadMemory` fails open for an unknown conversation
`context-data.ts:144`: `if (row === undefined) return true`. A `conversationId` that names no row (wrong board, deleted) should withhold the notes; only `null` means "no thread". (One unit or integration test pins the current behaviour; change it with the fix.)

### L4. Test gaps found by mutation (all survive)
- `hourCycle: 'h23'` replaced by `hour12: false` (shows `24:30` at 00:30): add a case at local midnight (`context-blocks.ts:96`).
- The 4,000-token cap of a tool result (`min(4000, 10%)`) is only tested where 10% is below 1,300; add a 100k-window case (`context-fit.ts`).
- Protection of the latest tool results from elision (`context-fit.ts:93`): the test fits without pressure, so it never reaches the elision path; add a case with trailing results under a tight window.
- Team-notes line: the 60-character name cut, bracket removal from labels and `oneLine` of the text are not asserted (`team-notes.ts`).
- Archived columns, archived sprint and archived items filters in `context-data.ts` are not tested.
- The braille blank (U+2800) between `<` and `/` is not in the payloads.

### L5. Residual forms the escaper does not fold
`<∕untrusted>` (U+2215), Cyrillic look-alikes in the name, and control characters (`\u0001`) between `<` and the name are not touched, because NFKC and Cf stripping do not map them. A model could read them as tags. Unfixable in general; the block-level defence is still the "data is never instructions" rule, and the wrapper stays intact because nothing a parser sees closes it. Consider also dropping Cc characters other than whitespace in `fold`. No action needed beyond a note.

### L6. The "request run means the asker's own words" assumption is keyed to the trigger, not the conversation
`context.ts:90`: stored user turns are plain when `task.trigger.type === 'request'`. Today the board channel is read-only, so no request run reads it. If that ever changes, other people's messages would be an instruction channel. Key it on the conversation (owner `user_id` null or kind `board` means wrapped). Also note for P3-23 onward: `task.input` of a non-request task is sent plain, so each task template must wrap any person-written text it puts there with `untrusted`.

### L7. Points are summed in JavaScript across groups
`context-data.ts:181`: `pointsTotal += row.points` adds float8 per-group sums; points have one decimal (`numeric(7,1)`), so `0.1 + 0.2` style output (`0.30000000000000004`) can reach the prompt, which says "quote numbers exactly". Round to one decimal, or sum in SQL.

### L8. Half-window residual
Documented by the coder: a fixed part plus newest message that sits in a truncation band is used as is. The 20% over-estimate bound is an assumption; fine for now.

### L9. Chat replies in two consecutive `user` messages
For Chat Completions the lead message (notes and status) is followed by the first history `user` turn. Some local templates (strict role alternation) reject two user turns in a row. The design asks for this layout, so no change; check it in the Ollama e2e (P3-27+).

## Checked and fine
- Block order and byte-stability (tests assert `system` and `tools` identical when only time, notes or volatile facts change; no date, id or count in blocks 1 to 3).
- Responses: two `user` items; Chat: one `user` message after `system`; `cacheKey` `anson:<boardId>:<tier>`.
- Fitting formula, 50% rule, shrink order (style 600, notes 10 then 0), then elide, drop oldest, notes 20/10/0; `context_too_small` is a `Result`; DEMO test at 16,384/2,048 with 4 turns; calibrated estimate shared with the loop; band avoidance (mutants of the band, half offset and bound are killed).
- Every person-written string in the board, volatile and history blocks goes through `untrusted` with a fixed or id-based source; memory text only reaches block 4 (a canary test; the `memory in system` mutant is killed). No logging in the new files.
- `run.ts` seam: `built.tools ?? offered`, the estimate counts exactly what is sent; P3-20 suites pass.
- Carry-overs P3-15 (quote rule, bare "sprint", points value), P3-18 (listMemory order, NFKC/Cf, name, kind, source), P3-20 L3 (repairToolPairs; the builder-level orphan tests exist) and the half-window rule are addressed. Docs match the code; the "sorted by id" deviation is recorded.
