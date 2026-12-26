# P3-37 review A (round 1)

Verdict: NOT approved (0 HIGH, 3 MEDIUM, 5 LOW).

Checked: targeted jest (5 suites, 88 tests pass, includes `test/integration/autonomy-api.int.test.ts`),
`npm run check:test-leftovers` (clean), and a real-browser run (Edge, built app, throwaway seeded server,
axe at all impact levels, light and dark) that also inserted two open suggestions and exercised Accept and
Dismiss. Script: `scratchpad/revA-p337.mts`. axe on the Owner tab with suggestions listed: 0 violations in
light and dark. Accept set the level to auto (`accepted`, no snooze); Dismiss left the level and wrote
`dismissed` with `snooze_until`. I did not re-run the full `verify`; the coder's run covers lint, types and
coverage and I changed nothing.

## MEDIUM

### M1. The matrix fills a missing row from the preset, but the server enforces `ask` for a missing row
`src/server/api/autonomy.ts:56-59` (`state.settings[t] ?? preset[t]`). The resolver reads a missing row as
`ask` (`src/server/commands/autonomy.ts:55`, `levelOf` in `autonomy-commands.ts:201`), and `autonomy.setLevel`
treats a missing row as `ask` too (a missing row is always written).
Failure: a board with no `autonomy_settings` row for `comment` (a board created before migration 0006 / P3-13,
where "nothing is seeded", or any partial write) shows **Auto** in the table while Anson actually proposes every
comment. Reproduced in the browser: row deleted, UI shows `auto`, DB has 0 rows. For a safety setting the
Owner is shown a level the server does not enforce. Choosing "Auto" in the select then does nothing visible
(the shown value is already auto, so no change event), so the Owner cannot repair a cell the UI claims is set.
The integration test never deletes a row, so the fill is untested.
Fix: fill a missing row with `'ask'` (the resolver's own default), not the preset; better, reuse `effectiveLevel`'s
default through one exported helper. Add an integration test that deletes a row (owner connection) and expects
`ask`, and a UI case where the select for a missing row shows Ask first. Update the "as built" paragraph in
design 16.9 and the decision note.

### M2. Keyboard focus is thrown to `<body>` after every write
`AutonomyTab.tsx:260` (`<fieldset disabled={busy}>`), `:345` (`disabled={busy}` on every select), `:112-127`
(Accept/Dismiss `disabled={disabled}`), `:290`, `:304`. Disabling the control that has focus makes the browser
drop focus; after the request it is not restored. Measured in Edge: after changing a select with the keyboard,
after choosing a radio with Space, and after Accept (the button also unmounts) `document.activeElement` is
`BODY`. A keyboard or screen-reader user changing several of the 20 rows must Tab from the top of the page
each time (WCAG 2.4.3 focus order). axe does not catch this.
Fix: do not use `disabled` for the busy state (use `aria-disabled` and ignore events while busy), or keep focus
on the control after the write (ref and `focus()` in the settle path); after Accept/Dismiss move focus to the
Suggestions heading or the next suggestion. Add a test that the changed select still has focus after the
write.

### M3. The earned-autonomy snooze text contradicts itself and overstates what the server does (REQ-AUTO-11)
`AutonomyTab.tsx:58-63`. It says that setting an accepted suggestion back to Ask first may bring a new
suggestion, and in the next sentence that setting the level by hand to anything other than Auto makes Anson wait
30 days. Both describe the same action. Server: `settleOpenSuggestion` (`suggestion-store.ts:61-87`) writes the
30-day snooze only on an **open** suggestion for that type; with no open suggestion a manual set to Ask/Never
writes no snooze. (The plan's acceptance wording has the same imprecision, but the UI should state what happens.)
Fix: "If you set a level to Ask first or Never while a suggestion for it is open, that counts as a dismissal and
Anson waits 30 days. If you set an accepted level back to Ask first and no suggestion is open, Anson may suggest
it again at the next decision that qualifies." Add a test on the wording.

## LOW

- L1. `WarmUp` (`AutonomyTab.tsx:35-38`): "Until it is, Anson asks before it creates a story, whatever the table
  says" is wrong when `draft_story` is Never (the resolver keeps `never`). "Warm-up is done. On Autopilot, Anson
  may now draft stories without asking" is shown even when the draft_story cell is Ask first or Never, or the
  board is Supervised. An explicit `draft_story` set ends warm-up (design 8.2 rule 3), so "Cleared: yes" can show
  with 3 accepted drafts and no median; say that.
- L2. `AutonomyView` omits the `usage` in design 5.2's row ("matrix, mode, budgets, usage"); the as-built text
  does not say it is dropped (usage is on `.../anson/status`). Note it in the design paragraph.
- L3. `ReadOnlyAutonomy` (`AutonomyTab.tsx:393-396`) tells a Viewer "You can pause and resume Anson from the
  sidebar"; `anson.pause` is a Member command. REQ-UI-09#2 says tabs a user may not use are hidden; the
  acceptance allows "read-only or hidden", so the summary is acceptable, but fix the wording for Viewers.
- L4. `warmupProgress` (`warmup.ts:277-291`) counts all accepted story drafts without a `LIMIT` and runs two
  non-atomic queries without the board lock. Cost is one indexed `(board_id, status)` scan per GET, fine for now;
  a note or a cap ("20 or more") would keep it bounded. No cross-board leak: every query has `board_id = $1`.
- L5. Tests: the client-side `MemoryText` check is only covered by the empty note; the hidden-character, the
  32-invisible budget and the "needs a visible character" messages are tested only by mocking the server's
  message, and no test races two responses (REQ-UI-10#2). The integration test covers 200/403/404/401/422 and
  the median, not the missing-row fill (see M1) and not a second board's drafts being excluded.

## Checked and fine

- Route: `READ` in the registry, `boardFor` then Owner check then `parseQuery` (same order as `memory.ts`);
  Member 403, stranger 404, signed-out 401; Admin acts as Owner. Writes use the existing commands, so
  CSRF/Origin and the board lock apply.
- `custom` is the server's `boards.autonomy_custom`; the tab never computes it. Reset to a mode re-runs
  `autonomy.setMode`.
- Memory: a person's `memory.remember` applies at once (source human, no approver), so the tab does not claim
  pending; the 50 cap and duplicates are checked by the command under the lock, counting only active notes for a
  person; the UI shows the server's refusal. Forget with no confirm is fine: `memory.archived` is undoable
  (design 3.2 table) and audited. The text never reaches events or logs (ids, enums and length only).
  The real shared-schema messages all map to plain words (checked with each message through `memoryTextProblem`).
- Read-only summary for non-owners uses the existing `.../anson/status` (mode, paused, budget percent): nothing
  beyond what the sidebar shows.
- Table: caption, `th scope`, each select named by "row + Level"; error `role=alert` linked by `aria-describedby`.
  axe clean as Owner (also with suggestions), Member, Viewer.
- React: hooks all precede early returns; one write at a time via `busy` plus `useLatest`; failed write keeps the
  server's value (controlled select).

# Round 2

Verdict: APPROVED (0 HIGH, 0 MEDIUM, 1 LOW).

Run: jest for `src/web/features/settings`, `src/web/pages`, `src/server/anson/warmup`, `src/server/commands/autonomy`
and `test/integration/autonomy-api` (19 suites, 476 tests, all pass); `npm run build`; real-browser check in Edge
(`scratchpad/revA-p337.mts`, throwaway seeded server, two open suggestions inserted, keyboard-driven); axe at all
impact levels, light and dark, on the Owner tab with suggestions and in the custom state: 0 violations.
`check:test-leftovers` clean, no processes left.

- M1 fixed. `storedLevel` is exported from `commands/autonomy.ts` and used by both the resolver and the GET, so a
  missing row reads `ask` and a `remember` row of `auto` reads `ask`. Browser: with the `comment` row deleted the
  table shows Ask first. The integration test compares against `effectiveLevel`.
- M2 fixed. Measured in Edge with the keyboard, after the write settles: select edit keeps focus on the select
  (value updated), radio change keeps focus on the radio, Reset leaves focus on the mode radio, and Accept and
  Dismiss move focus to the "Suggestions" heading (`H2`, tabIndex -1). No control uses `disabled` while busy; the
  controls get `aria-disabled` and ignore events.
  Accept set the level to auto (`accepted`, no snooze); Dismiss wrote `dismissed` with `snooze_until`.
  A fast double change on one select ended with the UI and the DB equal (`auto`/`auto`).
- M3 fixed. The sentence now ties the 30-day wait to an open suggestion and says an accepted level set back to Ask
  first with none open may be suggested again; this matches `settleOpenSuggestion`.
- L1-L3 fixed: `warmup.applies` (route) and the Never case; "Warm-up over" and the hand-set remark; per-role pause
  text. L2: `usage` documented as read from `.../anson/status`.
- L4 left as is: acceptable (two indexed, board-scoped queries).
- L5: cross-board and Never tests added; the client-side hidden-character cases are covered by the shared schema.

LOW (not blocking): no test races two out-of-order responses. The coder's argument holds for the writes (serialized,
`useLatest` guard); the read queries rely on TanStack Query's keyed cache. A single test that resolves the autonomy
GET out of order would settle REQ-UI-10#2 for this tab.
