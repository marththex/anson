# P3-21 review A, round 2

Verdict: **approved** (0 HIGH, 0 MEDIUM, 3 LOW).

## What I ran
- `npx jest src/server/anson src/server/domain test/integration/context-fit test/integration/agent-loop`: 22 suites, 394 tests passed.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- design.md: still all CRLF (1580 of 1580 lines); the L9 layout is described in 7.5 "As built".
- Mutants in a copy outside the repo (deleted afterwards).

## Fixes checked
- **M1 (fixed, test bites).** `context-data.ts` `loadThread` runs first and the rejection query has `AND ($3::boolean OR command_name NOT LIKE 'memory.%')`. Mutants "clause removed", "always allowed" and "always hidden" are all killed by the new integration test (Viewer does not see the reason, Member does).
- **M2 (fixed, test bites).** The pattern is `OPEN GAP (?:(/) GAP)? (names)`. Mutating it back to the old two-gap form is killed by the 200k-character timing test. My own timings at 200,000 characters: `&#`+zeros, `&#0` repeated, hex entities, braille runs, `< / ` repeated, `</` repeated, `<`+slashes, `\u003` repeated, `&lt` repeated, mixed gap and ZWSP, Cyrillic after `<`, name prefixes, a long NFKC expansion, controls and lone surrogates all take 10 to 26 ms. `untrusted('x', '<'*200k + ' '*200k)` takes 30 ms. The other regexes (`safeSource`, `LINE_BREAKS`, `IGNORED`) are single linear classes.
- **L3 (fixed).** A missing conversation gives `channel: true, mayReadMemory: false`. Three mutants (open, notes open, channel false) are killed.
- **L9 (fixed).** For Chat the lead message and the first user turn are one message joined by `CONVERSATION_MARK`; later adjacent user turns are joined by a blank line; Responses is unchanged. Mutants "no merge", "mark off" and "only first merge" are killed. The merge happens after trimming and only joins plain strings, so every `<untrusted>` wrapper stays closed (they close before the join); `repairToolPairs` and `lastUserIndex` run on the unmerged list, and the loop's own `forTarget` and `repairToolPairs` run after, so tool pairs are untouched. Blocks 1 to 3 are byte-identical in both formats.
- **L6 (fixed).** Wrapping is keyed on `trigger.type === 'request' && !channel`. Both mutants (flag ignored, trigger ignored) are killed. The wrap is applied once to the raw `input.history` at each build, so it is not applied twice (a second pass would turn the inner tag into `<\untrusted`, which is also stable).
- **L5 (fixed, no over-escape).** Cyrillic and Greek letters, slashes and control characters are folded only in the skeleton used for matching. Ordinary Russian text, `a<b`, `5 < 6` and `<untrustedFoo>` come out right (`<\untrustedFoo>`, an over-escape that is harmless). Both L5 mutants are killed.
- **L1 (fixed).** The system prompt now says notes are internal and not to be quoted in board-channel posts or to read-only members; the mutant is killed.

## LOW
1. **L7 rounding is not tested.** Replacing `roundPoints` by the identity survives both the unit and integration suites. Add a case with points such as 0.1, 0.2 in different status groups.
2. **L9 changes the layout the design describes ("a second message with role user").** It is documented in design 7.5 and the decisions note, and it is a deliberate choice for strict chat templates. Check it in the Ollama e2e (P3-27 onwards).
3. **Look-alikes of other scripts are still not folded** (known limit, stated in the code). The defence behind the escaper is the static rule that data is never an instruction.

An empty directory `scratchpad/mut` that I could not remove ("busy") is left from my first attempt; it holds nothing.
