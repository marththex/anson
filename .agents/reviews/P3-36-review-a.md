# P3-36 review A (round 1): Anson marker with reason popover and undo

Verdict: NOT approved (0 HIGH, 2 MEDIUM, 4 LOW).

## What I ran
- `npx jest` on src/web/features/{anson,board,backlog,item,chat} and test/integration/anson-mark.int.test.ts: 13 suites, 255 tests pass.
- Real data in a real browser (Edge via Playwright, throwaway `startE2eServer --seed-demo`): Anson events written through `executeCommand` with real `anson_runs` rows (item.create, item.update twice on one item, item.update with a note-quoting reason, item.update with a schedule trigger), a person's `comment.add`, and a person's keyboard move. A Viewer (demo-sam, role changed in the throwaway DB) read the same lists.
  - axe at ALL impact levels: 0 violations on Board (closed and popover open), Backlog (popover open) and the item drawer (popover open), in light and dark.
  - Popover: `:popover-open`, `aria-expanded` and `aria-controls` match the element id, Escape closes it and returns focus to the marker, and in the drawer the first Escape closes only the popover (drawer stays) and the second closes the drawer.
  - Keyboard drag (Space, ArrowRight, Space on the drag handle) moves a marked card exactly as it moves an unmarked card. Clicking the marker neither opens the drawer nor drags.
  - The newest Anson event wins (two updates on one item show "Second pass"). A request trigger links to `/b/DEMO#message-<id>`.
  - A Viewer gets `reason: null` for the note-quoting reason; the Owner gets the text.
- `npm run check:test-leftovers`: clean. I did not rerun the full `npm run verify` (the coder's run covers it; my concerns are covered by the targeted run and the browser check).

## Findings

### MEDIUM-1. A person's comment marks the item "superseded": the popover then states something false and drops Undo
- `src/server/domain/queries.ts:80-83` (`mark_superseded`: any later event on the item with `actor_type <> 'anson'`), shown at `src/web/features/anson/AnsonMarker.tsx:226-228` ("A person changed this item after Anson did.").
- Scenario (reproduced on the demo board): Anson updates DEMO-91's title. A teammate writes the comment "thanks". `comment.add` writes a `comment.added` event with `item_id` set, so the item read returns `superseded: true, undoable: false`, and the popover says "A person changed this item after Anson did." The item was not changed, and the Undo is gone. A comment is the most common follow-up on an Anson item, so this is the normal path, not an edge case. `actor_type = 'system'` events also count and are likewise reported as "a person". The decisions note says superseded is meant to mean a later change by anyone but Anson. In practice it fires on events that change nothing in the item's fields, so the marker claims a live state that is wrong.
- Fix: count only events that change item state: restrict `le.type` to the item-state event types (`item.%` and link events; exclude `comment.%`), or at least `le.entity_type = 'item'` (keep link/sprint events deliberately if wanted). Only name "a person" for `actor_type = 'user'`; for `system` use neutral wording. Add an integration case (Anson update, then a person's comment: `superseded: false, undoable: true`).

### MEDIUM-2. The privacy redaction of note-quoting reasons has no test
- `src/server/domain/queries.ts:123-130, 140-148` (`marksOf` / `mapMark`), `test/integration/anson-mark.int.test.ts` (whole file).
- Scenario: nothing in the new tests creates a note or a Viewer-visible reason that quotes it, so deleting the `reasonQuotesNote(...)` check, or loading notes for the wrong role (`loadQuotableNotes` returns `[]` for roles that read memory), would pass every test while leaking team notes to Viewers on every Board, Backlog and drawer read. The behaviour is correct today (I verified it live: Viewer `reason: null`, Owner gets the text), but this is the single privacy rule the brief calls out, and the client tests cannot cover it.
- Fix: add an integration test: with a human memory note, an Anson update whose reason quotes it with a five-word run, both a Viewer and a Member/Owner reading the list and detail. The Viewer gets `reason: null` on both endpoints and the Owner gets the text. Also assert a non-quoting reason is still returned to the Viewer.

### LOW-1. Popover stays open when focus leaves the marker backwards or sideways
- `src/web/features/anson/AnsonMarker.tsx:216-219` (`onBlur` only on the popover element).
- Scenario: a keyboard user presses Enter on the marker, then Shift+Tab away. Focus never entered the popover, so no blur fires on it and it stays open (top layer, over other cards) until a click elsewhere or Escape pressed on the marker. Forward Tab works because the popover follows the button in DOM order.
- Fix: put `onBlur` on the wrapper span (close when `relatedTarget` is outside `root`), or close on `focusout` of the wrapper.

### LOW-2. Popover is positioned once at open and does not follow scrolling or resizing
- `src/web/features/anson/AnsonMarker.tsx:142-146` (`position: fixed` from `getBoundingClientRect()` at toggle).
- Scenario: open the marker on a card in a scrolled column, then scroll the column or window (mouse wheel does not trigger the pointerdown handler): the popover stays at the old viewport coordinates, detached from its marker.
- Fix: close on scroll/resize (capturing `scroll` listener, cleaned up in the open effect), or recompute the position.

### LOW-3. ChatLog re-scrolls to the hash target on every new entry and turns off follow
- `src/web/features/chat/ChatLog.tsx:129-137` (effect deps `[hash, entries.length]`).
- Scenario: after using "Open the message" the URL keeps `#message-<id>`. Each new chat entry re-runs the effect, sets `follow.current = false` and scrolls back to that old message, so the live reply is not followed. Also the Home chat shows only the signed-in person's thread, so a message in another member's thread (or older than the loaded page) is silently not found, with no feedback.
- Fix: scroll only when the hash changes (depend on `hash` and a "found" flag, not `entries.length`), and clear or ignore the hash after use.

### LOW-4. Undo-from-marker is stricter than `undo.event` and the recovery path is only mentioned in a decision note
- `src/server/domain/queries.ts:80-83`, `.agents/notes/P3-36-decisions.md`.
- Scenario: after any later person event (including a rank move by a person) the marker offers no Undo and tells the user nothing about where to undo (the panel's "What Anson did"). This is the documented trade-off and is safe (the marker never offers an Undo the server refuses; the server stays the authority and shows its refusal in the popover). The popover could point to "What Anson did" in the superseded message. Not blocking.

## Checked and fine
- `last_anson_event_id`: set by `markAnsonEvents` to the newest Anson event of each touched item (pipeline.ts:275/295/307, not for proposals), never reset by undo. The marker's undone logic uses the same `undoneSql` as `undo.event`/`hasLiveUndo`. A multi-event command points at its last event, which is what `undo.event` would undo. An item.archive event is handled like any other change.
- Undo offer vs server: `undoable` = event undoable AND not undone AND not superseded, then the client adds not-Viewer. The server then re-checks. No case found where the marker offers Undo the server refuses for a structural reason (only plan-time conflicts, shown in the popover).
- Query cost: one LEFT JOIN on `(board_id, id)`, plus per-row scalar `undoneSql` (index probe on `events_board_undo_of_idx`, trivially false when nothing undid it) and `EXISTS` on `events_board_item_idx (board_id, item_id, id)`. For items with no mark the correlated parts see a NULL key and are no-ops. The reader's notes are loaded once per list read, only for a role that cannot read memory and only when some reason is present. Anson's own read tools do not request marks. No N+1.
- Privacy: no reason text in logs, SSE or audit (read path only); reason hidden using the same `loadQuotableNotes`/`reasonQuotesNote` as the activity feed and proposals. Anson memory events are never item-keyed so the `MEMORY_EVENT_SQL` check is not needed.
- `.anson-marker` rename: only AnsonMarker, one CSS block and the tests use it; no e2e spec or axe selector references it; the assignee badge is `.anson-assignee` in Card, BacklogRow and Comments.
- React: effect cleanups present (pointerdown listener, hidePopover); unmount guard after the undo await; refresh after both success and refusal.

# Round 2

Verdict: APPROVED (0 HIGH, 0 MEDIUM, 0 LOW new).

## Re-checked
- Targeted jest (anson, board, backlog, item, chat, `anson-mark` integration): 13 suites, 264 tests pass.
- Real browser (Edge, throwaway seeded server, Anson events written via `executeCommand` with real `anson_runs` rows):
  - M1 fixed: after Anson changed DEMO-73's title and a person commented on it, the marker popover still shows Undo (before the fix it showed `superseded`).
  - axe, all impact levels, 0 violations: Board closed and popover open (light and dark), Backlog popover open, drawer popover open, popover open after a real Undo.
  - Shift+Tab from the marker closes the popover; Tab moves into the popover (focus on "Open the message") and keeps it open; a mouse open is not closed spuriously; a wheel scroll closes it.
  - Escape in the drawer still closes only the popover; keyboard drag still moves marked and unmarked cards; real Undo from the popover restored the title and the marker reads "Anson's change was undone", focus stayed in the popover.
  - Viewer redaction was verified in round 1 and is now pinned by the integration test (passes).
- `LIKE 'item.%'`: every event type the commands emit that changes an item's state starts with `item.` (created, updated, moved, ranked, assigned, sprintSet, criterionToggled, archived, unarchived, linked, unlinked). Non-item types (`comment.*`, `board.*`, `sprint.*`, `memory.*`, `proposal.*`) change nothing Undo would restore, so they correctly do not supersede. A person's `undo.event` of an earlier event is an `item.*` event by a user, so it supersedes, which is the safe side.
- ChatLog now scrolls once per hash and only when the message is loaded; `ChatLog.test.tsx` covers it.
- `npm run check:test-leftovers`: clean. Full `npm run verify` not rerun (coder's exit 0 run covers it).

## Notes (not blocking)
- The popover now closes on any capture-phase scroll anywhere on the page (for example a chat log auto-scrolling during a live reply, or a column scroll). That is the intended trade-off for a popover placed once; it did not close spuriously on open in my run.
