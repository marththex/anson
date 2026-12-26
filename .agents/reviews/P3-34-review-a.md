# P3-34 review A (round 1): Right panel: Needs you, What Anson did, undo, batch approval

Verdict: **not approved** (1 HIGH, 2 MEDIUM, 6 LOW).

## What I ran

- `npx playwright test --project=chromium e2e/board.spec.ts`: 6 passed (includes the new Home right-panel, 900 px tab list and axe in both schemes).
- `npm run verify`: exit 0 (lint, prettier, typecheck, 211 suites / 7036 tests pass, coverage 96.4 % lines, build).
- `npm test -- src/web/features/panel ...`: 165 passed.
- `npm run check:test-leftovers`: no leftovers. Every server I started (two throwaway e2e servers) was stopped by its own script.
- Throwaway probes (scratchpad `p334a-probe*.ts`, nothing in the repo) against a seeded e2e server with hand-inserted proposals: axe at 1400 px (cards, Choose fields, Edit, Reject modes, after an accept) and at 900 px (both tabs), light and dark: **0 violations**. Focus after an accept lands on the "Needs you" h2. A forged cursor and an `item.unarchive` proposal were probed (findings H1, M1).

## Findings

### HIGH

**H1. A pending `item.unarchive` proposal is always "stale" and can only be rejected.**
`src/server/commands/proposal-service.ts:241`: `stale: pendingOnItem && r.item_archived === true`. `item.unarchive` is `ansonAllowed` and is built to be a proposal (`item-archive.ts` comment: "an unarchive that asks ... is a proposal"); its `proposalTarget` is the archived item, so `item_id` is set and the item is, by definition, archived. Verified live: with an archived DEMO-1 and a pending `item.unarchive` proposal, `GET /proposals` answers `stale:true`, and the card reads "DEMO-1 was archived after this was proposed, so it can only be rejected." with only a Reject button (`ProposalCard.tsx` hides Accept, Choose fields, Edit, Overwrite on `stale`). A legitimate proposal type can therefore never be accepted from the panel, and its batch "Accept selected" is also pre-judged by the card text. The integration test only covers `item.update`.
Fix: stale means "archived since it was proposed", so exclude commands whose purpose is the archived state (`commandName !== 'item.unarchive'`, ideally a registry flag next to `proposalTarget`), or compare against `base_version`/the last `item.archived` event after `base_event_id`. Add an integration test (pending `item.unarchive` on an archived item is `stale:false`, and accepting it works) and a card test.

### MEDIUM

**M1. A forged or malformed cursor gives a 500, not the documented 422.**
`src/server/api/proposals.ts:31-34`: `at` only has to match `^[0-9][0-9:. +\-TZ]{9,40}$` and is then cast with `::timestamptz` in SQL. Verified: `at` = `9999999999`, `2026-13-45 99:99:99+00` and `1111111111111` all return `500 {"error":{"code":"internal"}}`; a real value returns 200. `decodeCursor`'s contract is "any flaw is `validation_failed` on `cursor`, never an exception", and the new test only forges a non-base64 string. Fix: validate the timestamp in `cursorShape` (strict regex for `YYYY-MM-DD HH:MM:SS(.ffffff)?±HH(:MM)?` plus a `Date.parse` check, or a `.refine`), or catch SQLSTATE 22007/22008 and map it to `validation_failed`. Add a test with such a position.

**M2. Focus falls to `<body>` when an Undo button disappears.**
`WhatAnsonDid.tsx:83` (Undo run) and `:202` (single Undo): after a successful undo the button is unmounted (`event.undone`, or `run.undoable` false), and after an `undo_conflict` the Undo run button is replaced by the conflict block (`:105`). The person pressed the button with the keyboard and focus is lost; the P3-33 M1 rule (and the code's own handling in NeedsYou, which moves focus to the heading) applies here too. Fix: after the result, focus the run card's status/conflict section (give it `tabIndex={-1}`) or the "What Anson did" heading; add a test asserting `document.activeElement`.

### Carry-over P3-17 "no stale undo button" (focus area 1): partially met, rated LOW (L1)

Honest reading: the button **is** stale until the first attempt. The panel shows "Undo run" whenever the server's `undoable` (some live undoable event) is true, and only after an `undo.run` answers `undo_conflict` does it list each conflict with its reason and hide the button (`signature` of eventCount:undoneCount:status; "Check again"). The acceptance text ("shows the conflict reason instead of a stale undo button") is met after the click, not before. A cheap server-side field is **not** cheap: whether the remainder is undoable is only known by running each inverse (the guards read the events table and depend on the order of the newer undos), i.e. a rolled-back dry run per run per page under the board lock. The client-side approach is the practical option, the click has no side effect (all or nothing), and it is documented in decisions. I accept it as a documented limit; if the orchestrator wants the literal reading, the fix is a `GET .../activity/:runId/undo-preview` that runs `undoRunEvents` in a rolled-back read-only transaction, called when the run card opens, not a field on the list.

### LOW

- **L1** (above) Undo run offered before it is known to be impossible; documented limit (`WhatAnsonDid.tsx:104`).
- **L2** `ProposalCard.tsx:167,289`: a `version_conflict` on an ordinary item proposal whose `conflict` is still null (item changed between the list read and the accept) is explained as "This sprint or comment changed ...". Say "This changed after Anson drafted it" in the shared branch.
- **L3** `RightPanel.tsx:74`: the tab label counts loaded proposals (`Needs you (20)`) with no "+" while the h2 shows `(20+)` when more pages exist.
- **L4** `NeedsYou.tsx` announce effect: with more than one page loaded, deciding a proposal reads the first pages again and the 21st proposal slides into view; it is counted as "1 new proposal needs you". Counts only, so no privacy issue; only a false announcement when more than 20 are pending.
- **L5** Server cost: `readProposals` runs `computeConflict` (existing) and now `activeDescendants` once per pending proposal (N+1, up to 200 on the API's maximum page; the web asks for 20). Acceptable, but a single grouped query per page is the follow-up. `activeDescendants` stops at an archived intermediate whereas `loadFamily` walks all descendants; in practice an active child under an archived parent cannot occur.
- **L6** Tests: `RightPanel.test.tsx:353,377` use `document.querySelector('[aria-live="polite"]')`; prefer a role/label query if the Announcer exposes one. Wide/narrow switch remounts the panel (card state such as an open Edit form is lost); not tested.

## Checked and found fine

- **Keyset (focus 2):** `(created_at, id) > ($at::timestamptz, $id::uuid)` with `ORDER BY created_at, id` is consistent; the text cast keeps microseconds (tied-microsecond test exists), the `limit+1` probe gives `nextCursor` only when more exist, the cap of 200 is enforced by `limitParam` (201 gives 422), scope binds board and status filter (cross-board, cross-filter, junk cursors give 422), a board with a decided first page still pages (position is a key, not an offset). Index: `proposals_board_created_idx (board_id, created_at)` serves the ordering.
- **View fields:** `childCount` is board-scoped, active descendants only, `null` unless pending `item.archive` with `archiveChildren`; `changeKeys`/`keyGroups` come from the registry; Viewer redaction (`hideMemoryText`) still applies in `readProposals` (covered by `memory.int.test.ts` via the route); the Anson `list_proposals` tool picks fields explicitly so the new fields do not leak into prompts. Lower-casing batch ids is safe (`Id` is `z.uuid()`; the schema transform is on the input side and the JSON-schema uses `io:'input'`); no lock or transaction change (reads are in `withSnapshot`, `runBatch` only maps ids).
- **Actions (focus 3):** accept selected fields sends only `changeKeys`, a `required` group is forced on and disabled, a non-required group toggles together; the server (`chooseFields`, `withEdits`, `parseInput`) re-validates everything (unknown edit key, partial group, schema, minRole), so the client cannot bypass it. Edits send only changed keys. Overwrite is sent only by its own button; a `stale` card offers Reject only (apart from H1); sprint/comment overwrite relies on `overwriteSkipsVersion`. Batch: per-proposal results, stale ones come back as `failure` text, selection keeps the leftovers.
- **Undo (focus 4):** single Undo, Undo run (disabled with a visible reason while `running`, 5 s refetch), `skippedEvents` and `skipped` in plain words, `(undone)` state. `canUndo`: the new `undoOf !== null` branch comes after the `undoable`, `NEVER_UNDO`, live-undo and `viaParentId` guards, so already-undone and non-undoable events are still refused; the integration test proves every undo event of an `undo.run` is `undoable` and the newest undoes alone.
- **React/a11y (focus 5):** react-query ignores superseded responses (test exists), the focus listener is removed on unmount (test), announcements are counts only through the Announcer, the tab list follows the WAI-ARIA pattern (roving tabindex, Arrow/Home/End, `aria-selected`, `aria-controls`, `hidden` panels both mounted), h1 to h2 to h3 to h4 order, a Viewer gets no controls.
- **Tests (focus 6):** RTL by role and label, fetch mocked at the boundary, no snapshots, no fixed sleeps, no internal mocks; integration tests use the real DB. The only gap is the missing coverage for H1 and M1.

---

# Round 2

Verdict: **approved** (0 HIGH, 0 MEDIUM, 0 new LOW; L1 and L5 stay accepted documented limits, L6 remount is a known limit).

## What I ran

- `npm run verify`: exit 0 (211 suites, 7045 tests pass, 96.4 % lines).
- `npx playwright test --project=chromium e2e/board.spec.ts`: 6 passed.
- `npm run check:test-leftovers`: no leftovers. Both throwaway probe servers were stopped by their scripts.
- Live probes against a seeded e2e server (scratchpad `p334a-probe3.ts`, `p334a-probe4.ts`), using the real command route for archive, unarchive and accept.

## H1 (stale `item.unarchive`): fixed

`stale` is now "the item is archived AND an `item.archived` event for it has `id > base_event_id` (or, with no base event, `occurred_at > created_at`)". Probed, pending proposals via `GET /proposals`:

| Scenario | stale | Correct? |
| --- | --- | --- |
| `item.unarchive` proposed on an archived item | false | yes, it can be accepted |
| update proposal, then the item is archived | true | yes |
| old update proposal; archive; unarchive; new update proposal; archive again | both true | yes (both were made against an active item that is now archived again); in between (item active) both false |
| archive, unarchive, then a new update proposal (item active) | false | yes |
| update proposal inserted against an already archived item (cannot happen through the real create path, commands refuse archived items) | false | acceptable: it was not archived "since"; an accept answers `invalid_state` with the message shown on the card |

One edge: an `item.unarchive` proposal on an item that is unarchived and archived again by someone else becomes stale (reject only). That is conservative and harmless.

## M1 (forged cursor): fixed

Strict `YYYY-MM-DD HH:MM:SS(.ffffff)?±HH(:MM)?` shape plus calendar, hour, minute, second and offset checks. Probed: `9999999999`, `2026-13-45 99:99:99+00`, `1111111111111`, `2026-02-30 10:00:00+00`, `2026-12-25 10:00:60+00`, `...+99`, `0000-01-01 ...` all answer 422; the real value answers 200, and paging 6 proposals two at a time returns all 6.

## M2 (focus after undo): fixed

In a browser, driving each button by keyboard (focus + Enter): after a single Undo, after Undo run, and after an `undo_conflict` (the card then lists "Updated title (DEMO-11): An archived item cannot be changed. Unarchive it first." with Check again) `document.activeElement` is the run card's `H3`. axe on that page: 0 violations in light and dark.

## Lows

L2 (overwrite note wording), L3 (`Needs you (20+)` on the tab), L4 (announce only when the previous snapshot showed the whole tail; the trade-off is that a genuinely new proposal is silent while more than one page is pending, acceptable) and L6 (queries by text; remount known limit) are addressed or accepted as the coder describes. No new findings.
