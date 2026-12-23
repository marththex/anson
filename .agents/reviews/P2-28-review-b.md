# P2-28 review, round 2 (reviewer a, re-review)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW.

## Commands run

| Command | Result |
|---|---|
| `npx jest test/integration/invite-list test/integration/isolation` | 2 suites, 23 tests passed |
| `npm test -- src/web/features/settings src/web/components` | 7 suites, 108 tests passed |
| `npx eslint src/server test src/web/features/settings src/web/components src/web/pages` | clean |
| `npx prettier --check` on the same paths and `docs/design.md` | clean |
| `npm run typecheck` | clean |

## Round-1 findings

- **M1 (Users-tab Revoke focus): fixed.** `OpenInviteList.tsx:44-49`: the button has `aria-disabled={busy || undefined}` and the click handler returns while busy, so it keeps focus. `UsersTab.tsx:310-311`: `revokeListed` awaits the list refresh and then focuses the "Create invite link" button (ref on the submit button, line 354), after success or failure. When the component unmounted or the list went forbidden, `run` returns early or the ref is null, so there is no stray focus call. Tests (`UsersTab.test.tsx` ~240-258) check `not.toBeDisabled()`, that the row is gone, that focus is on Create, and the same after a 409 failure.
- **L4 (Members-tab failure focus): fixed.** `BoardInvites.tsx` sets `focusCreate.current = true` on a list-revoke failure too; the effect on `[busy, invites]` focuses Create once `busy` is false. Tests at `MembersTab.test.tsx:263,276,288` cover success and failure. A failure inside the link dialog leaves focus in the dialog, which is correct.
- **L1 (no limit): fixed.** `OPEN_INVITE_LIMIT = 200` (`auth/invites.ts:111`) is used by both queries after the `ORDER BY` (`board-invites.ts:161`, `invites.ts:142`). The value is a code constant, not user input, so interpolating it is safe. The decision note says that `nextCursor` stays null and the oldest links beyond 200 are hidden. See L-a for a test gap.
- **L2 (stale list after deactivate or demote): fixed.** `UsersTab.tsx:193` calls `refreshInvites()` when `changes.isActive === false || changes.role === 'user'`; the test "refreshes the list after a user is deactivated" shows the row go away.
- **L3 (missing edge tests): fixed.** `invite-list.int.test.ts:204-243`: deactivated creator (restored in `finally`), expiry boundary at `expires_at - 1ms` (listed) and `expires_at` (not listed) through `listOpenBoardInvites` with an injected `now`, archived board gives 200 and `items: []` after `board.archive`. I ran them.
- **L5 (failed refetch hides the list): fixed.** Both tabs show Retry only for `isError && data === undefined`; "keeps showing the list when a refresh fails" exists for both tabs.
- **Docs.** Design 16.9 now mentions both lists; the decisions note has a "Review round 1" sub-bullet that matches the code. Accurate and short.

No regression found in the changed code: the busy guards are intact (`revoke` and `revokeListed` return when busy), the create path and dialog revoke are unchanged, token handling is unchanged (the list queries still select no token or hash).

## Remaining findings

**L-a (LOW).** No test fixes the 200 cap: nothing inserts more than 200 open invites or asserts that the list is cut to the newest 200. Fix: seed 201 rows with `generate_series` and assert 200 items, newest first.

**L-b (LOW, pre-existing).** `BoardInvites.tsx:~228`: the "Create invite link" button is `disabled={busy}`, so a keyboard user who presses it loses focus during the request, which is what the Users tab avoids with `aria-disabled`. It is not part of this change; use `aria-disabled` there too when convenient.
