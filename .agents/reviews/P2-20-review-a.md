# P2-20 Board page: review A

Verdict: NOT APPROVED. 0 HIGH, 2 MEDIUM, 7 LOW.

Scope: `src/web/**` (12 modified files, 7 new files: `pages/BoardPage.tsx`, `features/board/*`) and `.agents/notes/P2-20-decisions.md`. I did not touch `src/server/**`, `scripts/**`, `test/**`, `package.json` or `docs/decisions.md`.

## What was run

| Command | Result |
|---|---|
| `npm test -- src/web` (run 1) | 15 suites, 286 tests pass (4.4 s) |
| `npm test -- src/web` (run 2) | 15 suites, 286 tests pass (4.4 s) |
| `npx eslint src/web`, `npx prettier --check src/web` | clean |
| `npm run typecheck` | clean |
| `npm run build` | passes |

Not run: `npm run verify`, DB integration tests, a real browser. Focus behaviour (M1) is from React semantics and the code, not from a browser run. I also ran one `@tanstack/query-core` script (see section 1).

## Acceptance

| Acceptance line | Met? |
|---|---|
| Sections with name, count, WIP; "over limit" text; `<ul>` cards; link, meta line, blocked badge with reason; native `<select aria-label="Move ANS-12 to">` running `item.move`; dnd-kit extra with keyboard sensor | Yes (but see M1, M2) |
| WIP-exceeding move succeeds with warning text; `version_conflict` shows both values; sprint goal and status above the board; filters in the URL | Yes |
| Tests: keyboard Move to, WIP warning, conflict, empty state | Yes |
| Carry-over: privacy, direct swap | Yes (section 1) |
| Carry-over: stream flush, lost access, `lastBoard` | Yes, with L5 |
| Carry-over: `ifAvailable` probe, non-abort fallback | Yes |

## Findings

### MEDIUM

**M1. Focus is lost after every Move to that changes the column** (`src/web/features/board/Column.tsx:176-185`, `Card.tsx:237-283`, `useMoveItem.ts:361`; no focus handling anywhere in `features/board` or `BoardPage.tsx`).
Scenario: a keyboard user picks "In Progress" in the select of ANS-1. The optimistic patch changes `columnId`, so React renders the `<Card key={item.id}>` under a different `<Column>`. React unmounts the old `<li>` and its `<select>` and mounts a new one, so `document.activeElement` becomes `body`. The next Tab starts at the top of the page. A screen reader user hears no context change. This fails the "focus stays sensible after a move" check, REQ-UI-06#1 ("every action is reachable by keyboard") and the design 16.8 intent. The only test that touches focus (`BoardPage.test.tsx:186`) checks focus before the move. The same applies to a keyboard drag across columns: dnd-kit restores focus to the activator node, which is detached after the move.
A native select also fires `change` on each ArrowDown in Chrome and Firefox on Windows, so each arrow press moves the card and drops focus.
Fix: remember the moved card id (state or ref in `BoardPage` or `useMoveItem`). After the render that places it in the new column, focus that card's `select` (for example `data-item-id` plus a `useEffect` or `useLayoutEffect` keyed on the id, then clear it). Alternatively, keep the card mounted by rendering all cards in one flat list per board and placing them with CSS grid. Add a test: after `selectOptions`, `expect(screen.getByRole('combobox', {name: 'Move ANS-1 to'})).toHaveFocus()`.

**M2. The WIP count on the client differs from the rule the server uses, so a column can read "WIP 4 of 5" right after the server said it is over limit** (`Column.tsx:156,169` with `BoardPage.tsx:237`, against `src/server/commands/item-moves.ts:81-97`).
- Server rule (`wipWarningFor`): every unarchived item of the board in that column, whatever its sprint, plus the mover.
- Client rule: only the sprint's cards (`items?sprint=<id>`).
- This is a real bug, not only a naming difference. WIP is a property of the column (REQ-BRD-05#6), and `REQ-ITM-06#4` explicitly allows moving items that are not in the sprint, so backlog cards do sit in In Progress and Review.
- `sprint.complete` (`sprint-lifecycle.ts:344-372`) changes only `sprint_id` on carry-over, so unfinished cards chosen for "backlog" stay in In Progress.
- Scenario: In Progress has limit 5 and holds 2 backlog cards. The sprint has 3 cards there. The user moves a fourth in. The server answers `wipWarning {count: 6, limit: 5}` (and later raises the REQ-JOB-07 finding). The page shows the notice "In Progress is over limit: 6 cards, limit 5", but the column says "4 cards, WIP 4 of 5" and has no "over limit" text or border, even after the refetch.
- The client can only undercount, so a real breach is missed or contradicted. A test locks the client rule in (`BoardPage.test.tsx:140-156`, `:272-278`). The decision note acknowledges the gap but does not resolve it.
- The server rule is the authoritative one: it creates the warning and the finding.
- Fix (client only, no server change): for columns with a `wipLimit`, also read `GET items?column=<ids>&limit=200` (no `sprint` filter; archived items are excluded by default). Under `queryKeys.items(key)` so stream frames refetch it. Compute `WIP n of limit` and "over limit" from that list. Keep the "N cards" count for the sprint. Or, as a server carry-over, add a board-wide `itemCount` per column to `GET /api/boards/:key` and invalidate the view on `item.moved`. Either way the notice and the column must use the same number.

### LOW

**L1. The move result is a live region that is created together with its text** (`BoardPage.tsx:260-267`).
A `role="status"` element inserted already holding text is often not announced by screen readers (it must exist first). Combined with M1, a screen reader user may get neither focus nor a message for the "over limit" warning. `role="alert"` is fine. Fix: always render an empty `<p role="status">` and fill it, or use `useAnnouncer().announce` (the decision note's "double speech" worry does not apply, because own actions are not announced by the stream).

**L2. A second move of a busy card is dropped without any feedback, and the select stays enabled** (`useMoveItem.ts:343`, `Card.tsx:270-281`).
The select snaps back (test at `BoardPage.test.tsx:220`) but nothing says why. Fix: `disabled={busy}` on the select (and the handle), or a notice.

**L3. Dead handshake and a stale comment in `streamTransport.ts`** (`:195-215`, doc comment above `openBoardStream`).
`hello`/`owner` messages no longer decide anything (`hasOwner` was removed), but the tab still posts `hello` and the owner still answers. The doc comment still says "an existing owner answers `owner`, so a tab that later gets the lock knows it is taking over". Fix: delete the messages and the control-message code, and fix the comment.

**L4. The Announcer keeps the previous user's lines across a swap** (`components/Announcer.tsx`, mounted above `AuthProvider` in `App.tsx:16`).
The pending 2 s batch and the current `lines` are not cleared on a user change. Text is only an item key and a column name (`ANS-12 moved to Review`), so exposure is small, but it is A's board activity in B's hidden live region. Fix: key `<Announcer>` by user id, or expose a `reset()` that `AuthProvider` calls with the cache clear.

**L5. `anson.lastBoard` survives a user change that happens across a page load, and `MainNav` reads it in render** (`Shell.tsx:45-57`, `MainNav`).
`useForgetBoardOnUserChange` compares against an in-memory ref, so A's session expiring, the tab reloading and B signing in keeps A's board key. B's nav links then point at `/b/<A's key>/...` on non-board pages (`Home` correctly ignores a key not in B's list). The same happens on a direct swap: `MainNav` reads storage in render and the clear runs afterwards in an effect, so the links stay stale until a route change. Only a short board key leaks. Fix: store `{userId, key}` and ignore a mismatch.

**L6. Short flicker back to the old column during an own move** (`useMoveItem.ts:359-373`).
A stream frame from another person can start an items refetch after the optimistic patch and before the command commits. The refetch returns the old state, the card jumps back, then forward again once the success path invalidates. Not double-applied (patches replace, they do not append), and the final state is right. Fix if wanted: skip or defer invalidations of `listKey` while `inFlight.size > 0`.

**L7. Test and a11y gaps (minor).**
- The direct-swap test (`Shell.test.tsx:387`) shows the board view is not rendered for B, but there is no test with the Board page open and an in-flight A items request. I checked that case with query-core: `clear()` aborts the signal and the late result never reaches a new query (output: `aborted after clear: true`, `cache data after A resolves: undefined`).
- No test for the `assignee=me|none` and `blocked` filters, drag-handle focus, or the 200-card notice.
- `<section aria-labelledby>` and its `<ul aria-labelledby>` carry the same name, so a screen reader reads "To Do" twice (`Column.tsx:159-175`). Give the list its own label ("To Do cards") or drop it.

## Checks, with evidence

### 1. Privacy carry-over (A's data never renders for B)
- `auth.tsx:50-80`: `apply()` calls `queryClient.clear()` before `setState` in two cases: `lastUserId` differs from the new user id (direct swap) and an `unauthenticated` answer (expired session or sign-out). `Shell.tsx:83` renders `<AppRoutes key={userId ?? 'anonymous'}>`, so every page, `BoardProvider`, `BoardLive` and `useBoardStream` of A unmount at the swap. The `QueryClientProvider` wraps `AuthProvider` in `App.tsx`, so the context is present in production.
- Direct swap: tested at `Shell.test.tsx:387` with a `MutationObserver` that fails if `main` ever contains A's board name.
- Sign-out then sign-in as another user: `SignOut` calls `refresh()`, the 401 clears the cache, and signing in as B clears again. The existing test at `Shell.test.tsx:325-372` covers it.
- Expired session: the same `unauthenticated` branch, and the new test at `Shell.test.tsx:375` for `lastBoard`.
- Races. `QueryCache.clear()` destroys each query, which aborts its `AbortController` (all board queries pass the signal through `getJson`). I ran a query-core script: an A fetch in flight at `clear()` is aborted, and when its timer fires the cache stays empty. B's observers build new `Query` objects under the same key, so a late A response cannot land in B's key. Board-list keys include the user id (`['boards', userId, ...]`), so the switcher, which is outside the remounted subtree, is also per user. Stream cleanup for A sets `current = false`, so A's frames are dropped. At the cleanup of A's `BoardLive`, pending keys are invalidated, which can only refetch B's queries, not fill them.
- A's in-flight `item.move` response after a swap: `setQueryData` returns `undefined` on an empty cache and is a no-op. If B has already refetched the same board, the rollback guard `unchanged()` needs the same card id, column and version, so it cannot write A's state in practice.
- Residual: L4 and L5 only.

### 2. Move flow
- Input shape: `{itemId, expectedVersion, columnId, position?}`, with `position` being `{afterItemId}` or `{beforeItemId}` (`useMoveItem.ts:366-371`). This matches `itemMoveInput = ItemRef.extend({columnId: Id, position: Position.optional()})` (`src/shared/commands/items.ts:62`; `ItemRef = {itemId, expectedVersion}`, `Position` is a strict object with exactly one anchor). The value `{itemId, version, columnId, rank, wipWarning}` matches `item-moves.ts`. The conflict `current` is `itemView` with `columnId` (`items.ts:133-149`), and `client.ts:28` keeps `current`.
- Optimistic update: `cancelQueries`, then `applyMove` (tested in `move helpers`). Rollback only when the cached card is still at the target column and starting version (`unchanged()`); a newer refetch is not overwritten (test at `BoardPage.test.tsx:325`).
- The success patch is also guarded by `unchanged()`, then the items and sprints keys are invalidated.
- Double move: `inFlight` ref, test at `:220`. See L2 for feedback.
- Stale responses: React Query ignores outdated query results; the rollback guard handles the command response.
- Stream interaction: an own-action frame invalidates items, which refetches the same state the optimistic patch already shows (patch replaces fields and is idempotent, so no double application). The only visible effect is L6.

### 3. WIP
See M2. The column heading text is correct for what it counts, the "over limit" text is real text (not colour only) with the border as an extra, and the server warning text is shown after a move.

### 4. Accessibility
- Move to is a native `<select aria-label="Move ANS-1 to">` listing the board columns. The drag handle is a `<button aria-label="Drag ANS-1">` with an `aria-hidden` glyph. "over limit" is a `<strong>` text node. Landmarks: one `h1`, `h2` per column, region sections named by their heading, the filter form labelled, each filter control labelled. Matches design 16.5 and 16.8.
- Gaps: M1 (focus), L1 (live region), L7 (duplicate name).
- The keyboard drag was not tested in jsdom (only the pure `dropTargetFor`); the note says Playwright should cover it. I did not run it.

### 5. Stream carry-overs
- Pending keys: the cleanup invalidates `minimalKeys(pendingKeys)` (`useBoardStream.ts:111-124`), tested. It does so only when the flush timer is pending, which is the right condition.
- Access lost: the view is kept by `removeQueries` with a `predicate` (`:89-92`) and removed by `BoardLive` when it unmounts (`boardContext.tsx:46-49`). On a 401 the `clear()` in `apply()` runs before the unmount without re-rendering the observer, so no Loading flash. Test at `BoardPage.test.tsx:417` watches for "Loading board" and "Cannot load this board" and sees none.
- `lastBoard`: cleared in `SignOut` and on a user id change; kept for an expired session (tests at `Shell.test.tsx:346, 375`). See L5 for the reload case.
- `ifAvailable` probe: `streamTransport.ts:230-236`. A null lock leads to the blocking request and `own(true)` (resync). `signal` and `ifAvailable` are never combined. A test with a deaf channel proves a quiet takeover resyncs.
- Non-abort rejection: `acquire().catch` falls back to a per-tab `startSource` unless disposed or an `AbortError`. Tested.
- Regressions: none found. The old P2-19 tests still pass. With React StrictMode in dev the second mount sees a null lock and takes over with one extra resync (harmless). See L3.

### 6. Filters
`readFilters`, `withFilter` and `matchesFilters` are URL-driven and client-side, with `replace: true`. Column counts and WIP use the unfiltered cards ("1 of 2 cards"). Viewers get no select and no handle (`canMove`, tested). States: loading, error with Retry, empty sprint with a next step, no sprint with a next step, more than 200 cards notice, refresh failure banner. `/b/:key/items/:itemKey` still renders the board (drawer comes later); the `../backlog` links resolve correctly from both routes.

### 7. Code style
Named exports only, no `any`, no snapshots. Every effect in `useMoveItem` cleans up. All queries use `getJson` (AbortSignal passed). Tests mock `fetch` and `EventSource` at the boundary; the only spy on an internal collaborator is `jest.spyOn(client, 'invalidateQueries')` in the stream tests (existing pattern).

## Decisions note
`.agents/notes/P2-20-decisions.md` matches the code except for the WIP line, which describes the divergence in M2 as intended. It needs updating when M2 is fixed.

---

# Round 2

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 4 LOW (all new, none blocks). The round-1 verdict above is superseded.

## What was run

| Command | Result |
|---|---|
| `npm test -- src/web` (run 1) | 15 suites, 299 tests pass (5.3 s) |
| `npm test -- src/web` (run 2) | 15 suites, 299 tests pass (5.3 s) |
| `npx eslint src/web`, `npx prettier --check src/web` | clean |
| `npm run typecheck` | clean |
| `npm run build` | passes |

Not run: `verify`, DB tests, a real browser (focus reasoning is from the code and the jsdom tests).

## Round 1 findings, verified against the code

| Finding | Status | Evidence |
|---|---|---|
| M1 focus lost after Move to | Fixed | `Card.tsx:51-101`: a `select` only sets local `choice`; the explicit `Move` button (`aria-label="Move ANS-1"`, disabled while busy or when the choice equals the current column) calls `onMove`. Test "does not move the card on arrow keys alone" (arrow keys and `selectOptions` post nothing). `BoardPage.tsx:182-219`: `focusItem` is set in `patch` (via `onPatched`) and after a failed move; an effect keyed on `items` finds `select[data-item-id]` and focuses it when `activeElement` is `body`. Tests "keeps focus on the menu of the moved card" and "keeps focus after a failed move too" use `userEvent.click`, which focuses the Move button, so they cover the button-unmount case. |
| M2 WIP count differs from the server | Fixed | `BoardPage.tsx:57-86` `loadWipCounts` reads `items?column=<limited ids>&limit=200` with no sprint filter (the server counts unarchived items of the board in the column, `archived` defaults to false on the route), follows `nextCursor`, and counts per column. Headers read `WIP n of limit` and "over limit" from it (`Column.tsx:40-58`), "WIP limit L" while loading. Tests: backlog cards count (`:445`), same count in the notice and column after a move (`:459`). |
| L1 status region | Fixed | `BoardPage.tsx:339`: `<p role="status">` is always rendered; error text goes to a separate `role="alert"`. Test at `:482`. |
| L2 busy move | Fixed | Move button `disabled={busy}`; test at `:240`. |
| L3 dead handshake | Fixed | `isControl`, `hasOwner`, `hello`/`owner` removed from `streamTransport.ts`; doc comment updated. Transport tests still pass. |
| L4 Announcer across users | Fixed | `Announcer.reset()` clears the timer, pending lines, shown lines and alert text. |
| L5 `lastBoard` | Fixed | `boards.ts`: stored as `{userId, key}`, `readLastBoard(userId)` ignores another user's entry, so `MainNav` and `Home` cannot use it in render. Shell clears an entry stored for another user; `SignOut` clears it; an expired session keeps it. A legacy plain-string value parses as invalid and reads as nothing. |
| L6 flicker | Mostly fixed, residual R2-L1 | `pending` is now a map of in-flight moves that `BoardPage` re-applies over fetched data (`:198-208`). |
| L7 gaps | Fixed | New tests for the filters, the drag handle focus, the 200-card notice; the list is named `"<column> cards"` (`Column.tsx:61`). |

## Points you asked about

**Focus after the Move button unmounts.** It works. The card is rendered by a different `Column` once its `columnId` changes, so the focused Move button is removed and the browser sets `activeElement` to `body` (jsdom does the same, and the test relies on it). Sequence: the click calls `setPending`, which renders the card in its new column at once (the overlay); `focusItem` is still unset, so that first effect run does nothing. After `cancelQueries`, `patch` sets `focusItem` and changes the cached list, `items` changes, and the effect then finds the new select and focuses it because focus is on `body`. The select is found by `data-item-id` across the page, so the order of renders does not matter. On a failed move, `patch` for the rollback sets `focusItem` again and the card remounts back, so the same path runs. In browsers that do not focus a button on click (Safari, Firefox on macOS) `activeElement` is already `body`, so the select takes focus after the move. That is harmless. The check "only if focus fell to body" misses nothing that matters here: if the user has moved focus elsewhere in the meantime, it is left alone. One gap is R2-L3.

**WIP fetch cost.** `loadWipCounts` fetches whole item rows, up to 25 sequential pages of 200, only for columns that have a limit. The key `[...items(key), 'wip', ids]` sits under `queryKeys.items`, so every items invalidation refetches it: each coalesced stream flush (at most one per 150 ms), each own move (success and failure). A new invalidation while pages are loading cancels the running fetch and starts again from page 1 (default `cancelRefetch`). The server's global limit is 300 requests per minute per session (`LIMITS.global`, `rate-limit.ts`). For default boards (In Progress 5, Review 3) this is one request per refresh, which is fine. The risk is a limit on a big column (To Do with a backlog of 2,000 cards is 10 requests per refresh) combined with activity: a burst of 30 frames at one flush per second would cost about 300 requests per minute from this query alone, and a 429 on the global bucket affects the whole session. The query client also retries a 429 twice. See R2-L2.

**Pending moves re-applied with a different server rank.** The overlay re-applies the request (column and anchor), not a rank, so it matches what the user asked for. When the move succeeds, the success patch sets the server's `version` and `rank` on the cached card but does not reorder the list; the list order was set by the optimistic anchor. When the server ends up with another place (the anchor moved meanwhile, or a rebalance), the invalidation after success refetches the items and the order is corrected from the server. A move without a position keeps the old rank on both sides, so there is no difference. This is correct. The residual problem is when a stale refetch has landed in the cache during the move (R2-L1).

**Announcer reset and render loops.** No loop. `reset` is a `useCallback` with no dependencies, so the `useMemo`'d context value never changes and `apply` (deps `[queryClient, resetAnnouncer]`) stays stable; the session-load effect (`[begin, apply]`) does not re-run. `reset` is only called inside `apply`, which runs from a resolved promise, never during render or from an effect that depends on the Announcer. `AuthProvider` is below `Announcer` in `App.tsx`. In `SignOut`, `refresh()` (and so the reset) runs before `announce('Signed out')`, so that message survives.

## New findings (all LOW)

**R2-L1. A card can show in its old column for one refetch after a move when a stale refetch landed during the move** (`useMoveItem.ts:117-130`, `BoardPage.tsx:198-208`).
If a frame from someone else makes the items list refetch while the command is running, the refetch (read before the command commits) puts the old column into the cache. The overlay hides that while the move is pending, but it is dropped as soon as the response arrives. `unchanged()` is false (cached column is the old one), so the success patch is skipped, and the card shows in the old column until the invalidation refetch returns. The test at `BoardPage.test.tsx:411` stops before release and does not check this. Fix: on success, patch whenever the cached card is still at `item.version` (ignore its column), setting `columnId`, `columnName`, `version` and `rank`; keep the stricter column check for the rollback.

**R2-L2. The WIP query can be heavy and fails silently** (`BoardPage.tsx:57-86,174-178`).
See the cost analysis above. Also, if the query fails (for example a 429), columns with a limit show only "WIP limit L" and no "over limit", with no error text, even when the sprint alone is over. Fix (any of): invalidate the WIP key only on frames that change columns (`item.moved`, `created`, `archived`, `unarchived`) instead of the whole items prefix; cap the pages lower (for example 5) and say "WIP n or more"; or add a server per-column count to the board view (preferred for large boards). Show a short text when the count cannot be read.

**R2-L3. `focusItem` is never cleared when the card is not on the page** (`BoardPage.tsx:210-219`).
If the moved card is hidden by a filter, or the user leaves it, `focusItem` stays set. A later refetch that changes `items` finds the select after the filter is cleared and, if focus happens to be on `body` (the user clicked empty space), takes focus. Rare and mild. Fix: clear `focusItem` after the first effect run that follows the settled move, or when the select is not found.

**R2-L4. The column header WIP lags the notice by one refetch after a move** (`useMoveItem.ts:131-145`).
The notice (server count) shows at once; the header count comes from the WIP query, which refetches after the invalidation (the test waits for it with `findByText`). For a moment the header can read "WIP 2 of 2" next to "over limit: 3 cards". An optimistic bump of the cached WIP count for the target and source column when a move is applied would close it. Cosmetic.

## Regressions looked for

None found. The privacy tests, the stream tests (`ifAvailable`, fallback, flush on unmount, lost access without a Loading flash), and all P2-19 tests pass. `hello`/`owner` removal leaves no reference. The viewer, filter, empty, error and no-sprint states are unchanged. `docs`: `.agents/notes/P2-20-decisions.md` matches the code, except that its first round-1 note still says `hello/owner stay as harmless messages` (the later entry says they were removed).
