# P3-15 review A (round 3): approval quote check

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 5 LOW (non-blocking, listed for the coder or a later task).

Run results (working tree):
- `npx jest src/server/commands/approval`: 188 passed.
- `npx jest test/integration/approval test/integration/anson-pipeline`: 82 passed (real Postgres).
- eslint and `prettier --check` on `src/server/commands` and `test/integration`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- Mutation run on a fresh copy outside the repo (19 mutants of `approval.ts` and `request-message.ts`, plus 3 manual): all behaviour-changing mutants killed. Survivors, all equivalent or redundant: greedy matching instead of augmenting paths (a 300,000-case random comparison of the two matchers found 0 differences, so the augmenting step is dead code for this geometry), dropping the "no other key between" clause of `reaching` (the one-keyword-per-key matching subsumes it), and the single-letter test as `[a-z]` instead of `\p{L}`. The copy and its `node_modules` junction are deleted; the repo is untouched.

## M2 is closed
Probes, call key set of two or three keys, `archive_item`:
- Refused (`no_keyword`): `DEMO-14, archive DEMO-9`, `DEMO-14: archive DEMO-9`, `DEMO-14 - archive DEMO-9`, `DEMO-14 archive DEMO-9`, `DEMO-14 / archive DEMO-9`, `DEMO-14 (archive DEMO-9)`, `DEMO-14 then archive DEMO-9`, `DEMO-14 and archive DEMO-9`, `summarize DEMO-14 and archive DEMO-9 and DEMO-5`, `DEMO-14, archive DEMO-9 and DEMO-5`, `DEMO-14, archive DEMO-9, DEMO-5`, `archive DEMO-3 and look at DEMO-4 and DEMO-5`, `archive DEMO-3 and DEMO-4 and summarize DEMO-5`, `read DEMO-5 and archive DEMO-3 and DEMO-4`, `summarize DEMO-4 and also archive DEMO-3`, `DEMO-14 archived and DEMO-9`.
- Still confirm: `archive DEMO-9`, `close DEMO-3 and DEMO-4`, `archive DEMO-3, DEMO-4 and DEMO-5`, `DEMO-3 archived, DEMO-4 archived`, `archive DEMO-3 and archive DEMO-4`, `archive DEMO-3, archive DEMO-4`, `DEMO-3 and DEMO-4 archived`, `please archive DEMO-3 and DEMO-4`, `remove DEMO-3 and DEMO-4` (change_scope_active), `archive DEMO-3 plus DEMO-4 plus DEMO-5`.
- Sprint forms unchanged and still pass (`start sprint 12` with "Sprint 12", `start the sprint`).
- Matching: each keyword is owned by one key (the key it leads within 3 words with no other key between, or the key it directly follows), so one keyword cannot cover a previous and a next key. Chaining reaches a key only through `and`, `plus` or `also` with nothing else between neighbouring keys, so a non-target verb standing between two keys ("summarize B and archive A") breaks the chain. Repeated keywords work (`archive A and archive B`).

## LOW

### L17. A non-target verb before a chain whose last key has a trailing keyword still confirms
`summarize DEMO-4 and DEMO-3 archived`, `show DEMO-4 and DEMO-3 closed`, `read DEMO-5 and DEMO-3 and DEMO-4 archived` confirm for the full key set. The chain rule cannot see that "summarize" introduced the first key; the trailing keyword ("directly after", the design's "DEMO-9 archived") then covers all. It needs a call that touches both keys (`archiveChildren` on a parent and child) and unusual wording ("closed" can be an adjective). Possible tightening: a trailing keyword covers a chain only when no non-connector word precedes the chain's first key in the quote (other than polite words), or limit chain coverage to leading keywords.

### L18. `don´t` (acute accent as apostrophe) and similar still hide a negation
`fold` maps U+00B4 to `'`, but NFKC runs first and turns U+00B4 into a space plus a combining acute; the combining mark is then stripped and `don´t` becomes `don t` (two words), so the negation is missed (`please don´t archive DEMO-9` confirms). So is `don′t` (U+2032), `do n't`, and a hyphenated `do-not` or `hold-off` (one token each). This is a typed-by-accident case, not only an adversarial one. Fix: map `´` and `′` to `'` before NFKC, and treat the token pair `don`/`t` (and other `X`/`t` contraction stems) and hyphenated `do-not` as negations. Synonyms (`avoid`, `skip`, `leave`, `keep`), leet (`n0t`), and accented variants (`nót`) cannot be covered by a list; accepted.

### L19. The M2 matching has an untested augmenting step
Greedy matching gives identical results on 300,000 random quotes, so the recursive step is equivalent here. Either drop it for simplicity or add a test that needs it.

### L20. The branded message
Correct: a module-private `WeakSet` filled only by `requestMessageFromStoredUserMessage`; `confirmsUserRequest` returns the empty set unless `isUserRequestMessage(actor.requestMessage)`; the tests cover a cast literal, a spread copy and a `@ts-expect-error`; mutants (add off, always-true, check off) are killed. Residuals: the objects are not `Object.freeze`d, so ordinary code with a non-readonly alias could change `text` after creation; and a message that went through JSON or `structuredClone` is unregistered and proposes (safe). Freeze the object in the constructor. P3-20, P3-23 and P3-27 still owe their own tests, as the doc comment says.

### L21. Letter-run and punctuation spellings
`n-o-t`, `do n.o.t`, `nt` and `do-not` are single tokens or split by a terminator and are not caught; `n o t`, `n_o_t`, `d o n ' t`, `nope`, `nah`, `isn't`, `hold  off` and all the combining-mark, braille-blank, variation-selector and Cf variants are now refused. Same family as L18.

## Checks asked for
- L11: the invisible-character family is closed (U+034F, U+2800, U+FE0F, U+17B4, U+0338, U+0332, zero-width, soft hyphen, word joiner, Cyrillic and Greek lookalikes). Remaining easy tricks are the punctuation spellings of L18 and L21.
- Brand check: correct (L20).
- New tests fail on wrong code: yes (see run results).
