# P2-24 review A: create-board form and wizard steps 3 and 4

Reviewer: a. Verdict: **not approved** (0 HIGH, 1 MEDIUM, 9 LOW).

## Commands run
- `npm test -- src/web/features/boards src/web/features/wizard src/web/pages src/web/app`, twice: 10 suites, 125 tests, all pass both times (the wizard has no folder-level test file; `SetupWizard.test.tsx` and `BoardCreatePages.test.tsx` cover it).
- `npx eslint src/web/features/boards src/web/features/wizard src/web/pages src/web/app`: clean.
- `npm run typecheck`: clean (server, web and test configs; no backlog errors at this moment).
- `npm run build`: passes (only the usual 500 kB chunk warning).
- Not run, as instructed: `npm run verify`, DB tests, the browser. The UI was not looked at in a browser, so the CSS findings come from reading `global.css`.

## Acceptance
| Line | Result |
|---|---|
| Form fields, defaults, `key_taken` | Met. See "Form against the server". |
| Steps 1, 3, 4, resume, invite links shown once, ends on `/b/:key/board` | Met (Setup.tsx 116-124, Wizard.tsx, tests). |
| Same form at `/`, in the switcher, in the wizard | Met (`CreateFirstBoard`, `NewBoardPage`, `StepBoard`). |
| Tests: validation, resume, invite creation, focus | Met for form-error focus, step-heading focus, resume and invite. No test for focus in the columns editor (see M1). |

## Findings

### MEDIUM

**M1. The columns editor loses keyboard focus on Remove and on a move that ends at a boundary; nothing is announced.**
`src/web/features/boards/CreateBoardForm.tsx:132-140` (moveColumn), `:410-437` (buttons).
- Scenario: a keyboard user presses "Remove column 3". The focused button is unmounted, so focus falls to `<body>` and the next Tab starts from the top of the page. Pressing "Move column 2 up" lands the column at index 0, where its Move up button becomes `disabled` (`:413`), so focus drops the same way. A move that does not reach a boundary re-orders keyed `<li>`s, which can also blur the moved button, and its `aria-label` changes because the labels use the index. No live announcement says where the column went. The `announce` helper is already available in the component.
- The review brief asked that move and remove keep focus. No code or test does this (the focus tests cover only error focus and step headings).
- Fix:
  - Keep refs for the three buttons per column id.
  - After a move, focus the same button on the moved column. If it is now disabled, focus its sibling (Move down at the top, Move up at the bottom).
  - After a remove, focus the next column's Remove button, else the previous one, else "Add column".
  - Call `announce('Column Review moved to position 2 of 4')` and `announce('Column Review removed')`.
  - Add a test for each: `expect(button).toHaveFocus()` after each action.

### LOW

**L1. "Create board" is enabled again during the board-list refresh.** `CreateBoardForm.tsx:156-159`. `setBusy(false)` runs before `await queryClient.invalidateQueries(...)`, which waits for the refetch of `/api/boards`. For that window the form looks idle after success. A second click or Enter sends a second `board.create` with the same key and shows a `key_taken` error on a board that was just created, while the first call still calls `onCreated`. Fix: call `setBusy(false)` only on failure, and leave it true on success (the form is about to be replaced), or move it after `onCreated`.

**L2. Resume picks the wrong board, or creates a second one, in edge cases.** `src/web/pages/Setup.tsx:107-124`.
- "First non-archived board" is the first by `ORDER BY lower(b.name), b.key` (`src/server/commands/context.ts:139`), so alphabetical, not the first created. If the admin made another board before returning to `/setup`, step 4 may invite people to that board. Fix: use the oldest board the admin owns. `GET /api/boards` has no `createdAt`, so either choose the board the admin owns that has the fewest members, or save the key with wizard progress (not available in the schema), or accept and document it. Documenting is enough for Phase 2.
- If step 3 is not marked done but a board exists, the wizard shows step 3 again with the form. This happens when the `PUT /api/setup/wizard` after creation failed (the decision file calls this non-fatal) and the person reloads, or when the first board was made at `/` (`CreateFirstBoard` does not touch wizard progress). The person can then make a second board. Fix: at step `board` with an existing board, show step 4 and save `board` as done.
- If `GET /api/boards` fails (`boards.ok === false`), the step is treated as "no board": a finished wizard shows "Setup complete" instead of going to the board, and step 4 falls back to step 3. Fix: treat a failed read as the `error` phase with a Retry button.

**L3. Skip for now can be pressed while a board is being created.** `src/web/features/wizard/StepBoard.tsx:21-24`, `Wizard.tsx:68-74`. `skipping` is the wizard's `saving`, which is false while the form's own POST is in flight. Skip then saves `skipped: ['board','invite']`; when the board POST returns, `advance` is already running (`saving`) and returns early. Result: a board exists, the wizard says it was skipped. Fix: let the form report `busy` (an `onBusyChange` prop) and disable Skip with it.

**L4. Revoke has no busy guard.** `src/web/features/wizard/StepInvite.tsx:281-295`. A double click sends two revokes. The second `begin()` makes the first response stale, so the first result is ignored, the second returns 404, and "Could not revoke the invite" shows although the invite is revoked and the `created` list still lists it. Fix: a `revoking` flag that disables the button and returns early.

**L5. Accessible names of the move and remove buttons do not contain their visible text.** `CreateBoardForm.tsx:415,423,433`. Visible "Move up" with `aria-label="Move column 1 up"` fails WCAG 2.5.3 (Label in Name) for speech users who say "click Move up". Fix: make the visible text the full phrase, or use a visually hidden suffix (`Move up<span class="sr-only"> column 1</span>`).

**L6. New classes have no styles.** `create-board-form`, `column-editor`, `column-actions`, `check-label`, `form-actions` are not in `src/web/styles/global.css` (`wizard-progress` was already unstyled). The page works but the columns editor is a long run of stacked controls and the checkboxes sit on separate lines. Not seen in a browser. Fix: a few rules (grid for each column's three fields, flex for `column-actions`).

**L7. `NewBoardPage` Cancel uses `navigate(-1)`.** `src/web/features/boards/BoardCreatePages.tsx:36`. After opening `/boards/new` directly, in a new tab, or after a reload, Cancel leaves the app. Fix: navigate to `/` when `window.history.state?.idx === 0` (React Router sets `idx`), else `-1`.

**L8. Missing tests.** There is none for: focus in the columns editor (M1); the double-submit guard (L1); a stale resume response (the effect uses an `AbortController`, which is right, but nothing asserts it); a `rate_limited` invite error; and revoke failure. `StepInvite` has no test file of its own (it is covered in `SetupWizard.test.tsx`).

**L9. Weak typing of server data.** `Wizard.tsx:14-16` casts server `string[]` to `WizardStep[]` without checking. The server schema keeps these valid, so no bug; a `.filter` against `WIZARD_STEPS` would make the cast honest.

## Checks, with evidence

### 1. Form against the server: matches
Compared `src/shared/commands/boards.ts` (`boardCreateInput`) with `boardForm.ts` `validateDraft`/`toInput`.
- Name: trimmed, 1 to 100 (the input has `maxLength=100`, UTF-16 units like Zod). Key: `BOARD_KEY_PATTERN` imported from shared. Time zone: must be in the offered list.
- Working days: at least one, sent sorted, 1 to 7 and unique by construction. Sprint length: `SPRINT_LENGTHS` imported, default 14. Start day 1 to 7, default Monday.
- Columns: 2 to 20; name 1 to 60; WIP 1 to 999 or empty (regex `^\d{1,3}$` and >= 1); at least one `todo` and one `done`; all five status groups offered. There is no unique-name rule on the server, and the client adds none.
- Autonomy: `AUTONOMY_MODES` (autopilot default, supervised). Defaults come from `DEFAULT_BOARD_COLUMNS` and `DEFAULT_BOARD_SETTINGS`; a test pins the full request body.
- The client is not stricter than the server anywhere. It is looser only where the server checks control characters and blank text, and those server errors map back to the field.
- Server errors: `key_taken` goes to the key field with its own message (test `shows the key_taken message on the key field`). `validation_failed` paths (`columns.N.wipLimit|statusGroup|name`, top-level names) map to fields through `serverProblems`; unknown paths give a general message. `rate_limited`, `forbidden` and others give a general message. The server's `timezone` error path (`checkTimezoneInDb`, `board.ts:84`) lands on the zone select (test covers it).

### 2. Time zones: sound
`timeZoneList()` is `UTC` plus `Intl.supportedValuesOf('timeZone')` minus `DENIED_TIMEZONES` (imported from shared, so they cannot drift), with a 15-zone fallback.
- It cannot offer anything the server's pattern rejects, since canonical names pass `isValidTimezone`. A browser with a newer tz database than the server's Node or PostgreSQL (for example a zone added in the latest release) could offer a name the database check rejects. The server error then shows on the Time zone field, as the form is built to do.
- It hides link names (`US/Eastern`) and the `Etc/GMT+N` family, which the server accepts. That is fine for a picker.
- The default is the browser zone if listed, else UTC.

### 3. Wizard and setup security and flow
- `GET /api/setup/wizard` and `PUT /api/setup/wizard` are admin only (`src/server/api/setup.ts:181-215`; non-admin gets 403 `forbidden`, anonymous also fails the `isAdmin` check). `Setup.tsx` also sends non-admins and anonymous users to `/login` before any wizard call (`:96-99`), and handles a 403 the same way. The board and invite steps render only inside `Wizard`, which `Setup` mounts only for an admin. So a non-admin or anonymous user cannot reach them. The `PUT` body is `{done, skipped}` with `admin` always included, as `wizardInputSchema` requires.
- Step 2 and step 5 omission: `SHIPPED_STEPS = ['admin','board','invite']`. Correct for Phase 2 (REQ-ACC-09#1). The progress list does not number them 3 and 4; it says "Step 2 of 3 / 3 of 3". That is consistent with hiding the other steps. The server's own `step` stays `model` after the board and invite steps; the client ignores it, so no conflict. This will need care in Phase 3.
- "Skip for now" (board step) is an addition. REQ-ACC-09 does not forbid it and design 16.2 says `/` offers "Create your first board" later, so it is acceptable. It marks `board` and `invite` skipped, and Setup complete shows with a "Create a board" link. Design §2.6 should mention it (already part of the P2-27 carry-over).
- Resume: see L2. The key lookup comes from `GET /api/boards` because progress holds no key.

### 4. Invite step: sound
- `POST /api/boards/:key/invites` through the shared `api` client, which sends `X-CSRF-Token` on POST (checked in `client.ts:55`; the wizard test asserts the header on the PUT). Revoke posts `/invites/:id/revoke` the same way, with no body, so no empty-JSON-body problem.
- The link lives only in `StepInvite` state (`shown`). It is not in a query cache (no TanStack call touches it), `localStorage`, the URL, or the page text after Close; the test asserts `document.body.textContent` does not contain the token. The page keeps only role, expiry and id.
- Roles come from `BOARD_ROLES` (owner, member, viewer). The server accepts all three (`board-invites.ts:12`) and only requires the caller to be an Owner or Admin, so offering Owner is right. The default is Member.
- Revoke works from the dialog and removes the entry from the list (tested). After the dialog is closed the invite cannot be revoked from the wizard; revoking later belongs to the members settings. L4 covers the double click.

### 5. Accessibility
- Every input has a `<label for>`, a hint and an error linked by `aria-describedby`, and `aria-invalid` when in error. An `ErrorSummary` shows at the top and focus moves to the first invalid field (tests assert focus on name, key, Monday checkbox, the "Add column" button and the WIP input).
- Working days, columns and autonomy are `<fieldset>`s with `<legend>`s. Sprint length, start day, zone and role are labelled selects.
- Columns editor: see M1 (focus) and L5 (names).

### 6. React rules
- Effects: the `Setup` resume effect aborts on cleanup and ignores stale results (`stale()`); `StepHeading`'s focus effect has no leak; the form and wizard use `useLatest` (it invalidates on unmount) for post-await state updates.
- Double submit: pending requests are blocked (`busy`, disabled button, `if (busy) return`); see L1 for the window after success. Wizard `advance` is guarded by `saving`.
- Named exports, no `any`, no snapshots. Tests mock `fetch` at the boundary only.

### 7. Regressions
- `BoardSwitcher`: the "New board" link and the empty-state link point at `/boards/new`; `Shell.test.tsx` and `App.test.tsx` pass.
- Router: `/boards/new` added; `/` with no board renders `CreateFirstBoard` (App and Shell tests assert the heading). After creating at `/`, the board-list refresh makes `Home` redirect to `/b/KEY` and `onCreated` then pushes `/b/KEY/board`; both orders end on the board.
- `SetupComplete`: now reached only when board and invite are skipped or no board exists; it gains a "Create a board" link; the Account settings and Users links remain.
- The existing `Setup.test.tsx` tests were changed to the new flow (admin creation now lands on the board step); that is expected, not a regression. They still check that nothing is stored client-side and that the CSRF token is refreshed.

### 8. E2E impact
`e2e/setup-wizard.spec.ts:73` waits for the "Setup complete" heading right after admin creation, then goes to Account settings. That now fails: the page shows "Create the first board". Carried to P2-27 (its acceptance already lists this, with the right labels: Board name, Board key, Create board, Create invite link, Finish setup, Skip and finish; the wizard ends on `/b/:key/board`). The spec's `Skip for now` path (board skipped) still shows "Setup complete", so the spec can keep covering Account settings through that path. No other e2e file touches these screens.

---

# Round 2

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW).

## Commands run
- `npm test -- src/web/features/boards src/web/features/wizard src/web/pages src/web/app`, twice: 10 suites, 138 tests, all pass both times (8.1 s and 8.3 s; round 1 took 4.5 s).
- `npx eslint` on the four folders: clean.
- `npm run typecheck`: clean. `npm run build`: passes.

## Round-1 findings, checked against the code
- **M1 (fixed).** `CreateBoardForm.tsx` keeps button refs per column id and an effect on `draft.columns` that applies a `pendingFocus`.
  - Move: it focuses the same button, or the sibling when the pressed one is now disabled (up at the top goes to down, and the reverse).
  - Remove: it tries the next column's Remove, then the previous, then "Add column".
  - Both actions call `announce(...)`.
  - The new tests assert `toHaveFocus()` for each case (move, boundary sibling, remove to next, previous and Add column) and the announcement text.
  - The ref callbacks are new functions each render, so React detaches and re-attaches them every commit. The map is correct after commit and the effect runs after the refs are set.
- **L1 (fixed).** `busy` is cleared only on failure (`:~196`). On success it stays true until the caller navigates. A test sends `{Enter}{Enter}`, then another Enter after success, and expects one POST. A caller that never unmounts the form would leave it disabled; all three callers (wizard, `/`, `/boards/new`) leave the page.
- **L2a (fixed).** `wizardBoard.ts` stores `{userId, key}` in `sessionStorage` under `anson.wizardBoard`. `readWizardBoard` returns the key only for the same user. `pickWizardBoard` uses the saved key if still open, else the only or first open board. Tests cover "board made in step 3, not first by name" and the fallback.
- **L2b (fixed).** `Setup.tsx`: at step `board` with a board present it saves `board` as done through `PUT /api/setup/wizard` (with the abort signal), uses the server's answer or the local list if the save fails, and shows step 4. Tested.
- **L2c (fixed).** A failed `GET /api/boards` goes to the `error` phase, which already has "Try again" (`Setup.tsx:191`). Tested.
- **L3 (fixed).** `CreateBoardForm` reports `busy` through `onBusyChange` (kept in a ref, no stale closure); `StepBoard` disables Skip while `creating || skipping`. Tested.
- **L4 (fixed).** `revoking` guard in `StepInvite`; it is reset on failure, and a double click sends one revoke. Tested, with the failure message.
- **L5 (fixed).** Labels are "Move up: To Do", "Move down: ...", "Remove: ...". Each contains its visible text, so WCAG 2.5.3 holds. An unnamed column falls back to "Column N".
- **L6 (fixed).** `global.css` now styles `create-board-form`, `column-editor`, `column-actions`, `check-label` and `form-actions`. Read only; not seen in a browser.
- **L7 (fixed).** Cancel goes to `/` when `location.key === 'default'`, else back. Tested.
- **L8 (fixed).** New tests: focus in the columns editor, double submit, board-made-in-step-3, fallback board, step 3 saved from an existing board, list failure, unmount during resume, rate-limited invites, revoke failure and double revoke, Skip disabled while creating.
- **L9 (fixed).** `knownSteps()` filters server lists against `WIZARD_STEPS`; used in `Setup.tsx` and `Wizard.tsx`.

## Specific questions
- **Announcer tests (4 s real waits).** Not flaky today, but slow and tight. `findByText(..., {timeout: 4000})` waits for the real 2 s coalescing timer (`Announcer.tsx`, `COALESCE_MS`), twice, which is the whole 4 s increase in suite time. Jest's default timeout is 5 s per test, so the test with `userEvent` clicks plus a 2 s wait has about 3 s of headroom; a loaded CI machine could still hit it. Fake timers are the right approach: `jest.useFakeTimers()`, `userEvent.setup({ advanceTimers: jest.advanceTimersByTime })`, then `act(() => jest.advanceTimersByTime(2000))` before `getByText`. LOW-1; not blocking.
- **`sessionStorage` key.** It holds only `{userId, key}`: a user id and a board key, no token, link, password or CSRF value. The read is wrapped in try/catch and checks the shape and the user id. It is per tab and goes away when the tab closes. It is never cleared at sign-out or when the wizard ends, so a stale entry stays until the tab closes; it is harmless because it is checked against the user and the board list. LOW-2 (optional: clear it in `onFinished`). The Phase 1 test that asserts no storage use after the admin step still passes, since nothing is written until a board exists.
- **`prettier --write` over `src/web/features`.** Judged harmless. `git diff -w --stat` and `git diff -U0` on `src/web/features/board` and `src/web/features/live` show only functional edits (the WIP count props in `Column.tsx`, `queryKeys.wip` and `streamEvents.ts` WIP and `pages` handling, `useMoveItem.ts`, `BoardPage.test.tsx`). All removed lines are replaced by code that differs in meaning, with no whitespace-only hunks that I can see. The backlog folder is untracked, so it cannot be diffed; its files are being written now (modification times within the last minutes). I did not review their content.

## Regressions looked for
- `Setup.tsx`: the new `PUT` runs inside the resume effect only when the board step is unsaved and a board exists; it uses the abort signal and the stale check, and the effect still runs only while the phase is `loading`, so it cannot loop. `userId` was added to the effect dependencies; a change in user id re-runs it only while loading.
- `Wizard.tsx`: reads `useAuth` for the user id, writes the key after each advance, and still guards `advance` with `saving`.
- Round-1 behaviours (CSRF, link shown once, admin-only, key mapping, `key_taken`) are unchanged.

## Remaining LOW
1. The announcement tests use real timers (about 4 s extra). Use fake timers.
2. The `sessionStorage` entry is not cleared when the wizard finishes or at sign-out. Harmless; clear it in `onFinished` if you want tidiness.
