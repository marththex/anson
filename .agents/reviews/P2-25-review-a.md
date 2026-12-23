# P2-25 review A: Settings tabs (board, members, columns editor, archive)

Reviewer: a. Scope: uncommitted P2-25 files (see task). `src/web/features/backlog/**` and `BacklogPage.tsx` ignored (P2-22).

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 13 LOW.

## Command results

| Check | Result |
| --- | --- |
| `npm test -- src/web` (run 1) | 24 suites, 455 tests passed |
| `npm test -- src/web` (run 2) | 24 suites, 455 tests passed (same) |
| `npx jest src/web/features/settings src/web/pages/InviteAccept` | 93 tests passed |
| `npx eslint src/web` | clean |
| `npx prettier --check src/web` | all files formatted |
| `npm run typecheck` | first run failed on `src/web/pages/BacklogPage.tsx(96,11)` TS2741 (P2-22, in progress). Re-run of `tsc -p tsconfig.web.json` and `tsconfig.test.json` afterwards: clean. Nothing in P2-25 files |
| `npm run build` | passes. `grep settingsTestKit|FakeEventSource|userEvent dist/web` finds nothing: the test kit does not ship |

## Findings

### MEDIUM

**M1. The archive-column dialog works on a frozen copy of the column, so a live update makes the archive impossible until the dialog is reopened.**
`src/web/features/settings/ColumnsEditor.tsx:147` (`archiving` state holds the `ColumnInfo` object captured at click, line 455-458), `:310-316` (`archive()` sends `column.version` from that copy), `:521-536` (dialog gets the copy), `:95` (`useState(initial)`).
Scenario: Owner A opens "Archive Review?". Owner B renames Review, changes its WIP limit, or reorders a neighbour (a rebalance bumps every column version). The live update refreshes `columns`, but the dialog still holds the old `version`. A confirms: `column.archive` returns `version_conflict`; the dialog says "This column was changed by someone else. The latest values are shown." Nothing in the dialog changed, and every retry sends the same stale version and fails the same way. The only way out is Cancel and reopen. The dialog title also still shows the old name.
Related: `target` (`useState(initial)`) is never reconciled with `others`. If the chosen move-to column is archived elsewhere, the `<select>` shows the first option while state holds the dead id; Confirm then sends the dead id (`validation_failed` on a column with cards, see L3).
Fix: keep `archivingId` in state and derive the column from the live `columns` on every render (version, name). If the column is gone, close the dialog and say so on the page. Derive the selected target as `others.some(o => o.id === target) ? target : defaultTarget(...)`. Add a test: open the dialog, change the column version in the kit, confirm, expect `expectedVersion` to be the new version (or the dialog to close with a message).

### LOW

**L1. Missing hint that changes apply to future sprints only (REQ-BRD-06#1).** `BoardTab.tsx:256-358` (working days, sprint length, start day have no note). Add a hint under the form, e.g. "Changes apply to sprints you plan later; running sprints keep their dates."

**L2. Dialogs ignore the new `busy` prop of `ModalDialog`.** `ColumnsEditor.tsx:97` (ArchiveColumnDialog), `MembersTab.tsx:228` / `ConfirmDialog` (`busy` only disables the confirm button, not Escape). Escape during an in-flight `column.archive` or `member.remove` closes the dialog and the failure message goes to state nobody sees. Fix: pass `busy={busy}` to `ModalDialog` (ConfirmDialog does not forward it; add it).

**L3. Generic validation message reused for every column command.** `ColumnsEditor.tsx:226`: any `validation_failed` shows "Check the column name and WIP limit.", including for `column.archive` (stale `moveItemsTo`) and `column.reorder`. Show the server message (`error.message`) or a per-action text for those two.

**L4. WIP errors are not tied to the WIP input; Enter does not save.** `ColumnsEditor.tsx:395-422`: `aria-invalid` and `aria-describedby` are only on the name input, so a WIP error is announced by `role="alert"` but not linked to its field. The name and WIP inputs are not in a form, so Enter in them does nothing. Also `Focus` has an unused `{kind:'name'}` branch (`:31`, `:186-189`). Fix: wrap each row in a form (submit = Save), set `aria-invalid` per field, and drop the dead branch.

**L5. Self-demotion has no confirm and loses focus.** `MembersTab.tsx:78-97`: an Owner can change their own role to Member in one click; the tab turns read-only and the select (focused) unmounts, so focus falls to the page. Ask for confirmation when `member.userId === userId` and move focus to the table (as `remove` does with `listRef`).

**L6. Test kit does not check inputs against the shared schemas.** `settingsTestKit.tsx:125-182`. It is an HTTP-boundary fake (good: it sits behind `fetch`, and `override` injects server failures), and I checked every posted shape by hand against `src/shared/commands/boards.ts` and `src/server/commands/{board,columns,members}.ts`: they match (see "Server contract" below). But `apply()` accepts any body, so a wrong field name would still pass unless a test asserts the body. Cheap guard: `boardUpdateInput.safeParse(...)`, `columnUpdateInput`, `columnReorderInput`, `columnArchiveInput`, `columnCreateInput`, `memberSetRoleInput`, `memberRemoveInput` in `apply()` and return a 422 on failure. The kit does keep behaviour simple (no business rules such as last-owner or To Do/Done checks; those come from `override` with the real error codes), so tests cannot pass because the kit copied a server rule wrongly. The file also counts toward the global coverage denominator (`collectCoverageFrom` has no exclusion); same as `streamFakes.ts`, so only a note.

**L7. No test for the live-update-while-editing rule.** `BoardTab.tsx:140-143` (adopt the new board only while the draft is clean) and `ColumnsEditor.tsx:250-259` (edits keyed by column id with their own base version) are correct on reading, but nothing exercises them. Add: edit the name, bump `kit.board.version`/rename through a stream frame (`FakeEventSource`), expect the draft to stay, and that saving gives the conflict banner with the old `expectedVersion`.

**L8. `loadLatest` reads `latest.current`, which is set by an effect.** `BoardTab.tsx:133-136,148-155`. After `await refetchQueries`, React may not have re-rendered yet, so `latest.current` can hold the old board. It heals itself: the draft equals the base, so the render-time adoption on line 140 applies the new version one render later. No fix needed; note only.

**L9. `check-label` is only styled inside `.create-board-form`.** `global.css:407` vs `BoardTab.tsx:290` (form class is `auth-form settings-board-form`). The working-day checkboxes lose the spacing the create form has. Add `.settings-board-form .check-label` to the rule.

**L10. Revoke buttons can share a name.** `BoardInvites.tsx:214`: two invites with the same role and expiry date both read "Revoke Viewer invite expiring 1/2/2030". Add an index ("invite 2 of 3") or the creation time.

**L11. Dead-link text says "Ask an admin".** `InviteAccept.tsx:220`. For a board invite the right person is the board Owner. Use the board preview when known, or the neutral "Ask the person who sent it for a new link."

**L12. Navigation between the two Settings pages.** `BoardSettings.tsx` links to `/settings/account` and `/settings/users`, but `pages/Settings.tsx` (unchanged) has no link back to board settings, and both pages call their nav "Settings sections". Models and Voice are not listed (decision file: no screens yet; tasks P3-31 and P7-05). Acceptable now; record a carry-over for P3-31/P7-05 and consider a "Board settings" link in `Settings.tsx`.

**L13. Commit coupling.** `global.css` appended block mixes P2-22 rules (`.planning-panel`, `.dialog-list`) with P2-25 rules (`.settings-facts`, `.settings-danger`, `.column-add`). `ModalDialog.tsx` (new `busy` prop) and `streamEvents.ts` are P2-22 changes now in the tree. P2-22 and P2-25 must be committed together (or the CSS split) per the README lesson. `.kiro/workflows/README.md` is also modified.

## Requested checks

### 1. Server contract (all match)
- `board.update`: `{expectedVersion, name?, timezone?, workingDays?, sprintLengthDays?, sprintStartDow?}` sends only changed fields, `workingDays` sorted unique 1..7, version = the base the form started from (`BoardTab.tsx:169-181`). Matches `boardUpdateInput` (strict; at least one change; the submit button is disabled while nothing changed, so the "at least one change" refusal cannot happen).
- `board.archive` / `board.restore`: `{expectedVersion}`; restore is `requiresAdmin` with `allowsArchivedBoard` (`src/server/commands/board.ts`, `permissions.ts`), so only an instance Admin may restore; the UI shows Restore only to Admins (`canRestore = isAdmin`) and tells other Owners that only an Admin can. Every other command on an archived board returns `invalid_state`; the UI makes everything read-only when `board.archived`.
- `column.create` `{name, statusGroup, wipLimit?, position}` (position = `columns.length` appends; server clamps), `column.update` `{columnId, expectedVersion, name?, wipLimit?|null}`, `column.reorder` `{columnId, expectedVersion, position}` where position is the final index among active columns (`to = index + by`; verified against `columnReorder`: `index = min(position, others.length)`), `column.archive` `{columnId, expectedVersion, moveItemsTo}`. On an empty column the server accepts `moveItemsTo` (load finds the column; `validateColumnArchive` only checks the target when `itemCount > 0`), so always sending it is safe. A column that is not found or archived is `not_found`.
- `member.setRole` / `member.remove`: `{userId, role}` / `{userId}`; both `minRole: owner`; Anson is refused with `invalid_state` (UI shows no controls for `kind: 'anson'`); last Owner gives `last_owner` 409, shown as "A board needs at least one Owner. Make someone else an Owner first."
- Errors: `last_owner`, `version_conflict`, `forbidden`, `invalid_state` (server message), `rate_limited` (retry wording), `not_found`, `unauthenticated` all map to plain text in `boardCommand.ts` / `MembersTab.tsx` / `ArchiveBoard.tsx`. Board-level `version_conflict` gives "Load latest settings". Gaps: L3 (generic validation text).
- Board invite create/revoke: `POST /api/boards/:key/invites {role, expiresInDays?}` → 201 `{invite:{id, boardRole, expiresAt}, link}`; `POST .../invites/:id/revoke`. Matches `src/server/api/board-invites.ts`. Role list includes `owner` (the server's `BoardRole` allows it).

### 2. Invite listing gap: NOT required, no server task needed for P2-25
- Design 5.2 route table (`docs/design.md:543-556`) has only create (`POST /api/boards/:key/invites`), revoke and join for board invites, and `POST /api/admin/invites` plus revoke for instance invites. No list route.
- Requirements: REQ-ACC-05#2 "shown once", #5 "can revoke an open invite"; REQ-UI-09 and design 16.9 list only "invite link creation" for the Members tab. P1-20 and P1-25 decisions (`docs/decisions.md` lines 184, 192) already accepted "no endpoint lists invites; revoke id exists only in the create response" for admin invites. The P2-25 acceptance says "create and revoke board invites in the Members tab", which the session list plus the dialog's Revoke satisfies.
- `grep "FROM invites" src/server`: no list query exists (only token-hash lookup and the revoke row lock).
- Limit that remains: after a reload an Owner cannot revoke a link made earlier. That is a product gap, not an acceptance failure. If wanted later (suggest Phase 2 polish or P3), add `GET /api/boards/:key/invites` (session; Owner of the board or Admin; non-members 404 like the other routes): `{items:[{id, boardRole, createdBy:{id, displayName}, createdAt, expiresAt}], nextCursor:null}`, open invites only (unused, unrevoked, unexpired, creator still allowed per `BOARD_INVITE_USABLE`), never the token or hash, `no-store`, entry in `api/registry.ts` as `mutates:false`. The web list would then replace the session list and can add `createdBy` to the Revoke label (see L10). Same for `GET /api/admin/invites` if the Users tab should get it.

### 3. InviteAccept
- Signed in + board invite: heading "Join {board}", role named, `POST /api/invites/:token/join` with no body, never `/accept` (test asserts both). After success: invalidates `boardsAll`, navigates to `/b/:key/board` with `replace`.
- Signed out: board name and role shown, a Sign in link, the account form posting `/accept`; no Join button (tested).
- 409 `invalid_state`: "already a member" matched on the server message (`invites.ts:224`), else "cannot be used with your account". 410 `gone` and 404 give the dead-link page (preview and join). 429 gives retry wording. 401 gives "Sign in, then open this link again".
- Token handling: kept in the route param and request path only; preview is `useState`, not the query cache; no storage, no logging; the join does not put it in any query key; navigation uses `replace`.
- Regression: instance (non-board) invite path unchanged (`board === null` falls through to the old form and text); `InviteAccept.test.tsx` passes.
- Waits for auth state before choosing Join vs form. `state.status === 'error'` for a board invite falls to the account form, same as signed-out; acceptable.

### 4. Role gating
- `useBoard().role` is the server's effective role (Admin = `owner`). Owner/Admin: forms and controls; Member/Viewer: read-only Board facts, read-only columns list, member table without select/Remove, no invite section; tests cover both roles for Board and Members. Archived: every write control disappears and the page says so; Restore only for Admins.
- A non-Owner cannot reach a write control through the UI, and the server rejects the same commands (`minRole: owner`).
- Removing yourself: separate warning text, leaves to `/` on success, `last_owner` shown on the page. Last Owner demotion/removal: server `last_owner`, UI text tested for both. Self-demotion confirm: L5.

### 5. Columns editor
- Focus: after move, focus stays on the pressed button, or the sibling when it becomes disabled; after archive it goes to the next column's Archive button, else the previous, else the add field; cancel returns to the opener (tested). Announcements: move, save, add, archive (with move-to column name) go through the Announcer; errors are `role="alert"` next to the row.
- Archive dialog: Cancel has first focus (`data-autofocus`), default target = same status group else first other column, Archive disabled at 2 columns, status group read-only.
- `expectedVersion`: per-row, taken from the column when the first edit began (`Edit.version`), so a stale draft conflicts instead of overwriting; the board form uses the board version of its base. Live update while editing does not clobber drafts (BoardTab adopts only while clean; column edits are keyed by id). Not tested: L7.
- Server reasons appear inside the dialog (`invalid_state` message, tested). Dialog is stale after a conflict: M1.

### 6. Carry-overs
- P2-24: `CreateBoardForm.test.tsx` uses `jest.useFakeTimers()` with `userEvent.setup({advanceTimers})` and `act(advanceTimersByTime(2100))`, restored in `afterEach`. `clearWizardBoard()` runs when the wizard reaches complete (`Wizard.tsx`) and in `SignOut` after the sign-out call succeeds; both tested.
- P2-07: InviteAccept uses `invite.board` and `/join`; Members tab creates and revokes board invites; tests cover each path.

### 7. Test kit
Reasonable HTTP boundary mock (fetch), not a re-implementation of server rules (see L6 for the one cheap hardening). Does not ship: imported only by `BoardTab.test.tsx` and `MembersTab.test.tsx`; the Vite bundle does not contain it.

### 8. `prettier --write` on all of src/web
No harm found: `prettier --check src/web` is clean, `eslint src/web` is clean, and `git diff --stat` lists only files explained by P2-22 or P2-25 (no formatting-only changes elsewhere; `git diff -w` stat equals `git diff` stat apart from the two P2-22 files noted in L13).

### 9. Code style
Named exports only; no `any` (lint); no snapshots; every async handler guards with `useLatest`; effects clean up (the live stream is untouched; no new timers or listeners); confirm dialogs return focus to their opener (tested for remove-member, archive-board, archive-column cancel). `settingsTestKit.tsx` is a helper in the production tree (precedent: `live/streamFakes.ts`).

---

# Round 2

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 3 LOW (new, all minor). Round-1 findings L8 and L13 were notes only.

## Commands
| Check | Result |
| --- | --- |
| `npm test -- src/web` x2 | 26 suites, 500 tests passed both times |
| `npx eslint src/web` | clean |
| `npx prettier --check src/web` | clean |
| `npm run typecheck` | clean (server, web, test configs) |
| `npm run build` | passes |

## Round-1 fixes, verified in code and tests
- **M1 fixed.** `ColumnsEditor.tsx` keeps `archivingId` and derives `archiving` from the live columns every render, so `archive()` sends the live `version` and name. `ArchiveColumnDialog` keeps only the user's `chosen` target; a chosen column that is no longer in `others` is dropped, the default is used and an alert says so. A column that disappears closes the dialog with a notice (render-time `setArchivingId`). Tests: new version after another Owner's change, retry after a conflict, stale move-to reset, column gone, archive-specific validation text.
- **L1** hints on sprint length and start day ("Applies to sprints you plan later; running sprints keep their dates"), tested. Working days have no hint of their own; the two hints cover the sprint fields. Fine.
- **L2** `BusyConfirmDialog` passes `busy` to `ModalDialog` (Escape ignored, Cancel disabled while running); used by ArchiveBoard, MembersTab remove and demote; `ArchiveColumnDialog` passes `busy` too. Tested.
- **L3** `run()` takes a per-command `validation` text (archive: "The column to move cards to is not valid. Choose another."). 
- **L4** each row is a `<form>`; Enter saves; `aria-invalid` and `aria-describedby` are per field (name vs WIP); the dead `name` focus branch is gone. Tested.
- **L5** self-demotion asks first (`BusyConfirmDialog`), focus goes to the member table afterwards.
- **L6** the kit validates each posted body with the shared Zod schema (`SCHEMAS`, 422 on mismatch) and uses UUID ids, so a wrong field name or non-UUID id fails tests.
- **L7** live-update tests exist for the board form and a column row (keeps unsaved edits and saves against the old version; adopts a live change when clean).
- **L9** `.settings-board-form .check-label` added. **L10** Revoke names carry "n of m". **L11** dead-link text is "Ask a board Owner for a new link." for board invites. **L12** `Settings.tsx` links to the last board's settings (`readLastBoard`), tested in `SettingsBoardLink.test.tsx`.
- Works with P2-22's `ModalDialog` `busy` prop; no conflict (defaults keep the old behaviour).

## Questions from the coordinator
- **Is `BusyConfirmDialog` a duplicate of `ConfirmDialog`? (LOW, R2-L1)** Yes, nearly: same markup; the only differences are that it forwards `busy` to `ModalDialog` and disables Cancel too. `ConfirmDialog`'s own `busy` prop still only disables the confirm button, which is the weaker behaviour round 1 flagged. Merge later: make `ConfirmDialog` forward `busy` to `ModalDialog` and disable Cancel, then delete `BusyConfirmDialog` and switch `AccountTab`/`UsersTab` over (they gain the same protection). Not a blocker.
- **Does `pushLiveUpdate` simulate a stream frame faithfully? (LOW, R2-L2)** It calls `client.invalidateQueries({queryKey:['board','ANS']})` inside `act`. That is what the stream hook does for a `resync` frame (`streamEvents.ts` maps resync to `boardAll`), so the data effect (view, members and columns refetch while the user is editing) is the right one to test. It does not go through `FakeEventSource`, the frame parser, the per-event key mapping, or the own-action suppression, which are covered by the live tests. Good enough for these tests; the name says "frame", so a comment saying "equivalent to a resync frame" would help.

## New LOW findings
- **R2-L1** duplicate dialog, see above.
- **R2-L2** helper fidelity, see above.
- **R2-L3** `ColumnsEditor.tsx` (`ownArchive` is set before `run()` and cleared after it): if `column.archive` fails with `not_found` because someone else archived that column, the refetch inside `run()` removes the column while `ownArchive` still matches, so the dialog closes without the notice and the failure text (set on the dialog) is never seen. Fix: clear `ownArchive` before the failure path's `invalidateQueries`, or set the notice from `archive()` when `not_found`.
