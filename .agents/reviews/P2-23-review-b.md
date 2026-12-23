# P2-23 review, round 2 (reviewer a)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 5 LOW remaining.

## Test results
- `npm test -- src/web`, run twice: 27 suites, 558 tests, all pass both times.
- `npx eslint src/web`: clean. `npx prettier --check src/web`: clean. `npm run typecheck`: clean. `npm run build`: succeeds.
- One probe test (copy of ItemDrawer.test.tsx plus one case) was run and deleted; no probe file is left.

## Round-1 claims checked against code and tests
- **M1 fixed.** `itemApi.ts:~171` only raises `versionRef` when `value.itemId === itemId`. Item commands (`item.update`, `assign`, `toggleCriterion`, `archive`, `unarchive`) return `itemId`; comment commands return `commentId`, so they are ignored. Test "M1" (`ItemDrawer.test.tsx:784`) covers a comment edit returning version 9 followed by a title save with version 4.
- **M2 fixed.** `FieldEditor` keeps `error.current` and computes their value per render. `show()` turns the assignee id into a name in "Your version" and in the stale hint (`ItemFields.tsx` `show={nameOf}`). Parent: their key and title come from the re-read item. `adopted` makes a blur after "Use theirs" send nothing; every save requires a dirty draft. Tests at lines 808-900 cover assignee, parent and a points "Use mine".
- **L1:** `add` and `saveEdit` now return early while `commands.busy` (`CriteriaList.tsx`).
- **L2:** `useCloseItem` has a `closing` ref reset on `location.key`; `requestClose` has its own guard. Tests: "goes back exactly one step even when Close runs twice", "falls back to the Board when the item URL was the first entry".
- **L3:** partly. Close and Escape blur the focused field and wait for tracked saves; a failure or conflict in that field keeps the drawer open (tested). See LOW-1 and LOW-2 for the holes.
- **L4:** Backlog Restore reads the item detail first and shows `RestoreChildrenDialog` when `childCount > 0`; a failed read restores the item alone. See LOW-5.
- **L5:** history uses readable event text (`EVENT_TEXT`) and Undo labels (`Undo: <text> by <who>`).
- **L6:** the edit input is focused by an effect on `[editing]`; the Preview toggle has a fixed label plus `aria-pressed`, the textarea stays mounted (hidden), and moving to the toggle does not save; `LiveRegions` is rendered inside the dialog.
- **L7:** new tests for `useCloseItem`, the first-entry fallback, the page behind staying mounted, a non-title "Use mine", and M1.

## Specific questions
- **Can the drawer get stuck open?** Not in the cases asked. A Viewer or an unchanged field has no tracked saves, so `drain` resolves true. A failed or conflicting save resets `closing`, and a second Escape or Close closes (no tracked save is left once the field is not focused). The network down gives an `err` Result from `api.post`, not a throw. An Escape with the Archive dialog open only cancels the inner dialog (`cancel` does not bubble). One rejection path exists, LOW-2.
- **Closing twice, losing an error?** Two quick Escapes call `onClose` once (tested). A visible error can be lost: LOW-1.
- **Duplicate LiveRegions.** The outer copy and the in-dialog copy read the same `TextContext`, so they hold identical text. A modal dialog makes the outer copy inert, so assistive tech reads only one. With no drawer open there is one copy, so Board and Backlog announcements are unchanged (the Board, Backlog and live suites pass). Minor: LOW-3.
- **M2 pending.** "Use theirs" is `aria-disabled` while their parent key is unresolved. If the re-read fails, or their parent changed again, it stays inert, but "Use mine" still works and the conflict does not block anything else: LOW-4.
- **L4 read.** It does not go through `exclusive` and the row is not busy during the read: LOW-5.
- **Regressions.** None found in Board, Backlog or live; their suites pass.

## Remaining findings (all LOW)
1. **Close guard only covers the focused field** (`ItemDrawer.tsx` flush, `FieldEditor.tsx` `save`). The failure or conflict is tracked only when the blur happens during the close. Confirmed with a probe: a title save that fails with "Too long", then Tab, then click Close, calls `onClose` and drops the text with its error. Same for a conflict group on a field that is no longer focused. Fix: keep a per-field "unsaved" flag (dirty with an error or conflict) in `commands` and have `drain` return false once.
2. **`requestClose` can stick on a rejection** (`ItemDrawer.tsx` `requestClose`). If a tracked promise rejects, `drain` rejects, the async function throws and `closing.current` stays true, so the drawer cannot close. Use try/finally to reset it.
3. **LiveRegions copy** (`Announcer.tsx`, `ItemDrawer.tsx`). A `role="alert"` region mounted with a stale `alertText` may be announced again when the drawer opens, and the nested archive and restore dialogs make the drawer's copy inert too.
4. **Pending parent label** (`ItemFields.tsx` parent `theirs`). It reads "another item (loading its key)" for as long as the item's parent differs from their parent. It never resolves if the re-read failed or the parent changed again. Show "another item" without "loading" after the re-read settles.
5. **Backlog Restore detail read** (`BacklogPage.tsx` `onArchive`). It runs outside `exclusive` and without marking the row busy, so a double click starts two reads, and the dialog's `item.version` can be stale (the result is then a version-conflict notice, not data loss).
   Also minor: `useCloseItem` leaves `closing` set if `navigate(-1)` is a no-op (history length 1 with restored state).
