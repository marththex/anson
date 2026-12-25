# P3-16 review B (round 1): proposals

Reviewer B. Verdict: **approved** (0 HIGH, 0 MEDIUM, 6 LOW).

## What I ran

| Check | Result |
| --- | --- |
| `npm test -- src/server/commands/proposals` | 35 passed |
| `npx jest test/integration/proposals test/integration/pipeline test/integration/anson-pipeline` | 4 suites, 179 tests passed |
| `npx jest test/integration/isolation test/integration/api-commands src/server/commands` | 16 suites, 866 tests passed |
| `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers` | clean |
| `docs/design.md` line endings | 1566 CRLF of 1566 lines |

I did my own review first and read reviewer A's files afterwards. I mutated a copy of the repo outside the tree (node_modules junctioned, junction and copy removed afterwards; the repo's `node_modules` is intact) and ran throw-away probes against a real Postgres (deleted; `git status` shows no probe file).

## Mutations (each run against the proposals, pipeline and anson-pipeline suites)

| Mutation | Result |
| --- | --- |
| `loadPending` no longer refuses a non-pending row | 9 tests fail |
| `executeCommand` no longer refuses a caller-supplied `onBehalfOf` | 1 fails |
| pipeline no longer resets `skipVersionCheck` | 1 fails |
| `proposal.created` marks `last_anson_event_id` | 1 fails |
| expiry age check removed | 1 fails |
| `lockProposal` loses its `board_id` scope | 1 fails |
| `expectedVersion` rewrite removed | 12 fail |
| `edits` may name keys the proposal lacks | 2 fail |
| `mintOnBehalfOf` stops registering the value | 40 fail |
| `checkApprover` removed | survives (equivalent: `checkPermission` already checks the approver's role, because `ctx.board` is the approver's board; see LOW-5) |
| `overwrite` skips the version check for every command | survives (equivalent today: item commands get the rewritten version, and the four flagged commands are the only others; see LOW-5) |

## Probes (real Postgres)

- Edits to `assigneeId` (another member, a ghost UUID, a non-member, a viewer) on `item.assign`: the member works, the others are `validation_failed` ("must be an active member of this board"). No `internal`, so the users named by an edit are locked.
- Accepting an `item.update` for an item archived since, with and without `overwrite`: `invalid_state`, the proposal stays pending (see LOW-2).
- Accepting `item.archive`, then rejecting the same proposal: `invalid_state`.
- Uppercase id in a batch: see LOW-1.

## Focus areas

1. **Approved-path integrity.** I found no way in.
   - The brand is a module-private `WeakSet`, so a cast or a spread copy is not an approval. `applyParsed` throws on one, `executeCommand` returns `forbidden` for any approval handed in, ESLint (imports and `as`/`satisfies`/`<T>` selectors) and a source scan keep `mintOnBehalfOf` in `proposals.ts`.
   - The proposal is read `FOR UPDATE` with `board_id` in the predicate, found pending, and only then is the approval minted. Another board's id is `not_found`. A decided one is `invalid_state`.
   - The role check uses the stored command's `minRole` for the approver. `ansonAllowed` (or `proposable` for the system) is kept. Anson and the system cannot call `proposal.accept`, `reject` or `expire` as a user (`ansonAllowed`/`systemMode`).
   - `edits` may name only change keys the proposal already has (never `itemId`, `expectedVersion`, the `changes` wrapper, or `__proto__`: the key regex needs a leading letter). The merged input goes through the stored command's strict schema. `fields` must be known change keys, and groups are enforced.
   - `skipVersionCheck` exists on `RunContext` only, is reset to false by the pipeline, and is true only for `overwrite` on the four commands that declare `overwriteSkipsVersion`.
2. **State machine and concurrency.** Every decision takes the board lock, then the proposal row `FOR UPDATE`, refuses a non-pending row, and updates with `status = 'pending'` that must hit one row. The race tests use real parallel transactions (accept vs reject, six accepts, accept vs expiry, two batches). Lock order matches AGENTS.md (board, users, then proposal and item rows, the two opposite orders being safe only under the board lock; no proposal write exists outside a board command, checked with grep). A `withTx` retry re-mints and re-reads everything; nothing outside the transaction is touched.
3. **Conflict semantics.** The conflict walks every change key (including keys that were no-ops), uses the edited value, maps `position` to `rank`, treats a key already holding the proposed value as no conflict, handles toggles per criterion, groups, required groups, `overwrite`, and a null `base_event_id` (all events). Who changed a field is the newest event's actor with `approved_by`. I found no event that changes an item field without naming it (checked item, move, rank, sprint, assign, archive, column archive, sprint complete; rank rebalance bumps no version and its anchors are by neighbour).
4. **Supersede and expiry.** Matches the spec; draft text stays in `input`, `final_input` and `decision`.
5. **Batch.** Creation order, per-proposal results, trailing `not_found` for foreign and unknown ids alike (no existence leak).
6. **Privacy.** No audit rows. Proposal events hold ids, enums and counts. `proposal.created` does not mark the item. Logs hold the error name and code. The runtime role has no DELETE.
7. **API.** Registered as READ and COMMAND; CSRF, 401 and 404 tested; strict bodies; errors scrubbed.
8. **Tests.** Real Postgres, real concurrency, no model calls, no snapshots, no mocks of internals. The mutation table above shows the key guards are pinned.
9. **Docs.** design.md, AGENTS.md and the coder's notes match the code. design.md stays CRLF.

## Findings

### LOW-1: An upper-case id in a batch is reported as `not_found` next to the real result

- **Where:** `src/server/commands/proposal-service.ts:198-216` (`known` holds the lower-case ids Postgres returns; `proposalIds` are used as given), `src/shared/commands/proposals.ts:36-40` (`Id` is `z.uuid()`, which accepts upper case, and the distinct check is case-sensitive).
- **Scenario (reproduced):** `acceptBatch(call, [id.toUpperCase()])` returns `[{proposalId: <lower>, status: 'accepted'}, {proposalId: <UPPER>, status: 'failure', error: not_found}]`. The proposal was accepted, and the caller also sees a failure for the id it sent. `[id, ID]` passes the distinct check and gives the same pair. Nothing runs twice.
- **Fix:** Lower-case the ids in `ProposalIds` (a `.transform`), or compare with `toLowerCase()` in `runBatch`.

### LOW-2: A pending proposal on an item that was archived since can never be accepted and lingers

- **Where:** `src/server/commands/proposals.ts:390-449` (the stored command's `load` refuses an archived item with `invalid_state`; nothing supersedes or expires the proposal).
- **Scenario (probe):** Anson proposes `item.update`; a person archives the item; every accept (also with `overwrite`) is `invalid_state` and the proposal stays in "Needs you" until the 14-day expiry, which nothing runs yet (LOW-4).
- **Fix:** Either leave it and let the UI show the conflict (`archived` is not a preview field, so `conflict` is empty), or have the list mark such proposals, or have `item.archive` supersede pending proposals on its item. A decision note is enough for this task.

### LOW-3: `item.archive` with `archiveChildren` previews only the item, and the children can change before the accept

- **Where:** `src/server/commands/item-archive.ts:169-170` (`preview` is `archived: false -> true`), `proposals.ts:424-432` (`expectedVersion` is rewritten to the current one).
- **Scenario:** Anson proposes archiving a story and its children. The approver sees one `archived` line. Children added or moved afterwards are archived too, because the item's own version is not compared and `archived` is the only conflict field.
- **Fix:** Add the number of children (or their keys) to the preview as a line, or compare the child set at accept time.

### LOW-4: Pending proposals are not expired in production, and the list has no cursor

- **Where:** `proposal-service.ts:292` (`expireStaleProposals` has no caller), `src/server/api/proposals.ts:13` (`limitParam(200, 100)`, oldest first), `proposal-service.ts:118-127` (two queries per pending proposal).
- **Effect:** The decisions note already carries this over. Until the housekeeping job exists, pending proposals pile up, and a board with more than 200 of them never shows the newest through the API. Each pending row costs two reads inside the snapshot.
- **Fix:** Land the keyset cursor and the sweep call with the "Needs you" UI task, and say so in the plan.

### LOW-5: Two guards are not pinned by a behavioural test

- **Where:** `src/server/commands/apply.ts:111-117` (`checkApprover`), `proposals.ts:447` (`stored.overwriteSkipsVersion`).
- **Effect:** Removing either leaves every test green. Today both are redundant (the approver's board is `ctx.board`; the flag only matters for a command with a stored `expectedVersion` and no item target). A future change that gives the child a different `board`, or a new versioned non-item command, loses the protection silently.
- **Fix:** One test each: a context whose `approver` has a lower role than `board` (unit, on `checkAccess`), and a registry command with `versionOf` and no `overwriteSkipsVersion` that stays `version_conflict` under `overwrite`.

### LOW-6: `decision.edits` and the `edited` flag record edits that were not applied

- **Where:** `proposals.ts:453-458` and `:472`.
- **Scenario:** `fields: ['title']` with `edits: {description: 'x'}` drops `description` (not chosen), yet `decision.edits` holds it and `proposal.accepted` carries `edited: true`. P6 that reads `decision.edits` as "the person edited the draft" would count an edit that never ran.
- **Fix:** Record only the edits for keys that were applied (`plan.apply`), or compute `edited` from `final_input` against the stored input.
