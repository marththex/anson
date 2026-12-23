# P2-21 review A (Backlog page)

Verdict: NOT approved. 0 HIGH, 4 MEDIUM, 8 LOW.

## Commands run

| Command | Result |
|---|---|
| `npm test -- src/web` (run twice) | 19 suites, 353 tests, all pass both times |
| `npx jest src/server/domain` | 4 suites, 111 tests pass |
| `npx eslint src/web src/server/domain` | clean |
| `npm run typecheck` | clean |
| `npm run build` | OK (only the existing 500 kB chunk warning) |

I did not run `verify`, the DB tests or e2e.

## Acceptance

| Line | Met? |
|---|---|
| Sections, ordered `ol`s, totals, Rank menu, Add to sprint, inline Add item, Archive with Show archived | Yes, with the findings below |
| Filter bar and URL | Yes. Every filter round-trips through the URL, and `ans-1` is sent as `q`. The inputs send invalid partial values (M3) |
| Tests: rank keyboard, add to sprint, URL round trip, empty and error states | Present. No test for rank across pages, key search, racing responses or an invalid filter value |
| Carry-over: filterHash | Met (section 2) |
| Carry-over: useMoveItem patch, focus target, test after a stale refetch | Met (section 3) |
| Carry-over: WIP count | Met. The event list is complete (section 3). One LOW (L7) |

## Findings

### MEDIUM

**M1. "To bottom" is wrong when the section has more pages.**
- `src/web/features/backlog/backlogItems.ts:33-41` (case `'bottom'`) and `SprintSection.tsx:101-110`.
- `rankPosition` uses the last loaded row as the "last" row. The section loads 200 rows at a time (`BACKLOG_LIMIT`), and `more` is known (`query.hasNextPage`) but never passed down.
- The shared `Position` doc says to put an item last by naming "the current last item". With a second page, `{afterItemId: <row 200>}` puts the item between rows 200 and 201, not at the bottom.
- The optimistic list shows it at the end of the loaded rows. The refetch of all pages then pushes it to row 201, so the row vanishes behind "Load more items".
- "Move down" on row 200 is also disabled, although a next item exists.
- Fix: while `hasNextPage`, disable To bottom and the last row's Move down, with visible text such as "Load all items to rank to the bottom". Or fetch all pages first with `fetchNextPage` in a loop. Add a test with `backlogCursor` set that asserts To bottom is unavailable or loads the rest first.

**M2. The Rank menu works on a list that is not in rank order during a key search.**
- `src/web/features/backlog/SprintSection.tsx:101-110` and `BacklogRow.tsx` (the RankMenu is always shown).
- `src/server/domain/queries.ts:200-201` and `:262-263`: for a key-like `q` (`ans-1`, `12`) the list is ordered by item number, not by rank (`ord = lpad(i.number…)`).
- Scenario: the person types `ans-1` and presses "Move up ANS-12". The anchor is the previous row by number. The server writes a real `item.ranked` event relative to that arbitrary neighbour. The refetch re-sorts by number, so the row snaps back and nothing visible changes. The board order has changed anyway, and the Anson history gets a rank event.
- Fix: when `q` is non-empty, do not rank. A plain text search does keep rank order, so a stricter test is "q looks like a key or digits". Disable the Rank menu (or the trigger) with visible text such as "Clear the search to change the order". Also record in `.agents/notes/P2-21-decisions.md` what Rank does under the other filters.
- Judgement on the other filters: ranking against the visible neighbours is acceptable and consistent. `item.rank` places the item next to the anchor in the full order, so the visible order changes as the person expects. Hidden rows are skipped, which is harmless. Do not disable Rank for them. The decision note should say "To top" means top of the filtered list. That is LOW.

**M3. Filter inputs send values the server rejects, and each rejection shows a `role="alert"` load failure in every section.**
- `src/web/features/backlog/FilterBar.tsx` (Epic, Label, Search inputs) and `backlogFilters.ts:78-90` (`filterParams`, which only trims the ends).
- Server: `src/server/api/items.ts:37` (`q` is max 200 characters, `label` is `csvParam(Label)` with regex `^[A-Za-z0-9_.:-]{1,30}$`, `csvParam` is `s.split(',')` with no trim), and `:43` (`epic` must match `^[A-Z][A-Z0-9]{1,5}-[1-9][0-9]*$`).
- Scenarios, each a 422 for every visible section:
  - Typing the epic `ANS-3` sends `A`, `AN`, `ANS`, `ANS-`.
  - Typing the label `ui, bug` (the placeholder says "comma separated") sends `ui,` and then `ui, b…`. The space or the empty element fails the regex.
  - A search longer than 200 characters.
- Each section then replaces its list with "Backlog could not be loaded." and a Retry button. Because the query key changes, there is no previous data. Every keystroke also fires a request per section.
- The tests only type values that happen to be valid (`ui`, `ANS-3`).
- Fix:
  - Normalise before sending: label split on comma, trim, drop empties, join. Send `epic` only when it matches the key regex, and show a hint otherwise. Add `maxLength={200}` to Search.
  - Add `placeholderData: keepPreviousData` to the section queries, and debounce the text inputs (or send only valid values).
  - Add a test that types `a, b` and a partial epic and expects no alert.

**M4. The announcer cannot see the Backlog's cached items, so other people's changes read "An item was …".**
- `src/web/features/live/streamEvents.ts:106-130` (`findItem`) reads `data.items` or `data.item`. The Backlog stores `useInfiniteQuery` data (`{pages, pageParams}`) under `queryKeys.items`.
- `.agents/notes/web-client.md` says to keep those field names in cached shapes. Design 16.7 wants `ANS-12 moved to Review`.
- On the Backlog page, where the stream is live, no cached list matches, so every announcement falls back to the generic text.
- Fix: in `findItem`, also read `pages[].items` of an infinite query. Add a test that a Backlog-style cache gives `ANS-5 was archived`.

### LOW

- **L1. Archive on a parent with active children dead-ends here.**
  - `useBacklogCommands.ts:162-175` and `BacklogRow.tsx`.
  - `item.archive` returns 409 `invalid_state` ("This item has N active child items. Archive them too with archiveChildren."). The notice shows that raw text, with no next step.
  - The plan leaves the choice UI to P2-23, but P2-23's text only says the drawer. Add "and the Backlog's Archive action" to P2-23's acceptance, or word the notice for people ("Open the item to archive it with its children").
  - The command inputs themselves are correct.
- **L2. A rank action pressed while that item's command is running is dropped silently.**
  - `useBacklogCommands.ts:84-87` (`exclusive` returns with no notice) and `RankMenu.tsx` (`busy` is not passed in).
  - The menu closes and nothing happens. Disable the trigger while the row is busy, as Apply and Archive are, or give feedback.
- **L3. Focus is lost after Archive or Restore.**
  - `useBacklogCommands.ts:162-180`. The row leaves the list and `document.activeElement` becomes `body`.
  - Move focus to the next row's Rank button, or to the list heading. Setting the focus is cheap, since `focusId` already exists.
- **L4. Rank menu browser quirks.**
  - `RankMenu.tsx:73-79` (blur closes the menu when `relatedTarget` is null). Safari and macOS Firefox do not focus a button on click, so a mouse click on an action may hide it before `click` fires.
  - Escape is handled only on the action buttons, not on the trigger when it holds focus with the menu open.
  - Fix: `onMouseDown={e => e.preventDefault()}` on the actions, and an Escape handler on the trigger.
- **L5. Section lists flash to "Loading …" on every filter change.**
  - `SprintSection.tsx` (`query.data === undefined` branch). Fix with `keepPreviousData` (see M3).
- **L6. An inline add failure shows far from the form.**
  - The error goes to the page-level alert at the top, and focus returns to the title field at the bottom. The `role="alert"` is announced, but a sighted person scrolled down sees nothing. Show the failure in the form's own `role="alert"`.
- **L7. A WIP count that fails to refresh after a successful read is hidden.**
  - `BoardPage.tsx` (`wipUnreadable={wipQuery.data === undefined && wipQuery.isError}`). Old counts stay with no text. Also, `useMoveItem.ts:138` awaits the WIP refetch before the notice, with no timeout, so a hung request delays the notice indefinitely. Race it with a short timeout or use `Promise.race`.
- **L8. Test gaps.**
  - No race test on the Backlog (two responses out of order, REQ-UI-10 #2). No test that "Load more items" appends pages. No test for a rank while filtered. No test for add-item server failure or focus after Archive.
  - `.backlog-list` uses `list-style: decimal inside` on `display:flex` `li`s, so the numbers probably do not show. Cosmetic.

## Evidence by item

### 1. Commands against the server

- `item.rank` sends `{itemId, expectedVersion, position:{afterItemId|beforeItemId}}`. It matches `itemRankInput` and `Position` (exactly one anchor).
- `item.setSprint` sends `{itemId, expectedVersion, sprintId: string|null}`. It matches `itemSetSprintInput`, and the Backlog choice sends `null`.
- `item.create` sends `{type, title, sprintId?}`. It matches `itemCreateInput`. A `Backlog` section omits `sprintId`. The response `value.key` is read correctly.
- `item.archive` and `item.unarchive` send `{itemId, expectedVersion}`. `archiveChildren` is omitted on purpose.
- Rank anchors come from the loaded neighbours (see M1, M2).
- A key search disables nothing, and the archived anchors are fine: the server accepts any item of the board.
- The server's `item.rank` is in `item-moves.ts:252`. It rejects an archived mover, and the UI hides Rank on archived rows.

### 2. filterHash

- It is deterministic. Values are trimmed, de-duplicated and sorted with `localeCompare(…, 'en')`, and `q` is trimmed and lower-cased.
- Old cursors: only a `q` with capitals or spaces, or a comma string, changes its hash. They give 422 `validation_failed`, which is acceptable. A single-value array hashes as before.
- Labels keep their case. This matches the server: `queries.ts:224` uses `labels @> …::text[]` (case-sensitive) and `Label` allows capitals. Folding would have been wrong.
- `q` lower-casing is safe: key matching lower-cases (`lower(i.key)`), full text is case-insensitive, and the route hashes the trimmed `q`.
- `test/integration/reads.int.test.ts:531-572` (read, not run): every negative case there uses a different filter set (`type=task` vs `task,bug`, `archived=true`, `label=auth`, `q=rda-1`), so none depends on case or order. `q=rda-1` and `rda-1` are used in both directions. I found no assertion the change breaks. The "same filters in another order" check at line 552 still passes.
- `events.ts` and `sprints.ts` use `filterHash` too. Their values are arrays or ids without commas, so they are unaffected.

### 3. Carry-overs from P2-20

- Move success patch: `useMoveItem.ts:115-128`. It patches when the cached card is at the starting version, whatever its column, and reapplies `applyMove` first. The test "patches the moved card on success even when a stale refetch…" releases the move after a stale refetch.
- Focus target cleanup: `BoardPage.tsx:218-230` clears `focusItem` when the select is missing and the card is not in `items` or not shown under the filters. A test covers it.
- WIP invalidation: `streamEvents.ts` refreshes `wip` for `item.created`, `item.moved`, `item.archived`, `item.unarchived`, any `board.column*`, and every `resync` or unknown type (whole board).
  - Checked against the server event types in `src/server/commands`: only `item.moved`, `item.created`, `item.archived/unarchived` and column archive (`columns.ts:342`, which moves items and emits `board.columnArchived`) change a card's column or archived state.
  - `sprint.*` (including `completed` and the two Reverted types), `item.sprintSet`, `item.ranked`, `item.updated` and `item.assigned` do not. No command in `sprint-lifecycle.ts` or `sprint-planning.ts` writes `column_id`.
  - Undo events use `undo.*` (default branch, whole board) or the original item types.
  - The list is complete.
- Page cap: `WIP_PAGES = 3`. "n or more" shows when the cursor is non-null after the last page. A test covers it.
- Unreadable count: text "The WIP count could not be read." A test covers it (but see L7).
- Header and notice: `useMoveItem.ts:138` awaits the WIP refetch for cross-column moves before the notice (but see L7).

### 4. Accessibility

- Rank disclosure:
  - `aria-expanded` and `aria-controls` are set, and the actions have names ("Move up ANS-5").
  - The first enabled action takes focus on open. Arrow keys, Home and End move without ranking. Enter or Space commits, and Escape returns focus to the trigger. Tests cover it. Disabled actions use native `disabled`.
  - See L4 for the Safari and trigger-Escape gaps.
- Add to sprint is a select plus an explicit Apply button, and Apply is disabled when unchanged.
- Each section's `ol` is named ("Sprint 5 items"), and sections are `section[aria-labelledby]`.
- The inline add form is labelled. An empty title shows an alert and refocuses the field. A server failure is not shown inline (L6).
- The status region is always rendered. Errors use `role="alert"` plus a Dismiss button.

### 5. React rules

- Infinite queries are keyed by `sectionKey(board, filters, scope)`, which includes the filter signature. A cursor therefore never meets other filters. TanStack aborts through `signal`.
- The effects need no cleanup, and `mounted` guards state updates. One command per item at a time (`exclusive`).
- Named exports, no `any`, no snapshots. Tests mock `fetch` at the boundary.

### 6. Regressions

- Board page and stream: all 353 web tests pass. The WIP query moved to `queryKeys.wip`, and no other code read the old `[..., 'wip', ...]` key. `board.ranksRebalanced` still refreshes only `items`, which is right for WIP.
- The router and `BoardPages.tsx` changes are tidy. `/b/:key/items/:itemKey` still renders the Board placeholder, so Backlog row links land there until P2-23.

## Not in scope, noted

- REQ-UI-04 #3 and design 16.5 want capacity next to the committed points. The P2-21 acceptance says only "points totals", so I did not count it. P2-22 should add it to the section header.

---

# Round 2

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 3 LOW. Every round-1 finding is fixed except for one regression, N1.

## Commands run

| Command | Result |
|---|---|
| `npm test -- src/web` (run twice) | 20 suites, 379 tests, all pass both times |
| `npx eslint src/web src/server/domain` | clean (exit 0) |
| `npm run typecheck` | clean |
| `npm run build` | OK (only the existing 500 kB chunk warning) |

## Round-1 findings, verified in the code

- **M1 fixed.** `backlogItems.ts:rankPosition(…, more)` returns `undefined` for `bottom` while `more` is true. `SprintSection.tsx` passes `query.hasNextPage` and shows "More items are not loaded. Load them to move an item to the bottom." The last row's Move down was already unavailable by construction. A test covers Load more.
- **M2 fixed, and `isKeySearch` matches the server exactly.** `backlogFilters.ts:95-98` tests `^[0-9]{1,9}$` or `^[A-Za-z][A-Za-z0-9]{0,5}-[0-9]*$` on the trimmed text. `src/server/domain/search.ts` does the same: `text = raw.trim()`, `DIGITS /^[0-9]{1,9}$/` becomes `${boardKey}-${text}`, then `KEYISH /^[A-Za-z][A-Za-z0-9]{0,5}-[0-9]*$/`. The digits branch passes because the board key itself satisfies KEYISH. Text with spaces, such as `ans-1 foo`, is the text kind on both sides. The page shows "Ranking is off while searching by key." A test covers it.
- **M3 fixed.**
  - `filterParams` drops invalid parts. It sends `epic` only when it matches the key regex, cleans the `label`, `type` and `priority` lists with the server's own regex or enum and limits (10 and 5), and cuts `q` to 200 characters. `maxlength=200` is set on Search and an epic hint is shown. A test types `ANS-`, `ui, b ug,, x y` and checks that every URL sent is valid and no "could not be loaded" appears.
  - `keepPreviousData` is set (but see N1).
  - Debounce timers (`FilterBar.tsx` `TextFilter`) are cleared by the unmount cleanup and cleared and rearmed on each keystroke. See N2 for the Clear-filters case.
- **M4 fixed.** `streamEvents.ts` `findItem` also reads `pages[].items`. A new `streamEvents.test.ts` exists.
- **L1.** A 409 `invalid_state` that mentions children now reads "has open child items. Archive it from the item page…". A test covers it.
- **L2.** `RankMenu` takes `busy` and disables the four actions. A test covers it.
- **L3.** After Archive or Restore, focus goes to the next row, then the previous, then the section heading (`tabIndex=-1`, `heading:<scope>`). Tests cover it.
- **L4.** The blur closes the menu only when `relatedTarget` is non-null, and Escape is handled on the trigger. See N3 for the test.
- **L5.** `keepPreviousData` removes the flash.
- **L6.** The add failure is returned as text and shown in the form's own `role="alert"`, and the title is kept. A test covers it.
- **L7.** The Board shows "WIP count may be out of date." when a refresh fails with old data. `useMoveItem.ts` `withTimeout` waits at most 3 s. The timer is cleared on settle (`done` calls `clearTimeout`), so nothing leaks. After 3 s the extra `resolve` is harmless, and at worst a timer outlives an unmounted page by under 3 s.
- **L8.** More tests were added (race, Load more, filtered rank, add failure, focus). The CSS counter replaces the list marker.

## New findings

### MEDIUM

**N1. `keepPreviousData` leaves Rank enabled on rows that belong to the previous filter set.**
- `src/web/features/backlog/SprintSection.tsx:78-90` (placeholderData) and the `rankOff` / `available` props (`BacklogPage.tsx:61`, `SprintSection.tsx:131-139`). `isPlaceholderData` is never read, and the test "keeps the old list while a new filter loads" shows the old rows stay on screen with no state change.
- Scenario A, which reopens M2: the person clears `q=ans-1`. `rankOff` flips to false at once (it reads the URL), but the rows on screen are still the old key-search list in item-number order. Pressing Move up on one of them sends an anchor taken from that number-ordered list. The server writes a real `item.ranked` event against an arbitrary neighbour.
- Scenario B: any other filter change, for example Type `bug` then Rank. The anchors come from rows of the old filter set, and `rank()` is given the new `listKey`, which has no data yet. There is no optimistic update, `cancelQueries(listKey)` cancels the pending load of the new filter, and the notice says "moved". It recovers only because `refresh` refetches afterwards.
- Also while the placeholder is shown, `more` and the totals line belong to the old list, with "(filtered)" matching the new URL.
- Fix: read `query.isPlaceholderData` in `SprintSection` and pass `rankOff || isPlaceholderData` (and busy or disabled for Apply and Archive, which are safe but pointless). Mark the section `aria-busy`. Add a test: hold a list, change the filter, assert the Rank buttons are disabled until the new list arrives.

### LOW

**N2. Clear filters can lose to a pending debounce.**
- `FilterBar.tsx` `TextFilter`. The user types in a text filter and presses Clear filters within 300 ms. The URL was empty and stays empty, so `value !== written.current` is false and the field text is not reset. Then the timer fires and writes the typed text back, undoing the clear.
- A related case: the timer survives an external URL change (back button) and writes a stale value afterwards.
- Fix: in the effect that syncs `value`, clear `timer.current` whenever the URL value changes, and also call it from the Clear button (a `key` bump on the form resets both).

**N3. L4 has no test, and it needs only a small one.**
- jsdom cannot reproduce Safari, but `fireEvent.blur(action, {relatedTarget: null})` while the menu is open, asserting it stays open, and `blur` with a relatedTarget outside, asserting it closes, are cheap. Escape on the trigger is exercised at line 565 only incidentally. Add the blur test to guard the `next !== null` condition.
- Side effect to note: a click on non-focusable page background no longer closes an open menu (null target). Acceptable.

**N4. After Archive, the focus target may be a disabled Rank button.**
- `SprintSection.tsx` picks the next non-archived row. When ranking is off (key search) or the row is busy, that trigger is disabled, so `focus()` does nothing and focus falls back to `body`. Pick the row's link or the heading in that case.

## P2-24 formatting check

- `git diff --stat` for `src/web/features/boards`, `src/web/features/wizard` and `src/web/pages/Setup*` shows only P2-24's own changes: five tracked files with 105 insertions and 31 deletions. The new files are untracked.
- I read the diffs of `BoardSwitcher.tsx`, `WizardSteps.tsx` and `SetupComplete.tsx`. Each holds real P2-24 edits (the `/boards/new` link, `SHIPPED_STEPS`, `knownSteps`) and no stray reformatting.
- ESLint (which includes the Prettier check) is clean and the 379 web tests pass, so no formatting-only change breaks anything.

---

# Round 3

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 1 LOW (not a blocker).

## Commands run

| Command | Result |
|---|---|
| `npm test -- src/web` (run twice) | 20 suites, 383 tests, all pass both times |
| `npx eslint src/web src/server/domain` | clean (exit 0) |
| `npm run typecheck` | clean |
| `npm run build` | OK (only the existing 500 kB chunk warning) |

## Fixes verified

- **N1 fixed.**
  - `SprintSection.tsx:96-97`: `stale = query.isPlaceholderData`, and `rankDisabled = rankOff || stale` is passed to every row as `rankOff`. The section carries `aria-busy={stale}`.
  - `useBacklogCommands.ts` `rank()` now returns early when `getQueryData(listKey)` is undefined, so it cannot cancel the pending load of the new filter or send an anchor from stale rows.
  - A test clears `q=ans-1` with the new response held. It asserts that Rank stays disabled and the section is `aria-busy`, then enabled and not busy after release, and that no command was posted.
- **N2 fixed.**
  - The "Clear filters" button bumps `reset`, which is part of the `key` of the Search, Label and Epic fields, so they remount and the unmount cleanup clears any pending timer.
  - The URL-sync effect also clears the pending timer when the URL value changes from outside. This covers the back-button case.
  - A test types, clicks Clear within the debounce window, waits past it, and asserts the field and URL stay empty.
- **N3 fixed.** A test fires blur with a null `relatedTarget` (the menu stays open) and with an outside target (the menu closes).
- **N4 fixed.** When Rank is disabled, the archive handler targets `link:<id>`, and `BacklogRow` focuses its row link through `takeLinkFocus`, which then calls `onFocused`. The page-level effect still drops an unclaimed request. A test archives under `q=ans-` and sees the next row's link focused.

No regressions found. The 4 new tests pass and the rest of the suite is unchanged.

## Remaining LOW

- After "Clear filters" the button unmounts (it only renders while a filter is set), so keyboard focus falls to `body`. Move focus to the Search field, or to the first filter, in a follow-up. It predates this round.
