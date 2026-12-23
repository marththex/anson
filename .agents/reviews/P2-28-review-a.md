# P2-28 review A (list open invites)

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 5 LOW. Every acceptance line is met in behavior; the one MEDIUM is a
keyboard-focus defect in the new Users-tab Revoke flow.

## Commands run (all foreground)

| Command | Result |
|---|---|
| `npx jest test/integration/invite-list test/integration/isolation test/integration/api-commands --detectOpenHandles` (run 1) | 3 suites, 43 tests passed, no open-handle warning |
| same, run 2 | 3 suites, 43 tests passed |
| `npx jest src/server/api/registry` | 9 passed |
| `npm test -- src/web/features/settings src/web/pages src/web/components test/support` | 15 suites, 205 tests passed |
| `npx eslint src/server test src/web/features/settings src/web/components src/web/pages` | clean |
| `npx prettier --check` on the same paths and `docs/design.md` | clean |
| `npm run typecheck` | clean (server, web, test) |
| `npm run build` | OK (only the usual 500 kB chunk warning) |
| `npm run check:test-leftovers` | "No test leftovers." |

## Checklist

### 1. Token safety: OK
- `OPEN_INVITE_SELECT` (`src/server/auth/invites.ts:111-114`) selects `id, instance_role, board_role, created_by, display_name, created_at, expires_at`. `token_hash` is not in any list query. The route handlers (`api/board-invites.ts:56-70`, `api/invites.ts:81-97`) destructure explicit fields, so a future extra column would not leak.
- The create route (`api/board-invites.ts:~100`) is still the only response that holds the token (`link`), at 201; the admin create is unchanged. The 403/404 bodies are built by `sendCommandError` and carry only the code and message.
- The integration test greps the list bodies for the raw token, the hex hash, base64 and base64url of every stored hash, and for `token|hash|/invite/`, on both routes. I read the test and ran it twice.
- Log lines: the URL logged is `/api/boards/KEY/invites`. The token is never in a list request.
- Web: the list response is the only thing cached under `['board',key,'invites']` and `['admin','invites']`; the create response goes through `api.post`, not the query cache. The cache is cleared on sign-in or sign-out (`app/auth.tsx:63,74`). The tests assert the link is not in the document after the dialog closes.

### 2. Authorization: OK
- Non-member: `boardFor` -> `loadBoardContext` returns the same `not_found` for an unknown board and a non-member. The test compares `comparable()` of both and the isolation walk covers it (status, body, headers).
- Member and Viewer get 403 `forbidden` after `boardFor`. They can already read the board, so the 403 reveals nothing that `GET /api/boards/:key` does not. The body does not contain invite ids (tested). Acceptable under "403 or 404 per read-route conventions".
- Admin acts as Owner: `effectiveRole` gives `owner`, the test confirms the Admin lists another Owner's invites.
- `/api/admin/invites` uses `requireAdmin` (401/403 tested for Owner, Member, stranger, anonymous).
- A deactivated user: `sessions.ts:103-111` joins `users` with `u.is_active`, so the session does not load and the route answers 401.
- CSRF: `SAFE_METHODS` includes GET (`security/csrf.ts:27`), so the new GET routes need no token; a mutation guard is not needed because `mutates:false` and nothing is written.
- `noStore` is set in `boardFor` (so also on 403/404) and in the admin handler.

### 3. "Open" definition: matches the link's own checks
`listOpenBoardInvites` uses `used_at IS NULL AND revoked_at IS NULL AND expires_at > $now AND BOARD_INVITE_USABLE`. The preview lookup (`invites.ts:171-172`) and the claim used by join and accept (`invites.ts:243-245`) use the same four conditions with the same exported constant, so there is a single definition. Edge cases:
- expiry exactly now: `expires_at > now` in all three, so it is excluded from the list, from preview and from the claim.
- used, revoked: excluded.
- archived board: `b.archived_at IS NULL` is in the constant, so the list is empty (the Owner can still open the tab; nothing to revoke).
- creator demoted or removed as Owner: excluded (tested). Creator deactivated: `c.is_active` excludes it (and `consumeLinks` already revokes).
- Instance invites: `board_id IS NULL`, same three conditions; the `BOARD_INVITE_USABLE` clause is intentionally not used, as for the claim, and demotion and deactivation of the creator revoke them in `users.ts:252`.
Not directly tested: archived board, deactivated creator, exact-now expiry (L3).

### 4. Performance: acceptable, cap suggested (L1)
The queries are not limited. They are indexed by `invites_board_id_idx`; the instance list scans only the invites table. The expected size is a handful per board. But an Owner can create invites without bound, and `nextCursor` is always `null`, so a later cap would silently truncate.

### 5. Isolation walk and registry: OK
`GET /api/boards/:key/invites` is in `ROUTE_REGISTRY` as `READ` (mutates:false) and `GET /api/admin/invites` too. The walk's list and `expect.arrayContaining` include the new route; it asserts 404 and equality with `NOSUCH` for a non-member and a user with no boards, and that board digests are unchanged. The registry test passes.

### 6. Web
- Keys: `['board', key, 'invites']` sits under the board prefix, so a live frame (`['board', key]` invalidation) refreshes it. `['admin','invites']` is separate. Create and revoke both invalidate; the dialog revoke, the list revoke and the failure path (closed invite, 403) all refetch.
- Revoke focus: Members tab sets `focusCreate` and the effect moves focus to Create once the list has refreshed and `busy` is false; good. Users tab: see M1.
- Load failure: both tabs show "The open invites could not be loaded" with Retry and keep creation available (tests exist for both).
- Nothing token-like is cached: see 1.
- `ConfirmDialog` forwards `busy` to `ModalDialog` (default false, so existing callers are unchanged) and disables Cancel. All five callers pass `busy` (AccountTab, UsersTab x2, MembersTab x2, ArchiveBoard). `ModalDialog.test.tsx` covers both modes.
- `BusyConfirmDialog.tsx` and its test are deleted; `grep BusyConfirmDialog src test e2e` finds nothing.
- `column.archive` not_found: `onFailure` runs before the refetch, so `ownArchive` is cleared and the "archived or removed elsewhere" notice shows; a new BoardTab test covers it. `pushLiveUpdate` is documented as equal to a resync frame.

### 7. test/support/web-pages.ts: no regressions
`renderSettings` now wraps the app in a `QueryClientProvider` with `createQueryClient({retry:false})`. The `bodyOf` change picks the first call to that URL that has a body. The page, component and settings suites (205 tests) and `test/support` pass. Other callers that make a GET and POST on one URL now get the POST body instead of `null`, which is what they wanted.

### 8. design.md amendment: accurate and minimal
Two table rows (admin list, board list), both dated and tagged. They match the code (shape, open definition, 403/404, no-store). §16.9 still says "invite link creation" only; it could say "create and list open invite links" (optional).

## Findings

### MEDIUM

**M1. Users-tab list Revoke drops keyboard focus.** `src/web/features/settings/UsersTab.tsx:296-309` (`revokeListed`) and `src/web/features/settings/OpenInviteList.tsx:41` (`disabled={busy}`).
Scenario: an Admin tabs to "Revoke User invite 1 of 2" and presses Enter. `busy` turns true and the button becomes `disabled`, which in a real browser drops focus to `body`; on success the row is then removed, so the element that had focus no longer exists and there is no step that moves it. Focus ends on `body` and a keyboard or screen-reader user starts again from the top of the page. The same file already established the opposite convention (`aria-disabled={busy || undefined}` on every action button, with a test "keeps the trigger focusable while a request runs, so focus can return to it"), and the Members tab moves focus to Create after a revoke.
Fix: in `OpenInviteList` use `aria-disabled={busy || undefined}` and ignore the click while busy (`revokeListed` already returns when `busy`); in `revokeListed` after the refreshed list, focus the "Create invite link" button (give it a ref) or the "Open invites" heading with `tabIndex={-1}`; add a test asserting focus after revoking. For the board tab use the same `aria-disabled` approach in `OpenInviteList` (it is shared), which also fixes L4.

### LOW

**L1. List queries have no LIMIT.** `src/server/auth/board-invites.ts:~150` and `src/server/auth/invites.ts:~137`. An Owner can create invites without bound; the response and the DOM grow with it while `nextCursor` stays `null`. Fix: `LIMIT 200` (cheap) and say so in the decision note, or keep unbounded and record why.

**L2. Users tab list is stale after deactivation or demotion.** `UsersTab.tsx` `patch` (~line 215-235). `updateUser` calls `consumeLinks`, which revokes the target's open invites (`auth/users.ts:252`), but the open-invite list is not invalidated, so the revoked invites keep showing until a reload; a click on Revoke then gets 409 and refreshes. Fix: call `refreshInvites()` in `patch`'s success path when `changes.isActive === false` or `changes.role === 'user'`.

**L3. Missing server tests for three "open" edge cases.** `test/integration/invite-list.int.test.ts`. Add: archived board gives `items: []`; a deactivated creator's invite is absent; an invite with `expires_at` equal to the request time is absent (fixture clock). The condition is shared with join, so the risk is low.

**L4. Board-list failure path loses focus too.** `OpenInviteList.tsx:41`/`BoardInvites.tsx:~170`. When Revoke fails (for example the 403 for a non-creator Owner) the button stays but was disabled during the request, so focus is on `body` when the message appears. Fixed by the M1 change.

**L5. A failed background refetch hides a valid list.** `BoardInvites.tsx:~232` and `UsersTab.tsx:~357` test `query.isError` before `query.data`. After a revoke, if the refetch fails, the whole list is replaced by the Retry notice though TanStack still holds the previous items. Fix: show the notice above the list and render `data` when present (`query.isError && query.data === undefined` for the full replacement).

## Acceptance lines

1. Board list route, shape, gating, no-store, registry and walk: met.
2. Admin list route, Users tab list with Revoke: met (focus defect M1).
3. Members tab lists server invites, revoke refreshes, non-creator sees the reason: met.
4. Integration and web tests: met (edge-case gaps in L3).
5. Carry-over (ConfirmDialog busy, BusyConfirmDialog removed, pushLiveUpdate doc, column.archive notice): met.
