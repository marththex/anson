# P2-22 review (reviewer a): sprint planning UI

Scope: src/web/features/backlog/**, src/web/pages/BacklogPage.tsx, appended global.css rules, `.agents/notes/P2-22-decisions.md`. The P2-25 files (settings, boards, wizard, invite, auth) are ignored.

## Verdict: APPROVE. 0 HIGH, 0 MEDIUM, 13 LOW.

## Test and tool results

| Command | Result |
|---|---|
| `npm test -- src/web/features/backlog src/web/features/board src/web/features/live` (run 1) | 7 suites, 141 tests, all pass |
| same (run 2) | 7 suites, 141 tests, all pass. No `console.*`, `act(...)` or React warnings in the output of either run. |
| `npx eslint src/web/features/backlog src/web/pages/BacklogPage.tsx` | clean |
| `npx prettier --check ...` | clean |
| `npm run typecheck` | one error, in a P2-25 file: `src/web/features/settings/settingsTestKit.tsx(188,22): Cannot find name 'jest'`. It stops the `&&` chain after the web config. I ran `tsc -p tsconfig.test.json --noEmit` on its own: clean. The web config reports only that P2-25 error. |
| `npm run build` | passes (server tsc and Vite) |

## Acceptance criteria

| Criterion | Status |
|---|---|
| Panel with per-person days off and focus inputs, available days, capacity days, team total; goal editable until completion and shown on Board | Met. `PlanningPanel.tsx` shows all of it from `GET sprints/:id`. `sprintCommand` invalidates the `view` key, so the Board's goal line (`BoardPage.tsx:353`) refreshes. |
| Native dialogs for create, start (empty needs explicit confirm) and complete (per-item carry-over, default next sprint), with focus trap and Escape | Met through `ModalDialog`: `showModal`, `data-autofocus`, focus returned to the opener, `cancel` handled. |
| Tests: displayed capacity arithmetic, carry-over payload, overlapping-date errors | Met, with the caveat in L4. |
| Carry-over: capacity in the sprint section header | Met: `SprintSection.tsx:215-220`, from `detail.capacity.team.capacityDays`. It is not shown on the Backlog section (tested). |
| Carry-over: focus goes to Search after Clear filters | Met: `FilterBar.tsx` effect on `reset`, with a test. |

## Check results

### 1. Commands against the server

- **sprint.create.** Sends only the filled fields, with `startDate` required. Matches `sprintCreateInput`. The server fills the name and end date.
- **sprint.update.** Sends changed fields plus `expectedVersion` (`PlanningPanel.tsx:329-348`). Field names match `sprintUpdateInput`. A goal cleared to `''` is a valid change.
- **sprint.setCapacity** (`PlanningPanel.tsx:221-226`). `{sprintId,userId,daysOff,focusFactor}` has no version, as the server defines it. `capacityProblem` uses the same bounds:
  - days off from 0 to the sprint's working days, in half-day steps;
  - focus from 0.1 to 1;
  - the same "two decimals" formula, `Math.round(f*1000)/10` is an integer.
- **sprint.start** (`StartSprintDialog.tsx:39-43`). `{sprintId, expectedVersion, allowEmpty:true}` only when the server's projection is empty.
- **sprint.complete** (`CompleteSprintDialog.tsx:169-177`). `defaultCarryOver` is `next_sprint` or `backlog`. `carryOver[{itemId,to}]` has `to` as `next_sprint`, `backlog` or a sprint uuid. Entries are sent only where the choice differs from the default. This matches `sprintCompleteInput` and `sprint-lifecycle.ts`.
- **Errors in plain language** (`problemText`):
  - overlap: "The dates overlap another sprint. Start date overlaps a planned or active sprint.";
  - 90-day cap: the server message plus the field text;
  - years 2000 to 2999: "Invalid input. Start date year must be 2000 to 2999.";
  - `version_conflict`: its own text, and the lists refresh;
  - `invalid_state`: the server's plain message ("Another sprint is already active.", "A completed sprint can only change its notes.");
  - `forbidden` and `not_found`: mapped.

  Small wording problems are in L8.
- **Client bounds.** The shared constants (`FOCUS_FACTOR_*`, `SPRINT_MIN_YEAR`, `SPRINT_MAX_YEAR`) are imported, not copied. Dates are not checked on the client except for an empty value; the server answers with a field error. That is acceptable.

### 2. Numbers

- Nothing is recomputed on the client. The panel shows the server's `capacity.members[].availableDays` and `capacityDays` and `capacity.team`. The Start dialog shows `commitments.itemCount` and `commitments.points`, which are the server's projection (`isCommitted`: neither Parking Lot nor Done). The Complete dialog's "Done so far" is `totals.completed`.
- **Unfinished set.** `items.filter(statusGroup !== 'done' && !archived)` equals the server's `items.filter(group !== 'done')` over unarchived items (`sprint-lifecycle.ts`):
  - Parking Lot items are listed and carried, as on the server.
  - Archived items are not in `detail.items` (`queries.ts:877` filters them), and `loadSprintItems` also skips them.
  - Items already Done before the start stay in the sprint, as on the server.
  - An explicit carry-over entry for a Done item is not sent. The server would accept it and ignore it.
- **Start dialog.** It excludes Parking Lot and Done items and says so in a hint.
- The only mismatch is the wording in L11.

### 3. Requests

- Each planned or active section issues one `GET sprints/:id`, which runs four SQL reads on the server. The backlog section's query is disabled. For the usual one to three open sprints this is acceptable.
- **Amplification.** The detail key sits under `queryKeys.sprints(key)`, and `streamEvents.ts:43-50` invalidates that prefix for every `item.*` event. So every rank, move or archive refetches all open sprint details as well as the item lists (L3). It is bounded and coalesced by `flushMs`, so it is not a storm.
- **Stale responses.** Queries are keyed per board and sprint id, and TanStack Query aborts the superseded fetch through the signal that `getJson` passes. An old response cannot overwrite a newer one.

### 4. Dialogs

- **Focus.** Start returns focus to the opener (or, if the opener is gone, to the sprint heading via `actions.focus`). Create returns focus to the "Create sprint" button (tested).
- **Complete.** The section unmounts when the open list refetches, so the opener is disconnected. The page-level `focus('heading:none')` then moves focus to the Backlog heading. SprintSection's effect runs before the page effect that clears the request, so the order is right.
- **Errors and busy.** Errors show in an always-present `role="alert"` inside the dialog and the dialog stays open. A `busy` guard prevents a double submit. The dialog closes on success.
- **Unmounted updates.** Every `.then` is guarded by `mounted.current`, and the page-level `say` and `focus` still run. No warnings in two test runs. React 18 and later no longer emits that warning anyway.
- **Escape while busy.** See L1.

### 5. Draft reset during render

- The pattern (`const [seen,setSeen]`, set during render when the key changes) is the documented React way and passes the hooks lint.
- It is correct for refetches that return the same values, which is the common case: a stream refetch of unchanged data does not touch the draft.
- The draft is lost only when the same sprint's name, goal or dates (or the same person's capacity) change on the server while the user is typing. That is a concurrent edit by another user or Anson. No server data is lost, but the typed text is silently dropped. See L2: low severity, cheap to narrow.

### 6. Role gating

- Design 16.5 and the permission matrix give `sprint.*` (create, update, start, complete, setCapacity) to Member and above. `canEdit = role !== 'viewer'` is the same rule.
- Viewers get read-only text in the panel, with no inputs, Save, Start, Complete or Create sprint button. There is a test.
- Start is disabled, with a visible hint, while another sprint is active. The server's `invalid_state` still shows if it races.

### 7. Accessibility

- **Capacity table.** It has a caption, `th scope="col"` headers and `th scope="row"` person names. Inputs are labelled "Days off for Dana" and "Focus factor for Dana". The Save button has the name "Save capacity for Dana", which contains its visible text. There is a `tfoot` team-total row.
- **Headings.** h2 for the section, h3 for the panel, h4 for Capacity, and h2 inside each dialog.
- **Error text and fields.** See L5.
- **Dialog list.** See L7.

### 8. Code style

- Named exports only, no `any`, no snapshots, and tests mock `fetch` at the boundary.
- No effects without cleanup: the `mounted` refs reset on unmount, and the FilterBar focus effect needs none.
- Decisions are recorded in `.agents/notes/P2-22-decisions.md`.

## Findings

All are LOW. None blocks approval.

**L1. Escape and Cancel stay live while a command is in flight.** `ModalDialog.tsx:49-52` closes on Escape regardless of state, and the Cancel buttons are not disabled while busy (`StartSprintDialog.tsx:96`, `CompleteSprintDialog.tsx:254-261`, `CreateSprintDialog.tsx:389`).
- Scenario: on a slow network the user presses Escape after clicking Start, the dialog unmounts, and the command then fails. `mounted.current` is false, so the error is dropped. Nothing says the sprint did not start.
- On success the page-level notice still appears. In `CreateSprintDialog.tsx:317-327` even the success message is skipped.
- Fix: disable Cancel and ignore Escape while busy (an optional `busy` prop on `ModalDialog`), or on failure after unmount call a page-level error notice instead of staying silent.

**L2. Drafts are reset as a whole by one key.** `PlanningPanel.tsx:309-317` and `192-198`.
- Scenario: a person edits the name while a teammate or Anson changes the goal. The key changes and the typed name is replaced without notice. A `version_conflict` on save has the same effect: the text is discarded rather than kept.
- Fix: compare one key per field (`seenName`, `seenGoal`, ...) so only the changed field is replaced, and show the existing "was changed by someone else" text when a dirty field is replaced.
- Also: a stored goal with edge whitespace (set through the API) makes `goal.trim() !== detail.goal` true on open, so Save is enabled with no user change (`PlanningPanel.tsx:331`). Compare untrimmed, or trim the original too.

**L3. Request amplification.**
- `streamEvents.ts:43-50` invalidates `sprints` on every `item.*` event, so every rank or move refetches every open sprint's detail, which contains all its items.
- `useBacklogCommands.ts:230-248` makes `sprintCommand` refresh items, sprints and view even for `sprint.setCapacity`, which changes no items. The stream frame then repeats it. A capacity save with three open sprints is about 9 requests twice.
- Fix: for `sprint.setCapacity`, invalidate only `sprints`. Or give the detail query a `staleTime` of a few seconds, or key it outside `sprints` and invalidate it only on `sprint.*` frames.

**L4. The capacity test is not tied to the domain function.** Acceptance asks that the displayed arithmetic "matches the shared domain function".
- `PlanningPanel.test.tsx:capacityOf` rebuilds the formula inline, so the fixture and the display agree by construction.
- `memberCapacity` and `teamCapacityTotal` live in `src/server/domain/rules.ts`, and ESLint forbids web code from importing `**/server/**`, so a web test cannot import them.
- The golden values used (18 available days, 11.4 capacity days, 8 and 6.4 for the first person) equal the golden case in `rules.test.ts:386`, which is acceptable.
- Better: add an integration or contract test under `test/` that asserts `GET sprints/:id` capacity equals `memberCapacity` and `teamCapacityTotal`. Otherwise note in the decisions file that the golden numbers are shared with `rules.test.ts`.

**L5. Error text is not tied to its field.** `PlanningPanel.tsx:282` and `368`, `CreateSprintDialog.tsx:333`, and both dialogs.
- The message is a `role="alert"` element with no `aria-describedby` or `aria-invalid` on the offending inputs. The text names the field ("Start date overlaps ..."), so the error is understandable, but it is not programmatically associated.
- Fix: set `aria-invalid` and `aria-describedby` on the days-off and focus inputs, and on the date inputs when `problem` is set.

**L6. Enter does not save a capacity row.** `PlanningPanel.tsx:239-286`. The two inputs sit in separate `<td>` cells, outside the per-row `<form>`, so Enter in a field does nothing. The row still works by Tab to Save.
- Fix: give the form an id and set `form={id}` on the inputs. Alternatively use one `<form>` per row through `display: contents`, or an `onKeyDown` handler for Enter.

**L7. The scrollable `.dialog-list` is not keyboard focusable.** `global.css:445-449` uses `max-height: 14rem; overflow-y: auto`, and the Start dialog's list has no focusable children.
- With many committed items, axe reports `scrollable-region-focusable` (serious), and keyboard users cannot scroll the list.
- Fix: add `tabIndex={0}` and a role or label to the Start list when it overflows, or drop the max height.

**L8. Raw identifiers in server text.** `problemText` appends field messages unchanged.
- "End date must be on or after startDate." and "... within 90 days of startDate." show an API name.
- A race into the empty-sprint rule shows the message "Set allowEmpty to start anyway."
- When only the end date changed and overlaps, the field is labelled "Start date", because the server path is `startDate`.
- Fix: map known messages in `sprintDetail.ts`, or hide the field details for the date errors and use the server's sentence.

**L9. Focus can be lost after Complete under a Sprint filter.** `CompleteSprintDialog.tsx:185` asks for `heading:none`, but with `?sprint=active` the Backlog section is not rendered (`BacklogPage.tsx:128-131`).
- The request is then cleared by the page effect (`BacklogPage.tsx:89-91`) and focus falls to the body.
- Fix: fall back to the page `h1` (give it `tabIndex={-1}`) when no section claims the request.

**L10. Test gaps.**
- No test covers focus after Start or Complete (sprint heading, Backlog heading).
- No test covers Escape on the Start or Complete dialogs.
- No test covers the double-submit guard.
- No test covers a `sprint.update` version conflict, or that the Board's goal line refreshes after a save.
- Add them; none is needed for correctness today.

**L11. Done counts read inconsistently.** `CompleteSprintDialog.tsx:150-153` and `201-202`. "Done so far: N items" uses the server's `totals.completed`, which excludes items that were already Done before the start. "Done items stay in the sprint (M now)" counts every Done-group item, so M can exceed N with no explanation.
- Fix: say "N counted as completed; M items in a Done column stay in the sprint".

**L12. Duplication.**
- `plural` exists in `SprintSection.tsx:55-57` and in `sprintDetail.ts:128`.
- The `mounted` ref and effect are copied five times (both panel components, three dialogs). A `useMounted()` hook would cover them.
- `DATE_MIN` and `DATE_MAX` are exported from `CreateSprintDialog` and imported by `PlanningPanel`. Move them to `sprintDetail.ts`.

**L13. "Next sprint" is unnamed.** The server resolves it to the planned sprint with the earliest start date and then the lowest number. The dialog lists planned sprints in number order and never says which one "Next sprint" is. Show the name next to the option (`planned[0]` by start date), or sort the planned choices by start date.

---

# Round 2 (reviewer a)

## Verdict: NOT APPROVED. 0 HIGH, 1 MEDIUM, 0 LOW. The round-1 section above is superseded.

All 13 round-1 findings are fixed in code, and nothing else regressed. One new MEDIUM comes from the L2 fix (`useServerDraft`).

## Test and tool results

| Command | Result |
|---|---|
| `npm test -- src/web/features/backlog src/web/features/board src/web/features/live src/web/components`, run 1 | 9 suites, 174 tests, all pass |
| same, run 2 | 9 suites, 174 tests, all pass. No console, `act` or React warnings. |
| `npx jest --selectProjects unit --testPathPatterns capacity-contract` | 1 suite, 3 tests, pass |
| `npx eslint src/web/features/backlog src/web/features/live src/web/components src/web/pages/BacklogPage.tsx test` | clean |
| `npx prettier --check` on the same paths | clean |
| `npm run build` | passes |
| `tsc -p tsconfig.web.json --noEmit` and `tsc -p tsconfig.test.json --noEmit` | both clean (the P2-25 error from round 1 is gone) |

## New finding

**M1 (MEDIUM). `useServerDraft` compares text, so a capacity value the server normalizes shows a false "Changed by someone else" hint and leaves Save enabled.** `useServerDraft.ts:27-38`; used by `CapacityRow` in `PlanningPanel.tsx:86-87`.

- Scenario: the server holds focus 0.8 for a person. The user types `1.0`, a natural way to enter 100%, and clicks Save. The command succeeds, the refetch returns `focusFactor: 1`, and the panel computes `String(1)`, which is `"1"`.
- `typed.trim()` is `"1.0"`. It is not equal to the old base `"0.8"` and not equal to the new server value `"1"`, so the draft is not reset.
- Result:
  - `stale` is true, so "Changed by someone else. Latest: 1" appears after the user's own successful save.
  - `dirty` is true, so Save stays enabled.
  - Saving again is a server no-op, so nothing clears the state, and the message stays until the person retypes.
- The same happens for `2.0`, `0.50` or `0.80` as days off or focus.
- The tests do not catch it: the capacity save test types `3.5`, which round-trips unchanged.
- This is new. The round-1 code reset the whole row from the server's numbers after every refetch.
- Fix, either one:
  - give `useServerDraft` an optional `same(a, b)` comparator and pass a numeric one (`Number(a) === Number(b)`) for the two capacity fields, used for `dirty`, `stale` and the reset check;
  - or after a successful save call `setValue(String(Number(value)))`.
- Add a test that types `1.0` into Focus factor, saves, and expects no hint and a disabled Save.

## Round-1 fixes, checked against the code

| Finding | Result |
|---|---|
| L1, busy | `ModalDialog` gets `busy` (default `false`), read through a ref that is updated in an effect, and Escape then does nothing. Callers that omit it behave exactly as before; `ConfirmDialog` is untouched. Cancel is disabled while busy in Start and Complete, and Create has the same guard. A failure that arrives after the dialog unmounted goes to `actions.fail`, which shows an error notice with a Dismiss button. A test covers Escape and Cancel while Start is running, and that exactly one POST is made. |
| L2, drafts | One draft per field. A field the person has not changed follows the server. A changed field keeps the person's text and shows "Changed by someone else. Latest: ...", wired to the input through `aria-describedby`. Comparison is on trimmed text, so a stored goal with edge whitespace no longer enables Save (tested). The render-time `setState` is conditional and settles in one pass. The numeric-text flaw is M1 above. |
| L3, narrower invalidation | `item.created, moved, archived, unarchived, sprintSet, updated` still refresh the sprint reads; `ranked, assigned, linked, unlinked, criterionToggled` no longer do. Those are all the `item.*` event types the server writes (`grep` of `src/server`). Everything that can change a sprint's membership, totals, points, Done state or commitments is on the list. Archiving a column moves items through `item.moved`, and `columnUpdate` cannot change a status group, so no case is missed. Undo events use the `undo.*` prefix and refresh the whole board, and every `sprint.*` frame still refreshes the sprint reads. `sprint.setCapacity` now invalidates only the `sprints` prefix. The stream frame still refreshes `members` and the rest. `streamEvents.test.ts` covers both lists. |
| L4, contract test | `test/capacity-contract.test.ts` imports `memberCapacity` and `teamCapacityTotal` from `src/server/domain/rules.js` and checks three golden cases, including half-day and clamped days off. It runs in the `unit` project (`testMatch` has `test/**`, and only `/test/integration/` is ignored). The ESLint boundary that bans `**/server/**` applies only to `src/web/**`, so `test/` may import the server. The web test imports the same JSON, so the UI numbers and the domain function share one source. |
| L5, aria | `aria-invalid` and `aria-describedby` (pointing at the error element and any stale hint) on the capacity, name, goal and date fields. An overlap marks both dates. Tests cover this. |
| L6, Enter | Inputs use `form={id}`, and the row form has `noValidate`. A test saves with Enter. |
| L7 | `tabIndex={0}` on the Start list, with a justified `eslint-disable`. The Complete list holds selects, so it is already reachable. |
| L8, wording | `plainWords` rewrites `startDate`, `endDate` and `allowEmpty`. The empty-sprint case has its own sentence. An overlap shows only the server's sentence, so it no longer blames the start date. |
| L9 | The page falls back to the `h1` (`tabIndex={-1}`) when no section took a heading request and focus is on the body. SprintSection's effect runs first, so the normal path is unchanged. A test covers it. |
| L10 | New tests cover focus after Start and Complete, Escape on both, double submit, a version conflict, the view refresh and the `aria` attributes. |
| L11 | New text: "N items (X points) counted as completed. M in a Done column stay in the sprint, including any finished before the sprint started." |
| L12 | `plural` has one copy, `useMounted` is shared, and `DATE_MIN` and `DATE_MAX` moved to `sprintDetail.ts`. |
| L13 | The page sorts the other planned sprints by start date and then number, as the server does, and the dialog labels the option "Next sprint (name)" or "Next sprint (a new sprint)". A test covers it. |

---

# Round 3 (reviewer a)

## Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 0 LOW. M1 is fixed.

## Test and tool results

| Command | Result |
|---|---|
| `npm test -- src/web/features/backlog src/web/features/board src/web/features/live src/web/components`, runs 1 and 2 | 9 suites, 176 tests, all pass both times, with no warnings |
| `npx eslint src/web/features/backlog src/web/features/live src/web/components src/web/pages/BacklogPage.tsx test` | clean |
| `npx prettier --check` on the same paths | clean |
| `npm run build` | passes |

## M1 fix

- `useServerDraft(server, same = sameText)` uses the comparator for `dirty`, `stale` and the adopt check (`useServerDraft.ts:42-50`).
- `sameNumber` is true when both strings are non-empty, finite and numerically equal, so `1.0` equals `1` and `0.50` equals `0.5`. An empty string or text that is not a number never counts as equal.
- `CapacityRow` passes `sameNumber` for days off and focus (`PlanningPanel.tsx:86-87`). The text fields keep the trimmed comparison.

## The new tests fail without the fix

- I removed `sameNumber` from those two lines as a probe and ran `-t normalises`. Result: 2 failed.
- I then restored the file from a copy. The md5 matches the original (`d7362588...`).
- With the fix: the two cases, "Days off typed as 1.0" and "Focus factor typed as 0.50", pass. Each settles after the save with no "Changed by someone else" hint and a disabled Save.

## The adopt rule cannot hide a genuine remote change

The draft adopts a new server value only if the typed text equals the old base or equals the new server value.

- **Typed text equals the old base (`1.0` against base `1`).** The person has changed nothing, since `dirty` is false. Following the server loses nothing. A remote change from 1 to 2 is adopted, which is the same as for any untouched field.
- **Typed text equals the new server value.** The person's text and the remote value are the same number, so there is nothing to show. This also covers an own save.
- **Your example.** The user types `1.0`, the server holds 1, and someone else sets 1 again. The server value does not change, so nothing happens. If the user's base was 0.8, they typed `1.0`, and someone else sets 1 before they save, the typed value equals the remote one. Adopting it hides no difference, and Save disables because nothing is left to save.
- **A different typed value.** If the typed text equals neither the base nor the new server value, the text is kept and `stale` shows the latest. A remote change to a value that differs from what the person typed is always shown.
- **Edge.** The person edits a field and then types it back to the original value while a remote change arrives. That counts as unchanged and adopts the remote value. This is acceptable and the same as in the text comparison.
