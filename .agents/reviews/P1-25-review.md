# P1-25 review, round 2 (after fix round 1)

Verdict: approved. HIGH 0, MEDIUM 0, LOW 4.

## Verification run

- `npx jest --selectProjects web`: 9 suites, 114 tests pass (was 107).
- `npx eslint src/web test/support/web-pages.ts`: clean. `npx prettier --check src/web test/support`: clean.
- `npx tsc -p tsconfig.web.json --noEmit`: clean. `npm run build:web`: builds.
- `npx tsc -p tsconfig.test.json --noEmit`: three errors, all in `src/server/api/auth.ts` (10, 188, 193: unused `lockUsers`, wrong `lockUsers` argument count). That file is P1-21 server work in progress by another agent and is out of scope for P1-25. No errors in P1-25 files.
- Real Chromium 151 (the built `dist/web` served with mocked `/api` routes through Playwright, scratch scripts deleted afterwards):
  - Create invite (request in flight, button now `aria-disabled`): the dialog opens with focus on the link input. Tab cycles Copy, Revoke, Close, then leaves the page to the browser chrome (BODY) and returns to the input, which is the native modal behavior. Escape closes the dialog and focus returns to "Create invite link".
  - Reset link for Bob: after Close, focus is on "Create reset link for Bob".
  - Rename Bob: the dialog opens focused on the name field, and Escape returns focus to "Rename Bob".

## Previous findings

- M1 fixed. `RenameDialog.tsx` PATCHes only `{displayName}` (matches the server's strict body). It checks the name client-side (empty or over 200), maps 422 onto the field, and shows 404, 403 and other errors inside the dialog. An unchanged name closes with no request. The row updates, and the session is re-read when the renamed user is oneself. Tests cover the client check, success and the server 422.
- M2 fixed. The triggers (create invite, reset link, rename, role select, deactivate) use `aria-disabled` plus a `busy` guard, so focus stays on the opener (confirmed in Chromium above). The test asserts `aria-disabled` and not `disabled`.
- M3 fixed. The copy result (`role="alert"` or `role="status"`) and `error` render inside `InviteLinkDialog`. `UsersTab` hides the page-level `problem` while a link dialog is open and passes it as `error`. Tests cover a failed revoke and the copy result inside the dialog.
- M4 fixed. A successful PATCH on the actor's own row that makes them a user or inactive calls `refresh()`. Tests cover the Users tab disappearing after self-demotion and the sign-out after self-deactivation.
- L1 fixed (`reloadKey` reloads the sessions list after a password change). L2 fixed (`required` with `min`/`max`, native validation). L3 fixed. L6 fixed (`aria-labelledby` on the table).
- L4 (test gaps) and L5 (focus after a revoked session row disappears) were skipped, as stated. They stay LOW.

## Remaining LOW findings

L1. (was L4) Test gaps remain: revoking the current session (signs out), a failed or 404 session revoke, Escape on the link dialog, reset-link errors, the `(you)` marker and a stale-response race. A real Tab and Escape check belongs in the Playwright suite (I confirmed the behavior by hand above).

L2. (was L5) src/web/features/settings/AccountTab.tsx around lines 319-336: after a non-current session is revoked and its row disappears, focus falls to the body. Move focus to the Sessions heading (`tabIndex={-1}`) after a successful revoke.

L3. docs/decisions.md: the original P1-25 entry still says "Admins cannot edit display names in the Users tab". The fix-round entry does not say it supersedes that sentence. Add "(supersedes the last sentence of the P1-25 entry above)" to the fix-round entry.

L4. src/web/features/settings/AccountTab.tsx:158 and 267: the Profile and Password submit buttons still use `disabled={busy}`, so focus drops to the body in a real browser while a request runs and after success. Use `aria-disabled` plus the existing `busy` guard, as in `UsersTab`. Also in `RenameDialog.tsx:60-63`, a 401 shows the generic "Could not save the name" instead of refreshing the session as `UsersTab.run` does.
