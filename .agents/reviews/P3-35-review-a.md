# P3-35 review A (round 1): Command-K palette and direct command grammar

Verdict: **not approved** (0 HIGH, 2 MEDIUM, 10 LOW). Both MEDIUMs are small fixes.

## What I ran
- `timeout 2400 npm run verify`: exit 0 (lint, typecheck, 7136 tests passed, coverage 96.4% lines, build). `directCommands.ts` 99.2%, `web/features/palette` 95.5%.
- Parser timing script (scratchpad `p335a-redos.ts`), 100k-character inputs for 14 shapes.
- Real browser (Microsoft Edge headless, Playwright, `startE2eServer({seedDemo})` on a throwaway server; script `p335a-browser.mts` in the scratchpad), as Owner and as a Viewer. Axe (all impacts, not only serious) with the palette open, light and dark: Go to results, ambiguous list, command preview, invalid row, error alert, Ask Anson disabled, toast visible. **0 violations in every state, both schemes.**
- `npm run check:test-leftovers`: "No test leftovers". The e2e server and browsers were stopped by the script.

## Browser results (all as observed)
- Top bar box opens it with focus in the combobox; Escape returns focus to the box. Ctrl+K from a nav link: Escape returns focus to that link. Ctrl+K inside a text input opens the palette, the typed text stays, and Escape returns focus to the input. Palette opens over the item drawer; Escape closes only the palette and focus goes back to the drawer heading. `open DEMO-2` leaves focus in the drawer (the palette's focus restore does not steal it).
- Tab/Shift+Tab with a single tabbable control cycles through the browser UI (body) and back; focus never lands on page content behind the modal (native dialog behaviour, not a defect).
- Combobox: `aria-expanded`, `aria-controls`, `aria-activedescendant` (points at a real option), `aria-describedby` = the preview. Groups are labelled. The disabled Ask Anson row has `aria-disabled="true"`; Enter on it does nothing and keeps the dialog open.
- Real commands against the demo board: `points DEMO-1 5`, `create task ...`, `complete sprint` worked with a toast. `start sprint` on an empty sprint gave the server's 422 text. A Viewer got "You do not have permission to set the points of DEMO-1. Nothing was changed." (server 403, shown clearly).
- Item search for `DEMO-1` listed DEMO-1 first, then DEMO-10..14 (key prefix order from the server).

## Findings

### MEDIUM

**M1. Quadratic regex in the parser on long input (the brief asked for linear time and no ReDoS).**
`src/shared/directCommands.ts:310`: `/^\d*\.?\d+$/.test(value)` on `points KEY 111...1x`. With 100,000 digits plus a trailing letter, `parseDirectCommand` takes about 2.9 s (20k chars about 115 ms); every other shape I tried (spaces, tabs, quotes, long words/keys, long comments) took under 10 ms. The parser runs in a `useMemo` on every keystroke/paste in the palette (`CommandPalette.tsx:181`), and the input has no `maxLength`, so pasting a long digit run freezes the tab for seconds.
Fix: reject before the regex (`value.length > 8` is invalid) or parse with a linear check, e.g. `/^(?:\d+\.?\d*|\.\d+)$/` after the length guard. Add a unit test with a 100k-digit input asserting it returns `invalid` quickly (or just that it returns). Also consider `maxLength` on the palette input.

**M2. No debounce on the item search: one counted API request per keystroke, including for free text meant for Anson.**
`src/web/features/palette/CommandPalette.tsx:127-148` (`useItemHits`) starts a request on every change of `text` while the parse is `ask`. Typing "what is blocked this week and why" in the browser produced 33 `GET /items?q=...` requests (all but the last aborted). The server counts a request in `onRequest` before it is aborted, and the global limit is 300 per minute per client IP (`security/rate-limit.ts`, design 5.3), so a team behind one address shares that budget. A few palette uses per person per minute can trigger 429s that break every other screen for the rest of the minute. Aborting on the client does not refund the server count.
Fix: debounce 150-250 ms (timer cleared in the effect cleanup, together with the abort), and skip the search for text that is obviously a sentence (for example more than 4 words) or shorter than 1-2 characters. Add a component test using fake timers or `waitFor` that typing several characters sends one request.

### LOW

**L1. `complete sprint` carries unfinished items to the Backlog, not "next sprint" (REQ-SPR-03 says the default is next sprint).** `useDirectCommand.ts:112` sends `defaultCarryOver: 'backlog'`; `directCommands.ts:441` says so in the preview ("Unfinished items go back to the Backlog."), the choice is recorded in the decisions note, and the completion is undoable. So the person is told exactly what Enter does and it is the less surprising of the two (no sprint created). I do not require a change, but the requirement text and the direct command now disagree and the user cannot choose next sprint from the box. Suggest adding a form (`complete sprint to next sprint`, or choices in an ambiguous-style list) or stating the deviation in REQ-CHAT-04's As built note.

**L2. Failure is announced twice.** `CommandPalette.tsx:296-299` calls `alert(message)` (the in-dialog `role="alert"` live region) and `:360-364` also renders `<p role="alert">` with the same text; the browser showed the text twice in `dialog [role=alert]`. Screen readers will read it twice. Keep one: either the visible `<p>` without `role="alert"` (plus `alert()`), or only the `<p>`.

**L3. Viewer sees a normal preview for a write command.** As a Viewer, `points DEMO-1 8` previews "Set DEMO-1 to 8 points." and only fails after Enter (clear 403 text, fine). The board view already carries `role`; the row could be disabled with "Viewers cannot change items." (REQ-CHAT-04 says nothing about it, so this is polish).

**L4. Enter goes to the first "Go to" row for free text with item hits.** With no Commands row the default active row is `options[0]` (`CommandPalette.tsx:265`). For a short phrase that full-text matches items (for example "login"), Enter opens an item instead of sending to Anson. The preview says "Open ...", so nothing is hidden, but REQ-CHAT-03#3 reads "free text ... is sent to Anson". Consider making Ask Anson the default row when there is no key-prefix or page match and the text has more than one word.

**L5. `move ANS-12 to Done please` is `invalid`, not free text.** `directCommands.ts:213-235`: a trailing word makes the column unknown, so the row is disabled and the preview explains. Enter does nothing; Ask Anson is one ArrowDown away. Defensible (it errs toward never guessing), just noting the split. A `Did you mean "move ANS-12 to Done"?` hint would help.

**L6. `start sprint` failure on an empty sprint shows the server wording "Set allowEmpty to start anyway."** (`useDirectCommand.ts:114-116` default branch), which the person cannot act on from the box. Map `validation_failed` for start to a sentence, or support `start sprint empty`.

**L7. Ask Anson handoff edge cases (`ChatPane.tsx:132-147`).** (a) `sendText` clears the composer draft (`setDraft('')`), so text typed before the palette Ask is lost. (b) If the prompts query never resolves (`promptsView` stays undefined) the state stays in the history entry and the message is sent whenever someone later returns to that entry with Back. (c) `handled` is a ref, so a true remount of `ChatPane` with the state still present would send again; in practice the `replace` clears it first and StrictMode keeps refs, so I could not make it double send. Behaviour I confirmed by reading and by the existing test: sent once per id, cleared with `replace: true, state: null`, dropped with no model, waits while a run is going. I could not exercise it in the browser (the seeded server has no model; the Home composer is disabled).

**L8. Test gaps.** `CommandPalette.test.tsx` mocks `Announcer.js` (an internal module; acceptable as a boundary but it hides the double alert in L2). No test for: Escape returning focus after the Ctrl+K open (only the box case), a Viewer, the search debounce (M2), parser input of 100k characters (M1), or that the handoff state is cleared from the location (`HomePage.test.tsx` checks one send but not the cleared state). The `setTimeout(done, 0)` in the stale-response test is an event-loop flush, not a fixed sleep; fine. RTL queries are by role/label, HTTP is mocked at `fetch`, no snapshots.

**L9. Cosmetic.** With no model, "Anson is off: no model is connected" appears three times (preview, notice box, row). The dialog re-centers vertically as the list grows and shrinks, so the input moves while typing. Failed-command preview still shows the old command text next to the alert.

**L10. Decisions are in `.agents/notes/P3-35-decisions.md`, not `docs/decisions.md`** (AGENTS.md says docs/decisions.md). I assume the orchestrator merges them.

## Checks that passed (focus areas)
1. Grammar: all nine REQ-CHAT-04 forms plus pause/resume anson; extras (unassign, assign to me/nobody, points none, start/complete sprint N, go to/open for pages, boards, items) do not contradict design 16.4 (the As built note lists them). Case-insensitive; exact name wins, else unique prefix; ambiguous returns choices and runs nothing (Enter only fills the box; verified in test and browser). Parser is pure.
2. Safety: commands go through `POST /api/boards/:key/commands/:name` with the CSRF header via `api.post`, as the person, no Anson run. The sprint is re-read for its version at Enter time; item version read first; `busy` blocks double submit. Previews state the effect exactly (including carry-over and "items are committed").
3. Handoff: see L7.
4. Dialog and combobox a11y: native `showModal`, focus restore in both open paths, listbox/option/group roles, axe clean.
5. Search: stale responses ignored via per-effect `current` flag plus abort; ordering from the server (key prefix, then full-text); see M2 for volume.
6. Tests: RTL by role and label, no snapshots, no internal mocks except Announcer.

---

# Round 2

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW new). I did not re-run the full `verify` (the coder's run, exit 0, covers it); I ran the targeted tests and a browser pass.

## What I ran
- `npx jest src/shared/directCommands`: 86 passed. `npx jest src/web/features/palette src/web/pages/HomePage`: 55 passed.
- Re-ran the 100k-character parser script: every shape 0-8 ms (the digits case was 2.9 s, now 1 ms).
- `npm run build`, then the same Edge/Playwright/axe script against a throwaway seeded server (stopped by the script; `check:test-leftovers`: no leftovers). Axe, all impacts, light and dark: 0 violations on Go to results, ambiguous, command preview, invalid, error alert, Ask Anson disabled, toast visible.

## Round 1 findings re-checked
- **M1 fixed.** `directCommands.ts` points check: 6-character guard plus a linear regex. Timing above. Palette input has `maxLength` 8000.
- **M2 fixed.** Search waits 200 ms, timer cleared with the abort in the effect cleanup, and is skipped for text over 40 characters or 4+ words not starting like a key. Browser: typing `DEMO-1` sent 1 request (was 6); the 33-character sentence sent 0 (was 33). Stale responses are still dropped (`current` flag + abort).
- **L1 fixed and matches the requirement.** `complete sprint` now carries to the next planned sprint if one exists, else the Backlog; `to backlog` / `to next [sprint]` override. This matches REQ-SPR-03 and the command layer (`sprint-lifecycle.ts`: `defaultCarryOver ?? 'next_sprint'`, a sprint is created only when none is planned and an unfinished item needs it). The preview names the target ("Unfinished items move to Sprint 7."), seen in the browser; the command carried the items and Sprint 7 then started.
- **L2 fixed.** One alert text in the dialog now (was two).
- **L3 fixed.** As a Viewer, `points DEMO-1 8` is an invalid row: "You can't do this as a Viewer, so nothing will happen: Set DEMO-1 to 8 points." Enter does nothing; navigation and Ask Anson are unaffected.
- **L6 fixed** (empty-sprint start message). In the browser the second run started Sprint 7 because it now had carried items; the message path is covered by tests.
- **L7 fixed.** `ChatPane.tsx` takes the ask into a ref and clears `location.state` (`replace`) at once, so Back or reload cannot resend; sends only when threads and model status are known and no run is going; drops it with no model; restores a draft that was in the composer. I traced StrictMode: refs persist across the simulated remount and `handled` stops a second send; a repeat of the effect before the navigation lands only re-sets the same pending ask. If the component unmounts before it is ready the ask is dropped (acceptable). Still not exercised in the browser (no model on the seeded server); covered by `HomePage.test.tsx`.
- **L8 fixed.** The palette test uses the real Announcer; new tests for Escape after Ctrl+K, Viewer, debounce, sentence skip, 100k parse, cleared location state, kept draft.
- L4, L5, L9, L10 left as noted in round 1 (not defects).

## New findings
- **LOW (R2-1)** `directCommands.ts` (sprint complete, `next` lookup): the client names the planned sprint with the lowest number as "next"; the server picks the earliest start date, then number (`sprint-lifecycle.ts` ~233). They differ only when planned sprints are not in number order by date. Fix: sort by the sprint's start date when the row has one, or word the preview "the next planned sprint (Sprint 7 or the one starting first)".
- **LOW (R2-2)** `complete sprint to next` with no planned sprint previews "move to a new sprint that is created now" even if no item is unfinished (the server creates one only when needed). Wording only: "a new sprint is created if any item needs it".
