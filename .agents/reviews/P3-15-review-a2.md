# P3-15 review A (round 2): approval quote check

Verdict: **not approved**. 0 HIGH, 1 MEDIUM, 6 LOW. Round 1 M1 and L1, L3, L4 (partly), L6, L8, L9 (partly), L10 are fixed. One MEDIUM remains in the L4 fix.

Run results (working tree):
- `npx jest src/server/commands/approval`: 158 passed.
- `npx jest test/integration/approval test/integration/anson-pipeline`: 82 passed (real Postgres, including the savepoint).
- eslint and `prettier --check` on `src/server/commands` and the integration test: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a copy under a fresh scratchpad folder (38 mutants of `approval.ts`, unit tests): 35 killed. Survivors: stripping `Cf` before NFKC only or after NFKC only (each alone is redundant; both removed together fail 5 tests); `failures.includes(null)` rewritten as `every(non-null)` (equivalent). The copy and its `node_modules` junction are deleted; the repo is untouched.

## MEDIUM

### M2. The "keyword directly after the key" rule lets a keyword that belongs to the next key cover the previous key, so the L4 attack still works with a comma, colon, dash or no connector
`everyKeyHasKeyword` marks a key covered when a keyword stands at `j + 1` (directly after it, design rule 3's "DEMO-9 archived"). In `DEMO-14, archive DEMO-9` the keyword `archive` is directly after DEMO-14 as a token (commas are not tokens), and it also leads DEMO-9. Probes, call key set {DEMO-9, DEMO-14}, action `archive_item`:

```
quote "DEMO-14, archive DEMO-9"     message "Summarize DEMO-14, archive DEMO-9"  => confirmed
quote "DEMO-14: archive DEMO-9"                                                  => confirmed
quote "DEMO-14 - archive DEMO-9"                                                 => confirmed
quote "DEMO-14 archive DEMO-9"                                                   => confirmed
quote "DEMO-14 and archive DEMO-9" / "DEMO-14, then archive DEMO-9"             => refused (no_keyword)
```

So the two-request attack of the plan ("Summarize DEMO-14 and archive DEMO-9") is closed only when it is written with "and". With a comma, the user asked to summarize DEMO-14 and the call archives it. Reachable today when the call's key set really has two keys: `item.archive` with `archiveChildren` on a parent whose active child is the summarized item (an epic or story with active children cannot be archived without `archiveChildren`, so the model is pushed to it). Not HIGH because "directly after" is the design's own rule and the shape is narrow, but it is the same bypass round 1 L4 described and the stated fix ("per-key keywords") does not hold for it.

Fix: a keyword directly after key K does not cover K when that keyword stands directly before another target key or is within the distance of one (it belongs to that key). In code: for `k === j + 1`, require that no other wanted key is within `MAX_WORDS_BETWEEN` after k (or that `k + 1` is not a key start). Add tests for the four refused forms above, plus `DEMO-3 archived, DEMO-4 archived` (still passes).

## LOW

### L11. Residual invisible characters and spellings hide a negation in the message
The `Cf` strip and the `non_latin` rule close zero-width, soft hyphen, Cyrillic and Hangul filler (all refused). Still confirmed: `Don\u034f't` (combining grapheme joiner), `Don\u2800't` (braille blank), `Don\ufe0f't` (variation selector), `Don\u17b4't`, `do n\u0338ot` (combining overlay), `do N\u0332OT`. Also not in the list: `nope`, `do nt`, `n o t`, `isn't`, `skip`, `avoid`. These need deliberate hiding in the user's own message, so LOW. Cheap fix: also strip `\p{Mn}` and `\u2800` after NFKC (NFKC has already composed real accents), and add `isn't`/`aren't`/`nope`.

### L12. Brand is compile-time only
`requestMessage?: UserRequestMessage` with a module-private `unique symbol` stops accidental typing of a string, a comment row or a tool-result object (typecheck fails), and `requestMessageFromStoredUserMessage` refuses `assistant`, `tool`, `notice` and a null author. But `{...} as UserRequestMessage` compiles anywhere, nothing at runtime verifies it, and no test or lint rule prevents it. The constructor itself uses that cast. As strong as practical would add one of: a `WeakSet` filled by the constructor and checked in `confirmsUserRequest` (a forged object then yields a proposal), or an ESLint `no-restricted-syntax` on `as UserRequestMessage` outside `request-message.ts`. Also add a `@ts-expect-error` test that a plain `{id, userId, text}` is rejected. P3-20, P3-23, P3-27 still owe their own tests (the doc comment says so).

### L13. Polite questions and common phrasing now propose
`Can you archive DEMO-9?` (clause ends in `?`) and `Please archive DEMO-9, no rush` (a negation word anywhere in the clause) no longer confirm; `start the whole sprint` and `start the new sprint` fail the 1-word sprint distance; a sprint named `Sprint 12 - Onboarding` never confirms `start sprint 12` (the numbered-sprint check compares to the whole name; `start the sprint` still works). All fail closed to a normal proposal and the design text now says so, so this is a usability cost, not a defect. Worth knowing for the P3-38 e2e and eval wording: the model should copy the imperative part ("archive DEMO-9"), which still passes inside "Can you archive DEMO-9?" only if the quote is found... it is found, but the clause check refuses the question, so a polite question always proposes.

### L14. Chaining words
`and`, `plus`, `also` chain keys; `archive DEMO-3 and and DEMO-4` (repeated connector) also passes. Harmless.

### L15. Clause scoping of the new message checks
They are computed per occurrence of the quote and need one clean occurrence (`failures.includes(null)`); a negation in a different sentence or line does not count (`archive DEMO-3 and DEMO-4. Actually no` confirms). That matches the one-clause design, and the integration tests agree. Note only.

### L16. Savepoint
`SAVEPOINT approval_requester` / `RELEASE` wrap the two reads, `ROLLBACK TO` plus `RELEASE` on error, all unit-tested and the integration run passes on real Postgres. If the `ROLLBACK TO` itself fails the outer catch returns a proposal, but the transaction is then unusable; acceptable (connection loss).

## Checks asked for

- **Each fix.** M1: a numbered sprint other than the target in the message clause now refuses even a truncated quote (`start the sprint` vs `start the sprint 13`, `sprint-13`, `#13`, `(sprint 13)`, and a `sprint 13` before the quote); a different clause or line is not counted. L1: 3 words between, bare "sprint" 1 between, boundary tests exist and the mutants (4, 2, sprint 2 or 0) are killed. L2: partly (L11). L3: question and negation anywhere in the clause, extended negation list, each word mutant killed. L4: partly (M2). L6: savepoint, killed by mutants. L8: terminator tests exist. L9: partly (L12). L10: notes fixed.
- **Chaining.** `and`/`plus`/`also` link only neighbouring keys inside the quote (tokens between must all be connectors; commas do not break a link, so `archive A, B and C` passes). It cannot cross clauses: the quote has no terminator and the clause checks run on the message clause around it. `archive A and summarize B`, `summarize B and archive A`, `archive A and then B`, `archive A and show B`, `look at A and archive B` all refuse. The bypass is the M2 form above, not chaining.
- **Legit requests still confirm:** `archive DEMO-9`, `Please close DEMO-3 and DEMO-4`, `archive DEMO-3, DEMO-4 and DEMO-5`, `DEMO-3 and DEMO-4 archived`, `start sprint 12` with target "Sprint 12", `start the sprint` (with "Sprint 12" or "Alpha"), `complete sprint 12`.
- **Brand.** See L12.
- **New tests fail on wrong code.** 35 of 38 mutants killed, all the ones that change behaviour (see run results).
