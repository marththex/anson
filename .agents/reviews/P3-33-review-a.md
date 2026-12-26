# P3-33 review A (round 1)

Verdict: **not approved** (0 HIGH, 1 MEDIUM, 4 LOW).

Run: `npm run verify` exit 0 (208 suites, 6950 tests, coverage 96% lines). `npx playwright test --project=chromium e2e/board.spec.ts`: 6 passed (including the new Home axe test, light and dark). `npm run check:test-leftovers`: clean. No repo file was edited by the review; the mutation copy and the throwaway axe script were in the scratchpad and both servers were stopped.

## Focus-area results

1. **P2-15 carry-over (ts_rank)**: satisfied. The P2-15 review item (LOW-5) was exactly "a full-text match of a key-shaped `q` in bucket 2 is ordered by item number"; that bucket now goes by `ts_rank` then item number (`src/server/domain/queries.ts:262-269`). The cursor position is a 20-digit string built in SQL (`1e9 - round(rank*1e6)`, `greatest(0, ...)`, then `lpad(number,10)`), so no float ever crosses the wire: no NaN, no negative, no precision drift between pages (the next page compares the stored text with the same expression). Ties fall to number, then id. `o` regex/max 80 still hold (20 chars). All user text stays in bound parameters. Plain-text (`kind:'text'`) searches keep backlog order, which is right for the Backlog filter; P3-35 can add a ranking switch when the palette lands. Performance: `ts_rank` runs per matched row (detoasts `i.search`) in SELECT and again in the keyset WHERE; the old order was also a computed per-row sort, so complexity is unchanged (LOW-4). `search-rank.int.test.ts` pins order and paged = unpaged.
2. **Status endpoint**: correct. `boardFor` gives 401/404 (stranger, no leak), Viewer gets read-only status with `canPause:false`, Admin acts as owner. `day_used` SQL is identical to `loadGuardInputs` (`runs-repo.ts:151`), board-scoped, from `model_calls` (indexed on `(board_id, occurred_at)`). Pause/resume go through the `anson.pause`/`anson.resume` commands (minRole member, audit `anson.paused|resumed`, event `board.ansonPaused|Resumed`). Event names match `ANSON_BOARD_EVENT` (`autonomyModeSet`, `autonomyLevelSet`, `budgetSet`, `ansonPaused`, `ansonResumed`). Integration test covers Viewer 403, member 200, 404 stranger, 401 anonymous, previous-day exclusion, 100% cap.
3. **Shell leak tests**: still effective. In a scratchpad copy of the repo (node_modules junction) I removed both `queryClient?.clear()` calls in `src/web/app/auth.tsx`: `Shell.test.tsx` goes from 23 pass to 3 failing ("never lets a request of the previous user finish into the next user's cache", "never renders the previous user's board on a direct swap...", "never shows the previous user their boards after sign-out and another sign-in"). Unmutated copy: 23 pass.
4. **Chat UI**: `useRunStream` aborts on unmount/`detach()`/newer send, every frame and the end handling check `current()`, a stream with no `done` (or a read error) ends in the lost-connection alert, 409/429/403/404/401 map to sentences, failed/budget/paused with no notice get fallback text, Stop is disabled until the run id is known and treats 404 as done. Retract empties the draft and shows "checking a number". Paused chat still sends (the server stores the "Anson is paused" notice; REQ-CHAT-07#3 says exactly that) and prompts are disabled. No model: textarea, Send, prompts, mic disabled + `AnsonOffNotice` (link for Admin, "Ask an admin" otherwise). No defect found beyond the findings below.
5. **Accessibility**: see MEDIUM-1 and LOW-1. Axe (all rules, light + dark) on Home with a stored thread (tool line expanded, notice with link, partial answer), paused banner, streaming draft and lost-connection alert: no violations. "Incomplete" color-contrast items are only for text inside the scrolling log (axe cannot see clipped text); computed by hand from the tokens they pass (muted on surface about 7:1 light, 8:1 dark; accent on surface above 5.5:1). The announcement choice ("Anson answered" through the Announcer, not the reply text) follows the Announcer contract (no free-form content) and design 16.3; acceptable.
6. ⌘K button event and sprint placeholder: fine.
7. **Tests**: RTL by role/label, `stubFetch`/`liveStream` at the fetch boundary, no snapshots, no fixed sleeps, no internal mocks.

## Findings

### MEDIUM-1: keyboard focus is lost to `<body>` after activating a suggested prompt or Send
`src/web/features/chat/ChatComposer.tsx:62-70` (prompt buttons `disabled={off || promptsDisabled}`; `promptsDisabled` becomes true when `stream.running`) and `:84-86` (Send `disabled={... || running || draft.trim() === ''}`, and the draft is cleared on send).
Scenario (reproduced in a browser): tab to "What's blocked?" and press Enter. The click handler starts the run, the button becomes disabled in the same render, and `document.activeElement` becomes `BODY`. A keyboard or screen reader user lands back at the top of the page (skip link) with the log, Stop and the input far away, every time they use a suggested prompt. The same happens when Send is activated by keyboard/click (the draft empties, so Send disables). WCAG 2.4.3.
Fix: after a prompt or Send activation move focus to the textarea (`inputRef.current?.focus()` in `onPrompt`/`onSend` paths), or use `aria-disabled` instead of `disabled` for controls that the user has just pressed. Add a test (RTL: `expect(input()).toHaveFocus()` after clicking a prompt) and optionally an assertion in the Home e2e.

### LOW-1: `aria-label` on a role-less `<pre>`
`src/web/features/chat/ChatLog.tsx:36`. Axe reports `aria-prohibited-attr` (needs review, impact serious) for the expanded tool detail `<pre tabIndex=0 aria-label=...>`; ARIA 1.2 forbids a name on a generic element. The e2e axe test passes because it only fails on violations and never expands a tool line. Fix: `role="region"` (or `group`) on the `<pre>`, or wrap it in `<div role="region" aria-label=... tabIndex=0>` containing the `<pre>`.

### LOW-2: the log does not scroll to a message the person just sent when they had scrolled up
`ChatLog.tsx:107-115`: `follow` stays false after the reader scrolled up, so their own new message and Anson's answer are out of view with no cue. Fix: set `follow.current = true` when the last entry is a user entry (or on send).

### LOW-3: Enter before the thread list loads is silently ignored
`ChatPane.tsx` `sendText`: `if (list.isPending && selected === undefined) return;` after the draft is still in the box, with no message. Short window, but give feedback or disable Send until the list is known.

### LOW-4: `ts_rank` evaluated twice per row; no index help
`queries.ts:262-269` plus the keyset WHERE. Same order of cost as before and only for key-shaped queries; note only. Could be reduced with a lateral/CTE if large boards show it.

### LOW-5: decisions not copied into `docs/decisions.md`
`.agents/notes/P3-33-decisions.md` holds the rows; earlier tasks (P3-30 to P3-32) committed the same rows to `docs/decisions.md` too (AGENTS.md "Record every assumption or decision in docs/decisions.md"). Add them before commit.

## Round 2 (delta check)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 0 LOW open).

- **M1 fixed.** I rebuilt the app and re-ran the browser repro against the e2e server (scratchpad script, mocked anson endpoints, controllable SSE stream). Tab to "What's blocked?" and press Enter: `document.activeElement` is now the `Message Anson` textarea (was `BODY`). Typing a message, tabbing to Send and pressing Enter: focus is the textarea too. `ChatComposer.tsx` takes `inputRef` and focuses it after a prompt click or Send.
- **L1 fixed.** The expanded tool-detail `<pre role="region" aria-label>`: axe (all rules, light and dark) no longer reports `aria-prohibited-attr`, and reports no violations in any state (stored thread with the tool line expanded, paused, streaming draft, lost connection). Only the unchanged "incomplete" color-contrast items for text clipped in the scrolling log remain; checked by hand earlier, they pass.
- **L2 fixed.** `ChatLog.tsx:125` turns follow-scrolling back on when the newest entry is the user's own message.
- **L3 fixed.** `ChatComposer` disables Send and the prompts while the thread list loads, with a "Loading your threads" status; the draft is kept.
- L4 (ts_rank evaluated twice, note only) and L5 (rows in `docs/decisions.md`) are unchanged: neither blocks approval; L5 should be done at commit.
- Checks: `npx jest src/web/features/chat src/web/pages/HomePage`: 4 suites, 61 tests passed. `npm run check:test-leftovers`: clean. No repo code edited by me; the e2e server was stopped by the script; the full verify was not run, as asked.
