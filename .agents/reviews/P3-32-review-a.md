# P3-32 review A (round 1)

Scope: uncommitted change for P3-32 (wizard step 2 "Connect a model", step 5 "Tell Anson about the project"), sse.ts / openStream, AnsonOff, Shell sidebar status.

## Verdict: APPROVED (0 HIGH, 0 MEDIUM, 6 LOW)

## What I ran
- `npx playwright test --project=chromium e2e/setup-wizard.spec.ts` (global setup, Edge): 4 passed (26 s). A bare `npx playwright test e2e/setup-wizard.spec.ts` (no `--project`) also runs the `smoke` project, whose first test fails with "needs a fresh instance" because no `ANSON_BASE_URL` instance exists. That is an invocation artefact, not the change.
- Throwaway browser script (fresh e2e server + fake model server, Edge, light and dark axe) walking the whole flow: step 2 empty, step 2 connected (provider added, tiers saved, Test connection), Continue, board, invite, step 5 empty, step 5 after a send (reply read back from the stored thread), reload resume, Finish setup, board page. Axe: zero violations (any impact) on step 2 empty, step 2 connected, step 5 empty and step 5 after send, both schemes. Focus lands on the h1 of step 2, 3 and 5. Saved progress after step 2 Continue: `done: [admin, model]`. Reload on the invite step resumes there. Reload on step 5 shows the stored thread. After setup the board shows no "Anson is off" (model connected).
- SSE parser fuzz: every 2-chunk split position of a CRLF stream with a multi-line `data:`, a comment and a 4-byte emoji; same stream with LF. LF: 0 bad splits. CRLF: 3 bad splits (see L1). Bare CR line endings are not recognised (L1). `Response(null)` / 204 yields nothing.
- `npm run verify`: exit 0 (lint, typecheck, jest with coverage, build). `npm run check:test-leftovers`: clean.

## Findings

### LOW

**L1 - sse.ts:36-37: CRLF normalisation per chunk breaks when a chunk ends in `\r` and the next starts with `\n`** (and bare `\r` is not a line end).
`buffer += decoder.decode(...).replace(/\r\n/g, '\n')` replaces inside one chunk only. Stream `event: run\r\ndata: {...}\r\n\r\n` cut right after the `\r` gives event name `"run\r"` (so the `run` frame is ignored and Stop stays disabled) and a cut inside the final `\r\n\r|\n` loses the last frame. Reproduced with all 3 split positions in a 2-chunk fuzz. The Anson server writes `\n` only (`anson-stream.ts` `frame()`), so this needs a CRLF-rewriting proxy; the parser claims CRLF support and its test never splits between CR and LF. Fix: normalise on the whole buffer (`buffer = (buffer + text).replace(/\r\n?/g, '\n')` after holding back a trailing `\r`), or split frames on `/\r\n\r\n|\n\n|\r\r/`. Add a test that splits between `\r` and `\n` and one that splits a multibyte character (it works today, but is untested; also no multi-line `data:` test).

**L2 - StepModel.tsx:41-48 + ModelsTab: two live status lines say the same thing.**
With a connected model the page has `<p role="status">A model is connected: all three tiers point at an...` (ModelsTab) and `<p role="status">A model is connected. Continue to the next step.</p>` (wizard). Both are polite regions that change together, so a screen reader announces twice. Fix: make the wizard line non-live (the disabled state of Continue is the information) or fold it into `aria-describedby` of Continue.

**L3 - AnsonOff.tsx:46-62 / ModelsTab: sidebar "Anson is off" can stay up to 30 s after a model is connected.**
Prompts query has the global `staleTime` 30 s, `refetchOnWindowFocus: false`, and neither the tier save nor Test connection invalidates `['board', key, 'anson', 'prompts']`. An admin who follows the sidebar's "Connect a model" link, saves tiers in under 30 s and returns to the board still sees "Anson is off". Fix: in ModelsTab's success path call `queryClient.invalidateQueries({ queryKey: ['board'] , predicate: ... 'anson','prompts' })` (or export a PROMPTS key prefix from AnsonOff and invalidate it).

**L4 - StepInterview.tsx:113-114 / 307-308: proposals of this interview can be missed.**
(a) `GET proposals?status=pending&limit=200` is oldest-first, so a board with more than 200 pending proposals never lists the interview's; (b) the scoping is "proposal.runId is a runId of a stored thread row". A run that proposed something and then failed or was cancelled before storing any row of its own leaves a proposal that is in Needs you but not listed as "Proposed by Anson" here. Not a leak (the list only shrinks). On a new board (a) cannot happen; (b) is rare. Accept, or note in decisions.md.

**L5 - Tests: fixed sleeps.** `setTimeout(resolve, 20)` for absence assertions in StepInterview.test.tsx:312,327, AnsonOff.test.tsx:53,60,66, SetupWizard.test.tsx:333, and `5` in sse.test.ts:33. They are negative checks ("nothing was read") and cannot flake red-to-green wrongly, but the brief and house style prefer a deterministic wait (e.g. await the last expected request, or flush with `await act(async () => {})`). `api.openStream` tests live in AnsonOff.test.tsx; they belong in a `client.test.ts`.

**L6 - Smaller things.**
- CSS classes `anson-off`, `anson-status`, `chat-log` have no rule anywhere in `src/web`: the notice is unstyled (still axe-clean, readable). P3-33 should style it.
- `safePath` (StepInterview.tsx:28) lets `/\evil.example` through (`startsWith('/')`, not `//`). Browsers read `/\` as `//` for a middle- or ctrl-click on the rendered `<a href>`. Links only ever come from the server (`SETTINGS_MODELS`), and the stored-row path is server written, so nothing user or model controlled reaches it today. Cheap hardening: also refuse a backslash, and anything not matching `^/[A-Za-z0-9._~/?#=&%-]*$`.
- Phase-2 installs: an admin who finished setup before this change and opens `/setup` by URL is offered step 2 (and 5 if a model gets connected). Nothing links to `/setup` after setup (no nag, no redirect), the board is found and kept, and finishing just saves progress. Acceptable; it is documented in the decisions note.

## Checked and fine
1. e2e: spec passes; axe clean as above. openStream: POST with `X-CSRF-Token`, `credentials: 'same-origin'`, `Accept: text/event-stream`; non-2xx parsed like `request()`; abort rethrown, network failure becomes `internal`; 204 / null body yields no frames; abort cancels the reader and the generator's `finally` cancels again on early exit.
2. Skip combinations: model skipped -> `[model, project]`; board skipped -> `[board, invite, project]`; both -> union, deduped by `knownSteps` (disjoint from `done`, which the server schema needs); connect + invite skipped -> step 5 still shows; old saved states with `model` or `board` skipped settle step 5 via `visibleStep`. Server `step` field and client agree for all combinations tested in the unit tests; the web never reads the server's `step`.
3. Step 2 uses the instance-Admin wizard (Setup redirects non-admins), so `/api/admin/*` is available; the Models tab is unchanged apart from `export const TIERS_KEY`. Continue is on only when `modelConnected`, Skip always.
4. Interview: the count, "N left", paused alert and disabled Send, no-model notice with Skip, 403 for a non-Owner, 429 text with seconds, send refused keeps the draft, Stop enabled only after the `run` frame, stale responses ignored by AbortController checks, effects cleaned up. Reply read back after stream end. Proposals listed come only from this thread's run ids.
5. AnsonStatus: one query per board key (cached under one key), disabled without a board, silent on error/loading; admin gets the link, others "Ask an admin". Request counts in the browser run: prompts GET once, wizard status 3 (mount, mount after reload, after send), proposals 3.
