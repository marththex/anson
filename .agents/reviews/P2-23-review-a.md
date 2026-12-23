# P2-23 review A: item drawer

Verdict: NOT approved. 0 HIGH, 2 MEDIUM, 7 LOW.

## Test results (foreground, uncommitted tree)
- `npm test -- src/web/features/item src/web/features/backlog src/web/features/board src/web/features/live src/web/app`, run twice: 11 suites, 229 tests, all pass both times.
- `npx eslint` on the listed paths: clean.
- `npx prettier --check` on the listed paths: clean.
- `npm run typecheck`: clean.
- `npm run build`: succeeds (only the usual chunk-size warning).
- Probe tests (copy of ItemDrawer.test.tsx with extra cases, plus a `renderMarkdown` probe) were run and deleted; `git status` shows no probe file left.

## Findings

### M1 (MEDIUM): a comment command poisons the item version for every later write
`src/web/features/item/itemApi.ts:161-162`. `useItemCommands.run` takes `value.version` from the result of any command and keeps it with `Math.max` in `versionRef`. `comment.add` and `comment.edit` (`src/server/commands/comments.ts:118,168,230`) return the comment's version, not the item's. The ref never goes down, and the `currentVersion` effect only raises it.
- Scenario: a new item has version 1. Add a comment and edit it twice (comment version 3). Then edit the title. The client sends `expectedVersion: 3` and the server answers `version_conflict`.
- Confirmed with a probe: the mocked `comment.edit` returned `{commentId, version: 3}` on an item at version 1, and the next `item.update` posted `expectedVersion: 3`.
- Effect: the field shows a false "changed by someone else". Criteria add, edit, move and remove, links-adjacent edits, archive and every other write fail with "try again" and never succeed until the drawer is closed and reopened. There is no "Use mine" for criteria.
- Fix: only take the version from commands whose value is the item, i.e. `value.itemId === itemId` (item.update, assign, toggleCriterion, archive, unarchive), or drop the ref update and rely on the awaited re-read. Add a test where `comment.edit` returns a version above the item's, followed by an item edit.

### M2 (MEDIUM): the conflict choice shows or restores wrong values for assignee and parent
`src/web/features/item/FieldEditor.tsx:201,189,207` and `src/web/features/item/ItemFields.tsx:214`.
- Assignee: the field text is the user id. The conflict group prints `Your version: <uuid>`. The stale hint prints `Latest: <uuid>`. Only "Their version" is mapped to a name. The person cannot judge the choice. Fix: give `FieldEditor` a `show(text)` mapper, as `display` does for the read-only state, and use it in the conflict text and the stale hint.
- Parent: when the other person set a different parent (or changed it from one item to another), `theirs()` returns text `''` and label "another item", because the key is only known if it equals the stale `item.parent`. Confirmed with a probe: the conflict reads "Their version: another item" and "Use theirs" leaves the parent input as `""`. Once the item re-reads, the draft differs from the server, so the stale hint appears and the next blur sends `parentId: null`, clearing their parent. "Use theirs" should send nothing and take their value.
- Fix: for "Use theirs" drop the draft and follow the server value (the item is already re-read), or have the server's `current` carry the parent key. Resolve the key from a lookup by id.

### L1 (LOW): Add and Edit in the criteria list are not guarded while a command runs
`CriteriaList.tsx:103,117`. `move`, `remove` and `toggle` return early when `commands.busy`. `add` and `saveEdit` do not. The whole list is built from the rendered `items`, so a second criteria write queued behind the first can drop or revert it (reorder, then add before the re-read: the reorder is reverted). The server keeps ticks (omitted `done` keeps state), so no data is lost beyond the order or the earlier add. Fix: apply the same busy guard, or build the list inside `run`'s `build` from the latest item.

### L2 (LOW): Close can run `navigate(-1)` twice
`ItemRoute.tsx:69`. Double-clicking Close or a repeated Escape before the route changes goes back twice and can leave the app, or at least the Board. Fix: ignore a second call until the item route is gone (a ref flag reset on unmount).

### L3 (LOW): unsaved text is lost on Escape
`ItemDrawer.tsx` (`DrawerFrame` `onCancel`) with edit-on-blur fields. Escape unmounts the drawer without a blur, so typed but unsaved text in a field is dropped silently. Click on Close and Tab do save. Consider saving a dirty focused field before closing, or saying so in the hint.

### L4 (LOW): Backlog "Restore" never offers the children choice
`useBacklogCommands.ts` / `BacklogRow`. Restoring an archived parent from the Backlog restores only the item (decision note says rows have no child count). The drawer offers the choice, which meets the acceptance line. The Backlog could send the request and offer the choice from the item detail.

### L5 (LOW): history text is technical and a few details are missing
`History.tsx:137` shows `Trigger: <type>` without the ref link (design 16.6 says trigger link). Rows show the raw event type (`item.updated`) and the raw field name (`body`). The Undo button label is `Undo item.updated by Dana`. Plain labels ("changed description", "edited comment") would fit the "simple UI" principle.

### L6 (LOW): small keyboard and a11y rough edges
- `CriteriaList.tsx:154` `ref={(el) => el?.focus()}` is a new function every render, so any re-render while the edit input is shown moves focus back to it, even from its Save or Cancel buttons.
- `FieldEditor.tsx:180` the Preview toggle changes its label and also sets `aria-pressed`. Use one of the two. In preview mode the label points at a `div`, not a form control.
- Clicking Preview blurs the textarea and so saves the description first (acceptable, but unexpected).
- The Announcer live regions sit outside the modal drawer, which is inert, so stream announcements while the drawer is open may not be read.

### L7 (LOW): test gaps
No test covers closing through history (`useCloseItem`, the `location.key === 'default'` branch, the pasted URL falling back to the Board), nor that the page behind keeps its state across the navigation (the route test only checks that the Backlog renders). "Use mine" is tested for the title only. There is no test where a comment edit is followed by an item edit (would have caught M1).

## What was checked and found fine

1. XSS and Markdown. The only `dangerouslySetInnerHTML` in `src/web` is `components/Markdown.tsx:15`, fed by `renderMarkdown` (markdown-it `html:false`, images disabled, scheme allow-list, then DOMPurify with an allow-list). Descriptions (read-only and preview) and comments go through it. A probe of `javascript:`, entity-obfuscated and whitespace-prefixed `javascript:`, `data:`, `vbscript:`, raw `<a onclick>`, `<iframe>`, `<script>`, `<svg onload>` and images produced no anchors or elements for them, and the allowed links got `rel="noopener noreferrer nofollow"`. History diffs are React text inside `<ins>`/`<del>`/`<span>`; a probe with `<img onerror>`, `<script>` and object or array `before`/`after` values rendered escaped text and no elements. Server strings (messages, titles, link labels, reasons) are only rendered as text. The archive dialog reads only the count from the server message. No console logging.
2. Commands match `src/shared/commands/**` and the server: `item.update {itemId, expectedVersion, changes}` with one changed field (criteria sends `{id?, text}` and omits `done`, which keeps ticks); `item.assign` with `assigneeId` or null; `item.toggleCriterion {criterionId, done}`; `item.link {fromItemId, toItemId, type}` with "is blocked by" sending the other item as `from` (matches the server label for incoming); `item.unlink {linkId}`; `comment.add {itemId, body}`; `comment.edit` and `comment.archive` with the comment's own version; `item.archive`/`item.unarchive` with `archiveChildren: true` only after the choice; `undo.event {eventId}`. The child count in the dialog comes from the server's 409 message (`item-archive.ts:180`). Unarchive with children relies on the server's same-`command_id` rule (`undo-inverse.ts:467` uses the same marker), so only children archived together come back; `childCount` in the detail counts archived children too, so the Restore choice appears.
3. Conflicts. `item.update` and `item.assign` send only the changed field, so "Use mine" can overwrite only the field the person edited (even if a different field changed concurrently, in which case "their" value equals the old one). "Use theirs" sends nothing. The stale hint shows when the server value moves under unsaved text (but see M2 for assignee). Whole-list criteria writes have no "Use mine" and show "try again"; with M1 fixed that is sound.
4. Undo. The server has no concept of a primary event beyond the `undoable` flag and `viaParentId`/`childCount` (it lets any event be undone alone). "Lowest id of its commandId among loaded events" is the right rule for the item's own history, because an item history holds one event per command except undo commands. Events with `viaParentId` get a hint instead of a button, which is stricter than the server and matches the P2-09/P2-12 carry-over. `sprint.startReverted` and `sprint.completionReverted` are never offered, and carry-over `item.sprintSet` events are `undoable:false` on the server. An undone undo makes the original offerable again (`hasLiveUndo` matches the server). `undo_conflict` text comes from `fields` or `message`. Minor edge: if a command's primary event is on a page not loaded yet, a later event of the same command could show Undo (rare, items hold one event per command).
5. Routing. Board, Backlog and item routes share `ListPage`, so the page behind stays mounted under the drawer; the URL keeps the list's query string; a pasted item URL shows the Board; Close goes back one step only when a background exists and the entry is not the first (`location.key !== 'default'`), else it replaces to the Board, so an external arrival cannot be taken out of the app. In-drawer links use `replace` and keep the state. See L2 and L7.
6. Accessibility. Native modal dialog labelled by its heading, heading takes first focus, focus returns to the opener or to the link of the first item; labels on all fields; errors have `role="alert"` and `aria-describedby`; selects save on blur not on change; criteria use native checkboxes and labelled buttons with focus kept after reorder; "Load more history" is a button; Viewer and archived items get plain text and disabled checkboxes; archive dialogs reuse `ModalDialog` with Cancel focused first.
7. React rules. Effects return cleanups, async results check `useMounted`, TanStack Query handles stale responses, the command queue runs one at a time, named exports only, no `any`, no snapshots, fetch mocked at the boundary.
8. Regressions. Board and Backlog suites pass; card and row links now carry state and filters; the Backlog archive flow now shows the dialog instead of "use the item page". The nav highlight no longer matches while the drawer is open (items route), cosmetic.
