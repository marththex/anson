# P2-19 review (reviewer a)

Verdict: NOT APPROVED. 1 HIGH, 4 MEDIUM, 7 LOW.

## What was run

| Command | Result |
|---|---|
| `npm test -- src/web` (twice) | 14 suites, 244 tests pass both times (3.6 s). No act or console warnings. |
| `npx eslint src/web` | clean |
| `npx prettier --check src/web` | clean |
| `npm run typecheck` | clean |
| `npm run build` | passes (server tsc and Vite) |
| `npm run check:test-leftovers` | reports `.anson-dev/pg-test-33444` and a running embedded `postgres.exe` (port 57803). This is the other coder's DB test cluster. I started no server and no browser, so I left it alone. |

I did not run the real app or a browser. The EventSource behavior below comes from the HTML spec and the fakes, not from a live browser.
One claim I did check by running code: TanStack Query v5 keeps `data` and reports `isError === true` after a failed background refetch (M1). I ran a short `@tanstack/query-core` script with a `QueryObserver` and got `error true 1`.

Dependencies: `@tanstack/react-query` 5.108.9, `@dnd-kit/core` 6.3.1 and `@dnd-kit/sortable` 10.0.0 are in `devDependencies` and the lock file with `"dev": true`. This matches design §1, which lists them as browser-only dev dependencies. `scripts/check-prod-deps.mjs` already bans `@tanstack/` and `@dnd-kit/` from prod. Correct. `@dnd-kit` is not imported anywhere yet, which is fine (P2-20).

## Acceptance check

| Criterion | Status |
|---|---|
| Landmarks `header`, `nav aria-label="Main"`, `main`, `aside`; switcher; remembered board; `/` redirect chain | Met. See L4 for the nav links on pages without a board. |
| `useBoardStream`: one EventSource per board per browser (Web Lock plus BroadcastChannel), invalidation map, announcer, own actions skipped, no retro text, Last-Event-ID, resync | Met, with M2, M3 and M4 below. |
| Loading, empty and error states; no Anson controls | Met. M1 is a defect in the error state. |
| Tests cover invalidation mapping, stale responses, announcer coalescing, Not found parity | Present. Some are weak (L5). |
| Carry-over P2-09: `board.ranksRebalanced` refetches item ranks, with a component test | Met (`streamEvents.ts:49`; test "refetches item ranks on board.ranksRebalanced and nothing else" asserts items +1, view and members unchanged). |
| Carry-over P2-13: stream contract | Mostly met. Named listeners, id-only frames, resync, access-lost detection are all there. See M4 for the handover resync, and L1 and L2. |

## Findings

### HIGH

**H1. The query cache survives sign-out, so the next user on the same tab sees the previous user's boards.**
Files: `src/web/app/App.tsx:15` (one `QueryClient` for the whole page life), `src/web/app/SignOut.tsx:22-33` (never clears it), `src/web/app/boards.ts:253` (key `['boards','mine'|'all']` is not user-scoped), `src/web/api/query.ts:431` (`staleTime: 30_000`, default `gcTime` 5 min).
Scenario:
1. User A opens `/b/ANS`. The cache now holds `['boards','mine']` and `['board','ANS','view']`, with the board name, columns, sprint and role. Later tasks add item lists.
2. A clicks Sign out. This is an SPA navigation, so there is no reload.
3. User B signs in on the same browser within 30 s. `Login` calls `refresh()` and navigates to `/`.
4. `Home` reads the cached A list. It is fresh, so there is no refetch. It uses A's `anson.lastBoard` and redirects to `/b/ANS`.
5. `BoardProvider` renders A's cached view and sidebar. B sees A's board names, keys and view data until the stream's 404 flips the page to Not found. Past 30 s the cached data is still shown first and replaced after the refetch.
A different user can also sign in after a session expiry.
Nothing in `src/web` calls `clear()`, `removeQueries` or `resetQueries` (grep). This is a privacy leak, and it grows as board, backlog and item queries land.
Fix:
- When the auth state becomes `signed-out`, or the signed-in user id changes, call `queryClient.clear()`. A `useEffect` in `Shell` or a small `AuthCacheGuard` can do it. Also do it in `SignOut` after a successful logout.
- Include the user id in the `boards` keys as defense in depth.
- Clear `anson.lastBoard` on sign-out.
- Add a test: sign in as A, load a board, sign out, sign in as B, assert A's board name is never rendered.

### MEDIUM

**M1. A failed background refetch replaces the whole board with the error page and tears down the stream.**
File: `src/web/app/boardContext.tsx:193-204` (`if (query.isError)` is checked before `query.data`). `BoardSwitcher.tsx:82` and `router.tsx:306` have the same pattern.
Scenario:
1. The stream reconnects, or any `resync` or `board.*` frame arrives while the server is restarting, returns a 5xx or is rate limited. `resync` and `board.*` invalidate `['board', key, 'view']`, which the mounted `BoardProvider` observes.
2. After the two retries, TanStack reports `isError === true` and keeps `data`. I verified this with query-core.
3. `BoardProvider` renders "Cannot load this board" for a board that was fine a second ago. `BoardLive` unmounts, the stream closes and nothing reconnects until the user presses Retry.
So a short server blip kills live updates and the page, and nothing recovers by itself.
Fix:
- Show the blocking error only when there is no data: `if (query.isError && query.data === undefined)`.
- Keep `isNotFound(query.error)` working with data present, so a 404 on refresh still shows Not found.
- Show a non-blocking `role="status"` line if you want to flag a failed refresh.
- Apply the same fix to `useBoards` consumers.
- Add a test: load the board, fail the next view GET with a 500, assert the board content is still there and the stream is still open.

**M2. Invalidations are not coalesced, so a burst of frames becomes a burst of GETs.**
Files: `src/web/features/live/useBoardStream.ts:52`, `src/web/features/live/streamEvents.ts:63-73`.
Every frame calls `invalidateQueries` for 3 to 5 key prefixes. `item.*` hits items, item details, history, events and sprints. Each active observer refetches, and `cancelRefetch` restarts requests that are in flight. The server has already received the cancelled ones.
`sprint.complete` writes one `item.sprintSet` per carried item (`src/server/commands/sprint-lifecycle.ts:357`). Completing a 30-item sprint sends about 30 frames, so each open tab fires roughly 30 × (active queries) GETs within a second.
`src/server/security/rate-limit.ts:15` gives 300 requests per minute per IP, shared by all tabs and by users behind one NAT. A burst can trigger 429s, and then the `lost` and reopen paths wake up.
Fix:
- Collect the key prefixes of incoming frames in a `Set` and flush once per window (microtask plus about 150 ms, or `queueMicrotask` and a trailing timer).
- Drop prefixes covered by another one (`['board', key]` covers everything).
- Resolve all the frames' announcement promises after the flush.
- Test: 30 `item.sprintSet` frames in one tick cause one items refetch.

**M3. Announcements can name the wrong column because `findItem` reads stale inactive queries.**
File: `src/web/features/live/streamEvents.ts:82-94`.
`applyInvalidation` refetches only active queries (`refetchType: 'active'`), as the decisions file states. `findItem` scans every cached items and item query and returns the first match. An inactive list that has been marked invalid but not refetched, for example the Backlog list after the user went to Board, still holds the old `columnName`.
Scenario: ANS-1 shows "To Do" in the cached Backlog list. Another user moves it to Done and the Board query refetches. The announcer picks the Backlog entry first and says "ANS-1 moved to To Do". For a screen-reader user this is misinformation.
It is latent today because the pages are placeholders, but P2-20 and P2-21 would hit it at once.
Fix: scan with `queryClient.getQueryCache().findAll({queryKey})`. Skip queries with `state.isInvalidated`, or take the candidate with the highest `dataUpdatedAt`. Fall back to generic wording ("An item moved") if the only candidate is stale. Add a test with a stale inactive query plus a fresh active one.

**M4. A Web Lock takeover can miss events and may skip the resync completely.**
File: `src/web/features/live/streamTransport.ts:245-254`.
- `if (heardOthers) emit({kind:'resync'})` skips the resync for a follower that never received a relayed frame. That is the normal case on a quiet board. Events committed between the old owner closing its EventSource and the new one connecting are lost, and nothing refreshes the cache until the next event or a reload. There is no refetch on window focus either.
- Even when it fires, the `resync` is emitted before `startSource` opens the connection. The refetch can read the database before the new stream is subscribed, so an event in that window is also lost. The same ordering exists in the 5 s reopen path (`streamTransport.ts:179-183`: `emit(resync); open()`).
Dedup across the handover is fine: ids are only compared per mount, and a fresh EventSource gets no replay.
Fix:
- Always emit `resync` when the lock was not granted at once (track it with a flag set when the callback runs asynchronously, or always resync on grant).
- Emit it from the new source's `open` event, so the refetch happens after the subscription exists. Do the same for the reopen path.
- Test: follower that heard no frames takes over and still emits a resync; resync is not emitted before the source's `open`.

### LOW

**L1. The reopen loop is a fixed 5 s with no growth and no limit** (`streamTransport.ts:179-183`).
It is bounded in the right ways. The timer is cleared on stop, `stopped` is checked, listeners are detached before each reopen and there is no overlap between cycles. But during a long outage it repeats forever at 5 s. Each cycle makes one stream request, one access check and, because of the early resync, a refetch of every active query with TanStack's own retries. Use backoff (5 s to 60 s with jitter) and move the resync to `open` (see M4).

**L2. `lastId` is never reset on a `resync` that carries an id** (`useBoardStream.ts:37,49`, and `streamTransport.ts:167` drops `lastEventId`).
The server sends `resync` with `id` = the board's newest event when `Last-Event-ID` is too high, for example after a database restore with a lower sequence. EventSource then resumes from the lower id, but the hook still holds the old, higher `lastId` and silently drops every following frame. Forward `event.lastEventId` on resync and set `lastId` to it when present.

**L3. Nothing is cleaned up when access is lost, and the board list is not refreshed on rename or archive** (`useBoardStream.ts:42-46`, `streamEvents.ts:48-53`).
- After `lost`, `['board', key, …]` stays in the cache for 5 min. Going back to `/b/KEY` shows the cached view first. Call `queryClient.removeQueries({queryKey: queryKeys.boardAll(key)})` on `lost`.
- An announcement queued by an earlier frame can still fire after `lost`. Set a local `lost` flag and skip it.
- `board.updated`, `board.archived` and `board.restored` do not invalidate `['boards']`, so the switcher keeps the old name or archived flag. A user added to a new board never sees it either, because it gets no frame and `refetchOnWindowFocus` is off. Invalidate `['boards']` for those types.

**L4. The nav lacks Board, Backlog and Retro on pages without a board** (`Shell.tsx:20-32`).
On `/settings/account` and `/`, only Home and Settings show. The acceptance line lists all five links. Using the last board key (`readLastBoard()`) for the links would keep the nav complete.

**L5. Some tests are weak.**
- The lock-handover test (`useBoardStream.test.tsx:205-230`) only asserts that `invalidateQueries` was called, not which key and not that a resync happened.
- The Not found parity test compares markup that comes from the same mocked 404, so it proves the client treats the two the same, not the server. That is acceptable, since the server parity is covered elsewhere.
- Missing: a stale `anson.lastBoard` key (board removed or archived) falling back to the first board, a duplicate frame arriving through the relay, a failed refresh of the board view (M1), a sign-out and sign-in as another user (H1).
- The "ignores a slow response" test never asserts that no EventSource is opened for the abandoned board.

**L6. The switcher always goes to the board Home** (`BoardSwitcher.tsx:109`).
Switching from `/b/ANS/backlog` lands on `/b/DEV`, not `/b/DEV/backlog`. This is a UX choice, not a defect. Consider keeping the current page.

**L7. The decisions file is slightly off, and the existing Announcer re-renders identical lines under the same key.**
- Decision "A tab that takes the lock over from a closed tab emits `resync`" is true only if it had heard a relayed frame (see M4).
- It does not record that `/settings/account` shows a reduced nav (L4) or that the switcher goes to board Home (L6).
- `Announcer.tsx:71` uses `key={index-line}`. Two batches with the same single line ("The board was updated") do not change the DOM, so a screen reader may not repeat it. This is in an existing component and out of scope, but worth a note for the announcer owner.

## Checks the task asked for, with answers

1. **Stream hook against the contract.**
   - Named listeners `board`, `resync`, `retro` and `error` are registered and removed in `detach` (test checks 4 listeners then 0 after unmount). OK.
   - Duplicate ids are dropped per mount. Across the lock relay a follower's `lastId` follows the relayed frames and a new owner gets no replay, so nothing is applied twice. A follower can miss frames in the handover window (M4).
   - Resync on takeover exists but is conditional and early (M4).
   - Access lost: `readyState === CLOSED` is set by browsers when the reconnect gets a non-200 (401, 404, and also 5xx), so the check is reached. A plain network drop leaves the state at CONNECTING, the handler returns, and the browser retries with `Last-Event-ID`. So no GET storm. The test "still reconnecting: no check" covers that.
   - The 5 s reopen is cleaned up, but it is unbounded and resyncs early (L1). The access check treats only `unauthenticated` and `not_found` as lost, so 429 and 5xx take the reopen path.
2. **Cleanup.**
   - The EventSource, the listeners, the lock (via `release` and the abort signal), the BroadcastChannel, the reopen timer and the access-check AbortController are all released in the returned stop functions.
   - A lock granted after unmount: the callback returns early when `disposed` is set, and an abort before the grant dequeues the request.
   - A channel message after close: `onmessage` is set to null and `disposed` is checked.
   - React 19 StrictMode double mount: the first effect aborts synchronously before the lock is granted, so no stream leaks.
   - Board change: `BoardRoute` uses `key={key}`, so the whole provider and hook remount.
   - I found no leaks.
3. **Stale responses.** Query keys are per board and `BoardProvider` is remounted per key, so an old board's response only lands in its own cache entry. The stream opens only from `BoardLive`, which mounts after the view loads, so a board that was abandoned while loading never opens a stream. The problem is cross-user, not cross-board (H1).
4. **Invalidation map.** All server types are covered by prefix: `item.*` (assigned, created, criterionToggled, linked, moved, ranked, sprintSet, updated), `comment.*` (added, archived, edited, unarchived), `sprint.*` (archived, capacitySet, completed, completionReverted, created, startReverted, started, unarchived, updated) and `board.*` (archived, columnArchived, columnCreated, columnReordered, columnUpdated, columnsRebalanced, created, memberAdded, memberRemoved, memberRoleSet, ranksRebalanced, restored, updated). Unknown prefixes refresh the whole board. `board.ranksRebalanced` refetches items only. Over-invalidation is a problem only through the missing coalescing (M2).
5. **Announcer.**
   - The text uses only an item key and a column name that come from fetched data. No frame text, no titles, no retro text. `retro` frames return null.
   - Own actions are skipped by `actorType === 'user' && actorId === me`.
   - Ranks and rebalances are silent.
   - Bursts are coalesced by the shared Announcer (3 lines plus "N more updates", tested).
   - The wording is plain and accessible.
   - It cannot announce a title. After access is lost, a late announcement could still name a key (L3); no title is ever included.
   - The stale-column issue is M3.
6. **Not found parity and `/`.** The same `NotFound` component renders for 404 on an unknown board, a non-member board, an unmatched sub-route and a lost stream. `/` filters archived boards and requires the remembered key to be in the current list, so a stale key falls back to the first open board, then to "Create your first board". It never shows Not found on every visit. This holds unless the cached list is stale (H1).
7. **Layout and nav.** Landmarks, skip link, `main tabIndex={-1}`, the label on the switcher `<select>` (`Board`), the status and alert roles on the loading and error states and `aria-current` on the nav links are all right. An Admin calls `/api/boards?all=1`, and archived boards are hidden unless they are the current one. L4 and L6 are the only gaps.
8. **Code style.** Named exports only, no `any`, queries pass the signal (`getJson` and `checkAccess`), no snapshots, and the tests fake the browser APIs (EventSource, locks, BroadcastChannel) and `fetch`. Nothing mocks an internal function of the unit under test. The only spy is `jest.spyOn(client, 'invalidateQueries')`, which is a collaborator and is acceptable but weak (L5).
9. **Decisions file.** Accurate apart from L7.

---

# Round 2

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 6 LOW (all new, none blocks).

## What was run

| Command | Result |
|---|---|
| `npm test -- src/web` (twice) | 14 suites, 261 tests pass both times (about 4 s). No warnings. |
| `npx eslint src/web`, `npx prettier --check src/web` | clean |
| `npm run typecheck` | clean |
| `npm run build` | passes |

I did not run the app in a browser, the DB tests or `npm run verify`. Two behaviors were checked by running `@tanstack/query-core` scripts (see R2-L3).

## Round 1 findings, verified against the code

| Finding | Status | Evidence |
|---|---|---|
| H1 cache survives sign-out | Fixed | `Shell.tsx:65-82` `useClearCacheOnUserChange` clears the cache and `anson.lastBoard` on `signed-out` and on a user id change. Board list keys are `['boards', userId, 'mine'\|'all']` (`queryKeys.ts:5`). Test "never shows the previous user their boards…" (`Shell.test.tsx:325`) uses a MutationObserver to prove A's board is never rendered for B. |
| M1 failed refresh blanks the board | Fixed | `boardContext.tsx:241-254`: Not found only on a 404, the error page only when `data === undefined`. Same rule in `BoardSwitcher.tsx:282-294` and `router.tsx:46-58`. Test at `Shell.test.tsx:289` asserts the board stays and the stream stays open after a 500 refresh. |
| M2 no coalescing | Fixed | `useBoardStream.ts:59-100`: frames are collected and flushed once per 150 ms; `minimalKeys` de-duplicates and drops covered prefixes (`streamEvents.ts:74-84`, logic correct). Tests: 30 `item.sprintSet` frames give one flush; a covering prefix wins. |
| M3 stale announcement names | Fixed | `findItem` (`streamEvents.ts:96-114`) skips `isInvalidated` queries and takes the newest `dataUpdatedAt`, otherwise generic text. Two tests. |
| M4 takeover misses events | Fixed, with one narrow race (R2-L1) | `streamTransport.ts:105-176, 202-232`: resync is emitted from the new source's `open` event (`announceResync`, consumed once), on takeover when `hasOwner` and on every error reconnect. Tests cover the quiet-board follower and "not before open". |
| L1 reopen loop | Fixed | Capped exponential backoff 1 s to 30 s, `failures` reset on `open`, timer cleared on stop (`streamTransport.ts:143-148, 173`). |
| L2 `lastId` after resync with id | Fixed | `resyncFrame` forwards `lastEventId`; the hook sets `lastId = frame.id` (`useBoardStream.ts:94-97`). In real browsers `lastEventId` on a named event is the persisted last id, so an id-less resync carries the current last id. That equals `lastId`, so it is harmless. |
| L3 lost-access cleanup | Fixed, see R2-L4 | `removeQueries(['board', key])`, board list invalidated, `current=false` so pending announcements and later frames are dropped. Board rename, archive and restore now invalidate `['boards']`. |
| L4 nav | Fixed | `MainNav` uses `readLastBoard()` off a board. |
| L5 tests | Fixed | New tests for duplicate relay, stale last board, refresh failure, abandoned board, sign-out and sign-in. |
| L6 switcher | Fixed | `subPage()` keeps board, backlog, retro and settings, and goes home from item routes. |
| L7 decisions | Fixed | The decisions file now describes the handshake, the data-first rule, coalescing, the cache clear and the Announcer key issue. It matches the code. |

## Areas you asked me to probe

**Handshake (`streamTransport.ts:185-242`).**
- Two owners: not possible. The Web Lock is exclusive, and the old owner runs `stopSource()` (EventSource closed, listeners removed) before `release()`, so the new owner opens only after the old stream is gone. A crashed tab releases the lock and its EventSource dies with it.
- Channel closing mid-handover: no `postMessage` after `close()`. `onmessage` checks `disposed` before it posts an `owner` reply. `emit` can only be reached through a source that `stopSource()` has already stopped; the access-check promise and the reconnect timer both check `stopped`. A lock granted after dispose returns early; one aborted while queued is dequeued. StrictMode (mount, cleanup, mount) leaves one live channel and one request.
- A missed hello: a hello sent before the owner exists is not answered, see R2-L1. A tab joining an established owner is answered, and later owners hand over correctly (a third tab joining after a handover gets its `owner` reply from the new owner).
- `lost` is relayed and followers do not take over a lost board.

**Coalescing timers.** The timer is cleared on unmount and on board change (effect cleanup), and on `lost` (cleared and `current=false`). An already running flush checks `current` before announcing. `invalidateQueries` does not reject, so there is no unhandled rejection. One gap: frames still pending at cleanup are dropped without invalidating (R2-L2).

**Cache clear on user change.** It cannot loop: `clear()` does not touch auth state, and the effect depends on `[status, userId, queryClient]` only. It does not wipe a normal sign-in: after sign-out `previous` is reset, so signing in as anyone does not clear again. Child effects run before it, so a sign-in does not lose queries because the cache was already emptied at sign-out. The direct A to B swap with no signed-out in between is the one case with a problem (R2-L3).

**L3 side effect (removed query still observed).** `BoardProvider` keeps observing `['board', key, 'view']`. `refresh()` changes auth state, `BoardRoute` re-renders `BoardProvider`, and `setOptions` rebuilds the removed query and refetches. For a 404 this ends in the same Not found page (after a short "Loading board"). For a 401 there is a short "Cannot load this board" before `refresh()` signs the user out and redirects. No loop: a 404 and a 401 are not retried. Cosmetic only (R2-L4).

## New findings

All LOW.

**R2-L1. A handover can still skip the resync when two tabs open at the same moment** (`streamTransport.ts:202-232`).
`hello` is answered only by a tab that already has `isOwner` set, and a real `locks.request` grants asynchronously. If tab B's `hello` reaches tab A before A's lock callback has run, B gets no reply, so `hasOwner` stays false until a frame is relayed. On a quiet board, if A then closes, B takes over without a resync, and an event in the connect gap is lost. The window is small. Fix: instead of the handshake, probe with `locks.request(name, {ifAvailable: true}, lock => …)`. A null lock means someone else holds it, so this tab is a follower and `hasOwner` is true; then queue the normal blocking request. It is deterministic.

**R2-L2. Frames waiting for the 150 ms flush are dropped on unmount and board change** (`useBoardStream.ts:104-108`).
A frame that arrives in the last 150 ms before the user leaves a board never invalidates that board's cache. It is shown stale on return, for up to the 30 s `staleTime`. Fix: in the cleanup, invalidate `minimalKeys(pendingKeys)` without announcing.

**R2-L3. A direct A to B user swap cancels the new user's first fetches** (`Shell.tsx:71-81`).
This happens only when the session changes without a `signed-out` in between, for example another tab signs in as someone else and this tab's `refresh()` returns B. Child effects (which start B's `['boards', B, …]` fetch) run before the Shell effect calls `clear()`. I confirmed with query-core that `clear()` right after an observer starts a fetch leaves the observer pending until its options are set again, and that a later `setOptions` refetches. In React the next render does that, so it self-heals, but a mounted `BoardProvider` can keep showing A's board until then. Fix: remount the routed subtree on user change (`<AppRoutes key={userId} />`, or clear inside `AuthProvider` before `setState`).

**R2-L4. Short flashes after `lost`** (`useBoardStream.ts:85`).
`removeQueries` on an observed key causes a refetch and a brief "Loading board" (404 path) or "Cannot load this board" (401 path) before Not found or the login page. Fix: do not remove the view query that `BoardProvider` observes (remove only the other `['board', key, …]` keys), or set `accessLost` state in `BoardProvider`.

**R2-L5. `anson.lastBoard` is cleared whenever the page loads signed out** (`Shell.tsx:72-79`).
A person whose session expired loses the remembered board even though they come back as the same user. Cosmetic. Clear it only on an explicit sign-out or a user change.

**R2-L6. A rejected `locks.request` (not an abort) leaves the tab without any stream** (`streamTransport.ts:231`).
The `.catch(() => undefined)` hides errors such as `SecurityError` or `NotSupportedError`. Existing behavior, not a regression. Fall back to `startSource(…)` on a non-abort error.

## Remaining check not done

A live browser run of EventSource, Web Locks and BroadcastChannel together was not done, so the real timings (R2-L1) are by reasoning, not observation. Nothing from this task is left running by me.
