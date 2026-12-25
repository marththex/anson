# P3-28 review A (round 1)

Verdict: **not approved** (0 HIGH, 3 MEDIUM, 6 LOW).

Run: `npx jest src/server/anson/draft-fallback ...tools.test.ts ...context.test.ts` (279 pass), `npx jest test/integration/drafting` (14 pass). `npm run verify`: see the end of this file.

## What was checked and is fine

- `ToolAccess.grant` is reached from one place only, `run.ts:621`, inside `draftFallback`, which runs at most once per run (`draftFallbackFired`), always with `['items']`. The model, tool results and pasted text cannot call it: `request_tools` and `admit` still go through `requestGroups` / `load(..., true)` and keep the cap of 3. `grant` filters to chat groups and uses the same `load` (size verdict, 4,000/6,000 budget, 50% rule), so the size budget is kept. Tools of `meta` and `task` groups cannot be granted.
- Role permissions are unchanged: `grant` adds nothing the pre-grant had not already added (see L3). A Viewer may chat (`api/anson-chat.ts`); Anson's writes are decided by the autonomy matrix and the approval quote (`commands/approval.ts`, which needs a Member or Owner and never confirms a create), not by the requester's role in the loop. So "a Viewer cannot gain write tools through the fallback" holds only in the sense that nothing changed; the existing behavior (a Viewer's "create a story" is applied on an Autopilot board, proposed on a supervised one) is pre-existing and not touched by P3-28. No Viewer test exists in the new files (L4).
- The request text is `this.requestMessage.text`, the stored `user` row named by the trigger ref (`loadRequestMessage`, brand-checked); never model or tool text.
- Re-prompt accounting: the re-prompt returns `'again'`, so the next loop pass runs the cancel check, the pause check, `maxSteps`, the tier lookup, `loadGuardInputs` and `guard()` before the call; `model_calls` and run totals are recorded by the ordinary path (the integration test checks 3 rows, sums and `steps = 3`). `this.partial` is reset before every call, so P3-27 partial text of the first reply does not leak into the second. The notice is posted with `postNotice` into the run's own thread and is skipped for sub-task runs (`subtaskOf`), so P3-25 silent children are unaffected. The fallback is restricted to `chat` and `draft` runs with a request message, so scheduled runs and sub-tasks cannot reach it.
- The notice text is fixed and holds no model text.
- Epic key scope: `parentKey` is looked up with `board_id = ctx.boardId`; the "another board's epic" test checks `not_found` and no writes. Items are created only through `create_item` (the command pipeline); proposals vs applied follow autonomy and warm-up (tested for both). `extract_tasks` is bounded by `ExtractedTasks` (max 25 tasks, title 200, notes 1000) and its text is wrapped as `<untrusted source="pasted_text">`; titles come back as `UserText`.
- `DRAFTING_RULES` is about 139 tokens, appended to the static block 1 (`TASK_INSTRUCTIONS.chat` / `.draft`), so block order and the stable prefix of P3-21 are kept; static block is 1,059 tokens (allowance 1,500, asserted by an existing test). Impact on an 8k tier is under 2% of usable and the 50% rule still holds.

## Findings

### MEDIUM

**M1. Quadratic regex work on a long reply blocks the event loop** (`src/server/anson/draft-fallback.ts:75-78, 90, 110`)
`STORY_HEADING` (`^\s*(?:#{1,6}\s*)?[*_]{0,3}\s*(?:title|...)`) has adjacent `\s*` groups, and `TRAILING` (`/[\s*_`"'...]+$/` run through `String.replace`) restarts at every position of a run of trailing characters. Both are O(n^2) for one long line. Measured with `tsx` against the real module (`decideDraftFallback`, request "draft a story"):

| reply | 20,000 chars | 200,000 chars |
| --- | --- | --- |
| spaces then `x` | 308 ms | 31 s |
| `#` + spaces + `x` | 315 ms | 31 s |
| spaces `*` spaces `x` | 340 ms | 34 s |
| `x` + `)` x n + `x` (or spaces, or `*`) | 150 ms | 15 s |

A looping or degenerate model (long runs of spaces or brackets are common failure modes of small models), or a user who asks "draft a story, then print 100k spaces", blocks the single Node thread of the whole server for tens of seconds, in a function that every no-tool reply to a "draft/write/create ... story/task" request goes through. `pregrant.ts` documents "every pattern is linear"; this file breaks that rule, and no test covers a long input.
Fix: avoid the nested quantifiers. Trim each line with a char scan (or `trimEnd()` then strip the trailing set by a backwards loop) instead of `replace(TRAILING, '')`; make `STORY_HEADING` linear (`line.trimStart()`, then strip a bounded prefix, then compare the next 5 or 19 characters case-insensitively), and cap the analyzed text (for example the first 20,000 characters, plus the last non-empty line). Add a test with 200,000 characters of spaces, brackets and `*` that must finish in a few ms.

**M2. The trigger is any occurrence of the words anywhere in the message, so questions and pasted text force a "Create it" turn** (`draft-fallback.ts:57-67`, used at `:121`)
Measured: `decide('How do I create a task?', '1. Click Add\n2. Fill in the title\n3. Save')` gives `reprompt`; so do `'Write a summary of the open bugs'` with a 3-bullet answer, and `'Summarize this email:\n"Please create a task for the audit"'` with a 3-bullet summary. The model is then told "Create it with the tools instead of describing it" with `items` loaded, so on an Autopilot board it can create an item nobody asked for (or a proposal on a supervised one), and if it only repeats the text the user gets the wrong notice "Anson wrote the item as text but did not create it". The third case is the pasted-content route: text pasted from an email or transcript is part of the stored user message and contains the trigger words, which turns any bullet-list answer into a forced write turn (writes are still gated by autonomy and the approval quote, but this is the strongest push toward a write the loop has). Focus point 2 asked for exactly this check; the only test of "does not run" is a message with no verb at all ("Show me an example of acceptance criteria").
Fix (still within design 7.4 rule 3, which says the message "asks to create or draft an item"): require the verb to start the request or follow "please/can you/could you/let's/I need you to", with the noun within the next ~4 words (`draft|write|create (a|an|the|some|new|user|follow-up)* <noun>`); do not match when the request is a question that starts with how/what/why/which/where/can I/does; look only at the first line or first ~300 characters of the message so pasted bodies are not scanned. Add unit and integration cases for the three examples above.

**M3. Integration tests do not pin the loop wiring: two mutations survive** (`test/integration/drafting.int.test.ts:274-330`, `run.ts:536`, `run.ts:621`)
In a copy of the repo outside the tree I removed (a) `this.calledTools.add(call.name)` and (b) `access.grant?.(['items'])` from `run.ts`; `test/integration/drafting` and `draft-fallback.test.ts` still pass 47/47 for both. (Removing `this.draftFallbackFired = true` is caught.)
(a) matters: the spec'd reply of an extraction or a breakdown is a bullet list of the created keys (REQ-DRAFT-04#2, "replies with a list of keys"); with the called-tools set empty the fallback would re-prompt after a successful create and create the items a second time. The unit tests cover `decideDraftFallback(tools: ['create_item'])` but nothing checks that the loop feeds it. All extraction and creation tests end with a one-line reply ("Created two tasks.").
(b) is vacuous in practice: every fallback trigger word (draft, write, create + story, bug, task, spike, epic) is also a pre-grant word (`pregrant.ts` ITEM_WORDS), so `items` is already loaded when the fallback fires, and the test's `toolNames` contains `create_item` before and after the grant. The `ToolAccess.grant` unit test in `tools.test.ts` tests the method, but no run-level test shows the grant doing anything.
Fix: add an integration test "Create tasks from these notes" where the model calls `create_item` three times, then replies with three bullet lines of keys, and assert exactly 1 planner call after the creates and 3 items (no re-prompt, no duplicate). For the grant, either drop the dead call (and `ToolAccess.grant`) or test it with a tier whose window refuses the pre-grant but allows the fallback grant, or a unit test of `RunDriver` with an access stub that records `grant`.

### LOW

**L1. +8 token tolerance and the 3200 to 3400 window** (`src/server/anson/context.test.ts:824-825, 1366-1367`). Legitimate in cause: `DRAFTING_RULES` adds about 139 tokens to the fixed part, so the smallest window at which the tool-result cut test can still build moves up by about 200 tokens (2 x 139 because the fixed part must be at most half of usable). I removed the tolerance in a copy: the sweep fails once, by 2 tokens (4471 vs 4469) at one window; with the old prompt the largest margin was -3.5, so the test's `estimateRequest` and the builder's calibrated measure differ by a few tokens either way and the old prompt just did not land on it. So the change hides no regression, but a tolerance of 8 is wider than the 2 observed and applies to every window of the sweep. Suggest `+ 3`, or compare against the builder's own `fit.fixedTokens`.

**L2. `draft_story_text` alone suppresses the fallback** (`draft-fallback.ts:35, 117`). A run that calls `draft_story_text` (which only returns text) and then pastes the story as the final reply never creates the item and gets no re-prompt. This is the literal wording of design 7.4 ("no `create_item` or `draft_story_text` call") but it leaves REQ-DRAFT-02#4 open for the common two-step flow. Consider counting only `create_item` once `draft_story_text` has been called, or note the gap in decisions.

**L3. A fallback re-prompt can run with no `create_item` available** (`run.ts:621`). The result of `grant` is ignored. If the size rule refused `items` for a small window, the model is told to create it with tools it does not have, then the run ends with the notice, after a wasted call. Skip the re-prompt (and end with a notice) when `items` is not loaded after `grant`.

**L4. No test for a Viewer, a cancel, or a budget stop during the re-prompt.** The code path is the loop's ordinary guard (read above), so no bug, but "the re-prompt honors the guard" is only argued by code reading. A test with a run budget just below the second call, and one with a Viewer requester on a supervised board (the create must become a proposal), would pin it.

**L5. The injection test proves little** (`drafting.int.test.ts:469-498`). The fake model follows its script, so "an injected order changes nothing" passes whatever the code does; only the wrapper assertions (`<untrusted source="pasted_text">`, `subtask:extract_tasks:title`, no tools in the triage call) have teeth. Rename it or add a case where the script makes the planner act on the injected order and assert the matrix or the quote blocks it.

**L6. Non-English requests never trigger the fallback** (`draft-fallback.ts:30-48`, only English verbs and nouns). Same as pre-grant and the design; mention in decisions so nobody expects it.

## Other checks
- Unicode: NFKC folds full-width `？` and letters; zero-width characters inside a keyword defeat the match, which fails open (no fallback). Empty or whitespace-only replies are caught earlier by `onFormatFailure` and never reach the fallback.
- No snapshots, no internal mocks (the fake model server only), no fixed sleeps in the new tests.

## Verification

`npm run verify`: exit 0 (lint, typecheck, 190 suites, 6612 tests passed and 2 skipped, 96.26% line coverage, build). `npm run check:test-leftovers`: no leftovers. Mutation copies and the perf scripts were outside the repo (scratchpad) and the repo was not modified; the node_modules junction was removed before deleting the copy.

# Round 2

Verdict: **not approved** (0 HIGH, 1 MEDIUM, 3 LOW). Round-1 M1 and M3 are fixed; M2 is fixed for its three cases but the new trigger is now too narrow (M4).

## Round-1 findings, re-checked

- **M1 (quadratic regexes): fixed.** I re-ran my shapes against the new module at 200,000 characters (spaces then `x`, `#`+spaces, spaces `*` spaces, closing brackets, stars, bullets of spaces, digits, a 200k-character request, `?` runs, NFKC-expanding ligatures): every one takes 0 to 1 ms (was 15 to 34 s). The code has no nested quantifiers left (`endsWithQuestion` and `isStoryHeading` are bounded scans; reply head and tail are capped at 4,000 characters; request at 300 characters).
- **M2 (false positives): fixed for the reported cases.** `asksToCreateItem` returns false for "How do I create a task?", "Write a summary of the open bugs" and the pasted-email case, with and without a story-shaped reply. See M4 for what it now misses.
- **M3 (wiring mutations): fixed.** In a fresh copy outside the repo I removed `this.calledTools.add(call.name)`: the new test "does not re-prompt after successful creates whose reply lists the keys as bullets" fails. Replaced the `create_item`-loaded check by `if (false)`: "ends with the notice and no re-prompt call when items is not loaded" fails. Removed `draftFallbackFired = true`: "runs only once" fails. `ToolAccess.grant` is gone, so the vacuous grant is gone too; nothing in `run-types.ts`, `groups.ts` or their tests refers to it any more.
- **L1: fixed** (+3, observed 2). **L3: fixed** (notice, no wasted call, tested at an 11,000-token window). **L4: tests added** (Viewer on a supervised board gets a pending proposal; run budget stops before the re-prompt with one model call; cancel while the re-prompt call hangs). Note the Viewer test pins today's behavior (the matrix decides, not the requester's role): on an Autopilot board a Viewer's request would still be applied. That is pre-existing and outside P3-28. **L2, L6: accepted** as documented design wording. **L5** (injection test with a scripted model) was not changed; still LOW.
- The fallback no longer touches the budget guard, so the guard test depends on token arithmetic (`first.tokens_in * 2 + 1,024 + 500`); it passed, and the drafting world has its own calibration, so I do not expect flakiness.

## New findings

### MEDIUM

**M4. The new trigger misses ordinary legitimate requests, so the fallback silently stops protecting them** (`src/server/anson/draft-fallback.ts:127-148`, `asksToCreateItem`)
It needs the first non-empty line to start with an allowed lead word, then draft/write/create, then only words from the short `MODIFIERS` list, then the noun. I ran 37 phrasings; these requests no longer trigger (pre-round-2 code and design 7.4 rule 3 would fire):

| request | why it misses |
| --- | --- |
| `Hi Anson,\nplease draft a story for login` | first line is a greeting; the request is on line 2 (the case the coordinator named) |
| `Hello!\n\nCreate a story for login` | same |
| `Could you please write a detailed user story for login`, `Draft a good story`, `Create a detailed task for X`, `Create a high priority bug`, `Draft a technical spike`, `Write an acceptance-tested story`, `Draft a Jira-style story` | any adjective not in the 16-word list |
| `Draft two stories for X`, `Please draft one more story`, `Draft me a story for login` | number word, "more", "me" |
| `OK, draft a story for it`, `Yes please, draft the story`, `Sure. Create the task`, `Thanks! Now create a bug for that` | follow-up turns that open with ok, yes, sure, thanks |
| `Create ANS-5 children as stories` | item key between verb and noun |

(The eval phrasings of design 14.4 and "Can you draft a story for X", "Anson, write up a bug for ...", "Let's create ...", "I need you to create ..." do trigger.) The fallback exists for small models that answer a plain request with a plain-text story; a user who writes "Draft a detailed story for login" or says hello first gets the old failure (story only as chat text, REQ-DRAFT-02#4 and REQ-TOOL-08#1c unmet) with no re-prompt and no notice. The integration tests all use the short canonical phrasings, so none of this is pinned.
Fix: keep the question and pasted-text protection but widen the match: (1) take the first non-empty line that is not only greeting/lead words (skip lines of at most 3 words that end in `,` `!` or `:` and hold no verb); (2) allow up to 4 arbitrary words between the verb and the noun, but stop at a sentence mark, a colon or a quote (so `Summarize this email:\n"Please create a task..."` stays false, because the line before the quote does not start with the verb); (3) add `ok/okay/yes/sure/thanks/now/then/so/great` to `LEAD_WORDS`; (4) add tests for each row above.

### LOW

- **L7. Verb list is `draft/write/create` only (design wording), so "Make a story", "Add a story" never trigger the fallback; pre-grant still grants `items`.** Intended by the design; mention in decisions next to L6.
- **L8. `draftFallbackFired` is set before the `create_item` availability check** (`run.ts:621-626`). Harmless (the run ends right after), but the flag reads as "re-prompt ran" in the comment at its declaration; fix the comment or set the flag after the check.
- **L9. `endsWithQuestion` ignores the closer `]`/`)` set only partly:** `TRAILING` has `)`, `]`, `}` and `>` but not `.` after `?` ("Which format?."), irrelevant in practice; no action.

## Verification

Unit, tools, context and `test/integration/drafting` suites: 318 tests pass. Full `npm run verify` and `check:test-leftovers`: see below.

Full `npm run verify`: exit 0 (190 suites, 6637 tests passed, 2 skipped, 96.28% lines). `npm run check:test-leftovers`: no test leftovers. The mutation copy (outside the repo) and its node_modules junction were removed; no process of mine is still running.

# Round 3

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW). The orchestrator runs the full `npm run verify`; I ran only the two jest suites and `check:test-leftovers`.

## M4 re-check
- All 37 round-2 phrasings now trigger except "Make a story for login" and "Add a story for login", which are outside the design's verb list on purpose (L7, noted in decisions; pre-grant still grants `items`). Greeting-only first lines ("Hi Anson,\nplease draft a story…", "Hello!\n\nCreate a story…"), adjectives, number words, "me", follow-up openers (ok, yes, sure, thanks, now) and an item key between verb and noun all match.
- New cases I tried: `Write a story about our team offsite for the newsletter` triggers (the design's rule: write + story; if the model answers it with a plain story and no call, creating it is the intended behavior, so acceptable). `Hi\n\nPlease draft a story…`, `Hi Anson, draft a story…`, `Write up a bug for the checkout`, `Create a task to write the report` and `Write a bug about the email sender` trigger.
- No new false positives on: round-1 cases ("How do I create a task?", "Write a summary of the open bugs", the pasted-email case), `Hi\n\nHow do I create a story?`, `Hi Anson\n\nSummarize this email:\n"Please create a task for the audit"`, `Hello,\nWrite a summary of the open bugs`, `Write a report of the bugs`, `Draft a list of stories`, `Create a list of tasks`, `Write an email about the task`, `Write a description for the story`, `Hello!\n\nWhat tasks are open?`, `Thanks! Which stories are blocked?`, `Hi\n\nCan I create a task here?`, `Summarize this:\n\nWrite a story about x`, `Write me a poem about bugs`. Pasted text after a greeting or an introduction line is not read: the first non-greeting clause decides.
- Linearity: my 200,000-character shapes (spaces, `#`, stars, closing brackets, bullets of spaces, digits, 200k request, `?` runs, NFKC ligatures) all take 0 to 1 ms. The request side reads only 300 characters, split on one fixed class, so it is bounded.
- Nothing else changed: the `git diff` for `run.ts` only differs from round 2 in the comment of `draftFallbackFired` (L8); no other source file differs in kind from the round-2 state.
- Tests: `npx jest src/server/anson/draft-fallback test/integration/drafting`: 2 suites, 98 tests pass. `npm run check:test-leftovers`: no test leftovers. The earlier mutation copies are gone and I have no process running.

## Remaining LOW
- **L10.** `asksToCreateItem` matches "Create a sprint for the bugs" (the item noun can be any of the 4 words after the verb, and only a short stop list stops it). It needs a plain-text 3-bullet or "Title" reply with no call to cause a re-prompt, so the cost is one extra model call and, if the model repeats the text, the "wrote the item as text" notice. Consider adding `sprint`, `sprints`, `retro`, `chart`, `board` to `NOT_AN_ITEM`.
- **L11.** `"Draft: story for login"` (colon right after the verb) does not trigger, because the colon ends the clause. Rare; ignore or allow one colon after the verb.
