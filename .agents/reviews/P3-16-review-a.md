# P3-16 review A (round 1): proposals

Reviewer A. Verdict: **not approved** (0 HIGH, 2 MEDIUM, 7 LOW).

## What I ran

| Check | Result |
| --- | --- |
| `npm test -- src/server/commands/proposals` | 28 passed |
| `npx jest test/integration/proposals test/integration/pipeline test/integration/anson-pipeline` | 4 suites, 165 tests passed |
| `npm run lint` | clean |
| `npm run typecheck` | clean |
| `npm run check:test-leftovers` | no leftovers |

I also ran throw-away integration probes against a real Postgres (deleted afterwards; `git status` shows none left). Results:

- **Approved-path integrity:**
  - `executeCommand` returns `forbidden` for a forged `onBehalfOf`, and also for one made by `mintOnBehalfOf` and handed in from outside.
  - Edits naming `itemId`, `expectedVersion`, a `changes` wrapper or a key the proposal does not have are refused (`edits.<key> is not part of this proposal`).
  - `fields: ['expectedVersion']` and `fields: ['itemId']` are refused.
  - A decided proposal (accepted or expired) is `invalid_state` for both accept and reject.
  - A reject reason of 301 characters is refused.
  - Expiry at exactly 14 days works.
- **Concurrency:** 30 mixed concurrent operations on one board (accept, reject, expire, Anson direct writes that supersede, user edits, batch accepts) gave no `internal`, no deadlock, and one final state per proposal.

I found no way for anything but `proposal.accept` on a pending proposal of the same board to reach the approved path. The board lock is taken first, then the user locks, then the proposal row (`FOR UPDATE`). Every decision also carries `WHERE status = 'pending'` and must hit exactly one row.

## Findings

### MEDIUM-1: A field that is a no-op at creation is dropped from the preview, so a later change by a person is silently reverted

- **Where:**
  - `src/server/commands/field-diff.ts:336-341` (`fieldDiffs` drops lines where `from == to`).
  - `src/server/commands/proposal-conflicts.ts:150-176` (`computeConflict` only walks `base.preview`).
  - `src/server/commands/proposals.ts:397-413` (`planFields` only drops fields named in `conflict.fields`).
- **Scenario (reproduced):**
  1. A story has `points = 5`. Anson proposes `item.update` with `changes: {title: 'New', points: 5}`. The stored preview is `[title]` only, because points did not change.
  2. A person sets points to 8 (item version 2).
  3. `GET proposals` shows `conflict: {baseVersion 1, currentVersion 2, fields: []}`.
  4. A Member accepts. The accept answers `applied: ['title','points'], dropped: []`, and the item ends at `points 5`.
  5. The person's change was reverted with no conflict, no warning and no need for `overwrite`.
- **Why it matters:** REQ-AUTO-09.2 and design 8.3 say a field changed since the base is dropped unless `overwrite`. The check keys on preview lines, not on the change keys that will be applied. Models often resend unchanged fields.
- **Fix:**
  - Compute the conflict over the stored change keys (`changeKeysOf(spec, input)`, mapped to event names), not only the preview. Keep preview-only fields for display.
  - Or keep every change key in the preview, with `from == to` when nothing changes. Then drop only the display noise in the UI.
  - Add an integration test for this scenario.

### MEDIUM-2: A conflict or partial accept on a command with several required change keys fails as `validation_failed` instead of a conflict or a partial apply

- **Where:**
  - `src/server/commands/proposals.ts:413-424` (`keepOnly` then `parseInput`).
  - `src/server/commands/item-moves.ts:134` (`item.move`).
  - `src/server/commands/items.ts:346` (`item.create`, `fixed: []`).
  - `src/server/commands/sprint-planning.ts:293` (`sprint.create`) and `:461` (`sprint.setCapacity`).
- **Scenario (reproduced for `item.move`):**
  1. Anson proposes `item.move {columnId: C1, position: {afterItemId: B}}`.
  2. Another person moves the item to C2 with no position.
  3. The conflict lists `columnId` only. `planFields` drops `columnId` and keeps `position`.
  4. `keepOnly` removes the required `columnId`, and `parseInput` fails.
  5. The accept returns `validation_failed {path: columnId, "expected string, received undefined"}`.
  6. In a batch the status is `failure`, not `conflict`. Nothing is applied. The person is not told it is a conflict and gets no useful message.
- **Same cause:**
  - `fields: ['description']` on an `item.create` proposal gives `validation_failed` for `type` and `title`.
  - `fields: ['daysOff']` on `sprint.setCapacity` fails the same way.
  - The decisions note says `item.move` and `item.rank` are "atomic" (no change keys). The code gives them `changeKeys`, and the unit tests only cover the case with no `position`.
- **Why it matters:** REQ-AUTO-08.2 and REQ-AUTO-09 promise "conflict" results. The partial-accept contract (`fields`) is unusable for creates and capacity.
- **Fix:**
  - Mark required keys per command (for example `ChangeKeys.required`). Then:
    - A dropped required key drops the whole command, which gives a `version_conflict`.
    - `fields` that omit a required key are refused with a clear message.
  - Or make these commands atomic by removing their `changeKeys`, as the notes claim, and keep `fields` for `item.update` only. Add tests for a move with a position when only the column changed.

### LOW-1: Sprint and comment commands fail with a stale stored `expectedVersion` after any unrelated edit, and `overwrite` cannot help

- **Where:** `src/server/commands/proposals.ts:414-422` (the version is rewritten only when `row.itemId !== null`). This is the coder's deviation 4.
- **Scenario:**
  1. A `sprint.update` proposal exists.
  2. Anyone edits another field of the sprint.
  3. Every accept is a `version_conflict` with `current: {conflict: null}`. `overwrite: true` does not change that.
  4. The only way out is for the person to reject the proposal and ask again.
- **Fix:** At minimum, document it in the API and UI contract. Better: for `overwrite: true`, rewrite `expectedVersion` to the current version for any command whose target version can be read (`versionOf`).

### LOW-2: `GET proposals` has no cursor and a default limit of 100

- **Where:** `src/server/api/proposals.ts:20` (`limitParam(200, 100)`), `proposal-service.ts:63-75`.
- **Scenario:** The list is oldest first and capped at 200. Nothing is scheduled to expire proposals yet (see LOW-3), so a board with more than 200 pending proposals never shows the newest ones in "Needs you".
- **Fix:** Add a keyset cursor (`created_at`, `id`), or order pending newest first, or add an `after` parameter.

### LOW-3: `expireStaleProposals` is not called by anything

- **Where:** `src/server/commands/proposal-service.ts:248`. Nothing under `src/` or `scripts/` references it, and there is no jobs module yet.
- **Effect:** The command exists and is tested. In production nothing expires proposals until the housekeeping job lands.
- **Fix:** Name the task that wires it (the housekeeping job) in the plan or in `docs/decisions.md`.

### LOW-4: Anson `ask` proposals fail as `internal` until a run row exists

- **Where:** `src/server/commands/proposal-store.ts:179-186`. This is deviation 5.
- **Effect:** It is correct and fails safe, because the stub it replaced also threw. But it is a hard dependency on P3-20.
- **Fix:** List it under P3-20's acceptance.

### LOW-5: Two pending proposals that toggle different criteria supersede each other

- **Where:** `src/server/commands/items.ts` (`item.toggleCriterion` preview field is always `criteria`), with the overlap query at `proposal-store.ts:236-243`.
- **Effect:** A second proposal on the same field name replaces the first even when it is independent.
  - Toggle A then toggle B: A is superseded.
  - Same for two `item.update` proposals where only `points` overlaps: the first one's `title` change is dropped with it.
- **Why it is only LOW:** It matches the spec literally ("overlapping fields").
- **Fix:** Document it, or compare by (field, criterion id) for `criteria`.

### LOW-6: Lock-order text and design docs were not updated

- **Where:** AGENTS.md "Lock order", design 4.1, 4.2 and 8.3.
- **Effect:** `proposal.accept` takes the proposal row before the item rows. An Anson direct create takes the item rows first, then older proposals `FOR UPDATE` for superseding. The two are opposite orders. It is safe only because both run under the board lock, and nothing writes proposals without it.
- **Also missing:** The docs still describe the old `onBehalfOf` shape. They do not mention that `executeCommand` refuses a caller-supplied approval, the `delegated` run, `RunContext.registry`, `preview`, `proposalTarget` or `changeKeys`. They also describe `proposal.acceptBatch` as commands where the code has a service and two routes.
- **Fix:** Add one line to the AGENTS.md lock-order paragraph ("proposal rows are locked under the board lock only"), and amend design 4.1, 4.2 and 8.3 as earlier tasks did.

### LOW-7: Smaller points

- `src/server/commands/proposal-store.ts:193`: `max(created_at)` for the monotonic `created_at` has no matching index. The only index starts `(board_id, status, created_at)`, so each insert reads every proposal of the board. Fine at current scale. Add `(board_id, created_at)` in a later migration if proposals grow.
- `src/server/commands/proposal-conflicts.ts:125-176`: `GET proposals` computes the item row and its events in two statements without a snapshot, so a commit between them can show a version and conflict that disagree. Display only. The accept path runs under the lock and is exact.
- `.agents/notes/P3-16-decisions.md` says move, rank, archive, link and toggle are atomic with no change keys. Code gives `item.move`, `item.rank` and `item.setSprint` `changeKeys`. Reconcile it with the code (see MEDIUM-2) before merging into `docs/decisions.md`.
- There is no dedicated test for "accept vs a superseding Anson create" (supersede during accept). The board lock makes it safe, and my mixed stress probe passed. A small test would pin it.

## Checked and found sound

- **Approved path:**
  - `mintOnBehalfOf` is imported only by `proposals.ts`, enforced by ESLint and the source-scan test.
  - `executeCommand` refuses any caller-supplied approval. `applyParsed` throws for an unregistered one.
  - The proposal is locked and checked for `board_id` and `pending` in the same transaction before the approval is minted.
  - The stored command runs with the proposer as actor and the person as `approved_by`.
  - The reason is copied from the proposal.
  - The approver's role is checked against the stored command's `minRole`, and `ansonAllowed` (or `proposable` for the system) is kept.
  - Re-validation uses the stored command's strict schema after `edits` and `fields`.
  - The stored `input` is never changed. `final_input` and `decision` keep the original and the final text for P6.
- **State machine:** the board lock serializes every decision. `load` refuses a non-pending row, and the `UPDATE` carries `status = 'pending'`. The concurrency tests use real parallel transactions (accept vs reject, many accepts, accept vs expiry, two batches).
- **Events and privacy:**
  - Proposal events carry ids, enums and counts only, and no `itemId`.
  - `proposal.created` does not touch `last_anson_event_id`.
  - There are no audit rows.
  - `logError` in the batch route logs only the error name and code.
  - Reject reasons are capped at 300 characters.
  - The runtime role has `UPDATE` on the decision columns only, and no `DELETE`.
- **API:**
  - Strangers get 404 before the body is read.
  - A viewer gets a per-proposal `forbidden`.
  - A foreign or unknown id gets the same per-proposal `not_found`.
  - Batch size is 1 to 50 distinct ids.
  - Batch results come back in creation order.
  - Both batch routes are registered as `COMMAND` and pass through `executeCommand`.
- **Tests:** real Postgres, real parallel transactions, no snapshots, no outside model calls, and mocks only at module boundaries.
