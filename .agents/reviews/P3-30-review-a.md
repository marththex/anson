# P3-30 review A (round 1)

Verdict: NOT approved. 0 HIGH, 3 MEDIUM, 7 LOW.

Ran: `npm run verify` exit 0 (197 suites, 6773 passed, 2 skipped, coverage 96.3% lines); the new files (outbound, log-privacy, migration-0007, check-outbound, network-project, outbound-guard) 3 times each, green, no open-handle warnings, Jest exits on its own; `npm run check:test-leftovers` clean. Suite count: 192 + 5 new files (outbound.int, log-privacy.int, migration-0007.int, check-outbound.test, network-project.test) = 197. `jest --listTests` gives unit 109, integration 58, network 2, web 28 = 197, no file listed twice, and `integration` + `network` = the 60 `*.int.test.ts` files, so nothing was dropped.

Mutations (in a throw-away copy outside the repo, all reverted by deleting the copy; the repo was not modified):
- `redact()` stops removing registered secrets: log-privacy fails (API_KEY, HEADER_SECRET in a response). Good, the redaction path really runs.
- request log line gets `body: request.body`: fails (password, user text found in logs).
- `run ended` log line gets the response: fails.
- activity feed or `listProposals` stop applying the quote check: the memory.int "may quote a note" test fails.

## MEDIUM

### M1. `reasonQuotesNote` is punctuation-sensitive, so a trivially re-punctuated quote is not found
`src/server/domain/memory.ts:114` (`flatten`) and `:142-153`. `flatten` normalises case and whitespace only. A note is compared as written, so punctuation attached to words breaks both the whole-note match and every 5-word window.
Checked with a scratch script: note `stories above eight points, always need a split before the sprint starts.`
- reason `stories above eight points always need a split` (comma dropped): `false`, so a Viewer reads it.
- reason `stories above eight points - always need a split`: `false`.
- note `never estimate bugs, always timebox them.` quoted as `never estimate bugs; always timebox them`: `false`.
Models routinely drop or change punctuation when quoting. The design text says "ignoring case and spacing", but the decision is to redact quotes for Viewers, and this leaves the common quote through. Notes of 4 words or fewer only match as a whole string, so they are the easiest to slip.
Fix: compare on word tokens, for example `text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()` for both note and reason (also strips zero-width characters if they are added to the class), then keep the 5-word window. Add the cases above to `memory.test.ts`.

### M2. The injection test covers the planner and triage tiers only; the writer tier is never exercised, though the decision note says "every tier"
`test/integration/log-privacy.int.test.ts:457-540`. Scripts exist for `planner-model` and `triage-model` only (`TIER_NAMES` is triage, writer, planner). The writer tier (story drafting, epic breakdown, summaries) assembles its own system text from `tasks/writer.ts`, and drafting takes the very corpus the acceptance names (item text, comment, transcript). A regression that interpolates item text into a writer system prompt passes this test. `.agents/notes/P3-30-decisions.md` says "For every request of every tier", which is not what is run.
Fix: add one run that triggers a writer-tier task (`draft_story` or an epic breakdown over the corpus item, with a `writer-model` script) and put its requests through the same marker scan; or state the limit in the decision and the test name.

### M3. The outbound scan does not flag `await import('node:net')`, destructured or bracketed `net` use
`scripts/check-outbound.ts:196-199` (dynamic import branch) and `:307-315` (alias check). `net` is not in `BANNED_MODULES` (only the connect-style names of a static import are checked), so a literal dynamic import of `net` passes. Scratch probe, all returned `[]`:
- `const n = await import('node:net'); n.connect(80,'h');`
- `const { connect } = await import('node:net'); connect(80);`
- `import n from 'node:net'; const { connect } = n; connect(80);`
- `import * as net from 'node:net'; net['connect'](80);`
The acceptance names `net.connect` explicitly, and the P3-05 carry-over was about exactly the alias gap. A lazy `import('node:net')` is a natural way to write this, not deliberate obfuscation.
Fix: in the `ImportKeyword` branch flag a literal `net`/`node:net` unless the code only uses `isIP`/`isIPv4`/`isIPv6` (simplest: flag it, and allow-list or restructure the one place that needs it); treat a variable bound to `await import('node:net')` as an alias; flag destructuring of an alias (`const {connect} = n`) and `n['connect']`. Add positive fixtures for each in `scripts/check-outbound.test.ts`.

## LOW

- L1. `scripts/check-outbound.ts`: other evasions pass: `const g = globalThis; g.fetch(x)`, `globalThis[k](x)`, `eval("fetch(x)")`, `new Function`, `process.binding('tcp_wrap')`, `const E = EventSource; new E(u)`. The header already says "accidental additions, not deliberate evasion"; accepted, listed for the record.
- L2. `test/integration/outbound.int.test.ts` (importer check of `http.ts`): the regex only matches `from '…http.js'`. `await import('./providers/http.js')` in another module would not be reported by it (the scan does not flag a literal relative dynamic import either). Use the AST (`runtimeImportClosure`'s import list plus dynamic literals) instead of a regex.
- L3. `src/server/domain/memory.ts:142`: cost is O(notes x words x reason length) per reason. Measured about 10 ms per reason with 200 notes of 500 words; real notes are at most 500 characters, so a page of 200 reasons for a Viewer is roughly 0.3 s of event-loop time in the worst case (Viewers only; Members pay nothing). Acceptable now; if it matters, build a `Set` of note 5-grams once per request and look up the reason's 5-grams (linear).
- L4. Only the `reason` field is checked. The proposal `summary`, `preview`, and the before/after `changes` of events can also hold Anson-written text that quotes a note; the docs say only "reason", so this is consistent, but design 9.6 could say plainly that other fields are not scanned.
- L5. `docs/design.md` 3.5 operator procedure: step 2a gives the column values but not the full `INSERT` (the table needs `trigger_type`, `trigger_ref`, `tier` too), and `select distinct e.run_id, e.board_id` would try two rows with one id if the same unknown run id sits on events of two boards (unique `anson_runs.id`); then those events fall into the "clear it" case. The test uses a full statement; paste it into the doc. The disable-trigger step is correctly in one transaction (a failure rolls the `ALTER` back), owner-only, and re-enabled; no applied migration was edited (`git status` shows `migrations/` untouched).
- L6. `test/integration/log-privacy.int.test.ts` builds the chat logger wiring by hand ("the way main.ts does"); if `main.ts` wires something else, this test would not notice. Acceptable; a comment pointing at the `main.ts` lines would keep them in step.
- L7. `providersLowIdLast` (`providers-api.int.test.ts` ~1573): bounded at 60 attempts, the premise `expect` fails loudly (does not skip), good. It relies on the `id = any(...)` probe query and the service's `FOR SHARE` query choosing the same (heap-order) plan; selecting `ctid` directly and comparing page/offset would state the premise without depending on the planner. Mutation by the author (drop `ORDER BY id`) reportedly fails 3+1 tests; not re-run by me.

## Checks that passed

- Acceptance 1: scan on the real sources, allow-list of exactly `providers/http.ts` that must itself go out, importers of `http.ts` limited to `main.ts`, `client.ts`, `model-client.ts`, `base_url` only under `providers/`, `model_providers` written only by `providers/service.ts`; Admin-only provider writes tested for no session, stranger, Viewer, Member and board Owner (401/403 and table state unchanged), plus global-limit test for the test routes.
- Acceptance 2: logs at `info` with pino, request lines restricted to an exact key set, route pattern only (no uuid, key, query), responses, SSE deltas joined, and every public table dumped; a socket spy shows the run only touched the fake provider and the DB. `console` is not used in `src/server` outside `main.ts`/`seed/cli.ts`.
- Acceptance 4: `network` project has no `globalSetup`, `integration` ignores the same list, `test/network-project.test.ts` keeps the list honest in both directions, coverage is merged at the top level (96.3%).
- Acceptance 5: aliased `net` default, namespace and `import = require` forms, `.mts .cts .js .mjs .cjs .jsx .tsx`, `typeof fetch` not flagged; tested positively and negatively.
- Acceptance 8: `checkApprover` unit tests give `board` and `approver` different standings; integration test adds the member-accepts-owner-only case and `overwriteSkipsVersion` both ways.
- Acceptance 10: real staged upgrade 0001-0006, seeded events with and without `run_id`, 0007 and 0008 apply, FK validated, stray run id rolls back atomically, operator path tested.
- Tests are behavioural, no snapshots, no fixed sleeps, no internal mocks (only `jest.spyOn` on `net.Socket.prototype.connect` as a call-through recorder, restored in `finally`).

---

# Round 2

Verdict: NOT approved. 0 HIGH, 1 MEDIUM (new, a regression from the M1 fix), 3 LOW. M1 (English punctuation), M2, M3 and L2-L7 are fixed; L1 accepted.

Ran: `npm run verify` exit 0 (197 suites, 6783 passed, 2 skipped, 96.3% lines); the outbound, log-privacy, migration-0007, memory.int, providers-api, check-outbound and memory.test suites twice more (312 tests, green both times); `npm run check:test-leftovers` clean; no node or postgres process left running; mutation copy outside the repo (junction removed with `rmdir`, repo `node_modules` intact, repo untouched).

## Re-check of round 1

- **M1 (re-punctuated quotes): fixed.** My scratch cases now all return `true`: comma dropped, dash instead of comma, semicolon for comma, NFD vs NFC accents, `e-mail` vs `e mail`, digits with a trailing period, emoji dropped. `src/server/domain/memory.ts`: `flatten` splits on `[^\p{L}\p{N}]+`; five-word runs are a `Set` per notes array (`WeakMap`), one lookup per window (L3 also fixed, linear).
- **M2 (writer tier): fixed.** `log-privacy.int.test.ts:492-547` runs `draft_story_text` on the writer tier and scans planner, triage and writer requests (`new Set([... 'writer-model'])` asserted). Mutation: appending `request.task.input` to the system text in `tasks/writer.ts` (the writer sub-task builder) makes the test fail (`found: ['INJ-TRANSCRIPT-44d']`).
- **M3 (net evasions): fixed.** `await import('node:net')` then `n.connect`, `const {connect} = await import('node:net')`, `const {connect} = n`, `net['connect']()` and the template-literal key are all flagged now; `.then(n => ...)`, an inline `(await import('node:net')).connect()`, `Promise.all([import('node:net')])` are flagged as an unbound dynamic import. No false positives: `const {isIP} = await import('node:net')`, `n.isIP`, `const {isIP} = n` stay clean, and `scanServer` on the real tree returns `[]`.
- **L2** `importersOf` is AST based (static, re-export, `import =`, `require`, literal dynamic import). **L4, L5** design 9.6 and 3.5 updated (full placeholder `INSERT` with `distinct on (e.run_id)`, the two-board case moved to the clearing step). **L6** comment added. **L7** `providersLowIdLast` compares `ctid` (page, offset), loop bounded at 60, the premise `expect` still fails loudly.

## MEDIUM

### R2-M1. Whole-note matching no longer works for unspaced scripts (Chinese, Japanese, Thai) unless the note is flanked by spaces or punctuation
`src/server/domain/memory.ts`, `reasonQuotesNote`: `padded.includes(' ' + note + ' ')`. The padding turns the whole-note check into a word-boundary match, but in a CJK reason the note is almost never separated from the surrounding clause by punctuation. Before the fix a plain `includes` caught it; the five-word windows cannot help, because an unspaced note is one or two "words". Scratch results (note flattened by `loadQuotableNotes`, viewer role):
- note `每个故事必须拆分，否则不能进入冲刺`, reason `原因：每个故事必须拆分，否则不能进入冲刺。` -> true (flanked by punctuation).
- same note, reason `根据规则每个故事必须拆分，否则不能进入冲刺所以改名` -> **false** (embedded in the sentence).
- same with no comma in note and reason -> **false**.
- Japanese note `見積もりは必ず二人で行う` with `理由: …。` -> true (flanked), embedded would be false.
So a Chinese or Japanese board's Viewer reads reasons that quote a note word for word. This is a regression of the guarantee the M1 fix was meant to widen, and the decision note and design 9.6 say "a whole note ... compared as words".
Fix: drop the padding for the whole-note test (`text.includes(note)` on the flattened strings, which are already single-space word joins; the only cost is over-hiding when a note is a prefix of a longer word, e.g. `timebox` in `timeboxed`, which is harmless), or pad only when the first and last characters of the note are not in an unspaced script. Add the embedded Chinese and Japanese cases to `memory.test.ts`.

## LOW

- R2-L1. Case folding uses `toLowerCase`, so `straße` is not matched by `STRASSE` (and other full-case-folding pairs). Rare for a quote; `toLocaleLowerCase` does not fix it either. Accept or fold `ß`.
- R2-L2. `check-outbound` still passes alias reassignment (`const m = n; m.connect()`), a variable key (`n[k]()`), and rest destructuring (`const {...rest} = n`). Same class as the accepted L1 (deliberate evasion).
- R2-L3. Notes of 4 or more characters but fewer than five words match only as a whole word sequence in the reason; a one-word note such as `timebox` hides any reason containing that word (over-hiding, not a leak). Fine for a backstop; mention in design 9.6 if it ever confuses a Viewer.

---

# Round 3 (delta check)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW (informational).

Ran only `timeout 900 npx jest src/server/domain/memory test/integration/memory`: 2 suites, 68 tests passed. I did not run verify (the coordinator was running it). The node processes still visible are not mine; I started nothing that is still running.

## R2-M1: fixed
`reasonQuotesNote` now tests `text.includes(note)` on the word-reduced strings, and `flatten` folds `ß` to `ss`. My scratch cases, all as expected:
- Chinese note embedded in a sentence (with and without commas): true. Punctuation-flanked: true. Japanese flanked: true. A Thai-script note embedded in a spaced reason: true.
- A clause-only partial CJK quote stays false (a paraphrase-class case, accepted).
- Earlier English cases (comma dropped, dash, semicolon, NFD accents, `e-mail`, digits, emoji) still true; `STRASSE` vs `straße` now true (R2-L1 closed); unrelated reason false; 3-character note still ignored.
- Over-hiding: a note is now matched as a substring of the reason, so `use uk spelling` hides `reuse uk spellings`, and a four-letter note such as `ship` hides a reason containing `relationship`. This only hides more, never leaks; accepted per the orchestrator.
- Linearity: the whole-note test is one `includes` per note (at most 200 notes, reason short) and the five-word windows are a `Set` lookup each, so a reason costs O(notes x reason length + words).

## LOW (informational, no action needed)
- R3-L1. `MIN_QUOTE_CHARS = 4` counts characters, so a short but meaningful CJK note of 2-3 characters (for example `拆分`) is ignored; the same note in English would be longer than 4. Consider a lower bound for unspaced scripts if it ever matters.
- R3-L2. R2-L2 (alias reassignment, variable key, rest destructuring in `check-outbound`) stays accepted as deliberate evasion, like L1.
