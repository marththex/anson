# P3-16 review A (round 2): proposals

Reviewer A. Verdict: **approved** (0 HIGH, 0 MEDIUM, 4 LOW).

## What I ran

| Check | Result |
| --- | --- |
| `npm test -- src/server/commands/proposals` | 33 passed |
| `npx jest test/integration/proposals test/integration/pipeline test/integration/anson-pipeline` | 4 suites, 177 tests passed |
| `npm run lint` | clean |
| `npm run typecheck` | clean |
| `npm run check:test-leftovers` | no leftovers |

I also ran throw-away probes against a real Postgres and deleted them. No probe file is left in the tree.

## Round-1 findings

- **MEDIUM-1 (no-op key reverts a later change): fixed.**
  - `computeConflict` now also walks every stored change key (`changeValuesOf`), not only the preview lines.
  - The new `groups` and conflict tests pass.
  - A key that someone has already set to the proposed value is not a conflict (see LOW-1).
- **MEDIUM-2 (`validation_failed` instead of conflict): fixed.**
  - `ChangeKeys.groups` is applied whole or not at all in `planFields` and `chooseFields`.
  - A changed key of a `required` group returns `apply: []`, which gives `version_conflict`. The proposal stays pending and a batch reports `conflict`.
  - A split group in `fields` gives `validation_failed` on `fields`, with the group named.
  - I read every declaration against its schema:

    | Command | Group |
    | --- | --- |
    | `item.create` | type and title, required |
    | `item.assign` | assignee, required |
    | `item.move` | column and position, required (`position` ignored when absent) |
    | `item.rank` | position, required |
    | `item.setSprint` | sprint, required |
    | `sprint.create` | start date, required |
    | `sprint.update` | dates (start and end), optional |
    | `sprint.setCapacity` | days off and focus factor, required |
    | `comment.add` and `comment.edit` | text, required |

  - These are correct. A unit test checks them against the Zod schemas.
- **LOW fixes:**
  - Toggle supersede and conflict per criterion work through `FieldDiff.target` and `toggledAnotherPart`.
  - There is an accept-vs-supersede race test.
  - `GET` reads in a snapshot.
  - AGENTS.md and design 4.1, 4.2, 4.3, 5.2 and 8.3 match the code. design.md is CRLF throughout (1566 CRLF lines out of 1566).

## `skipVersionCheck` (the focus of this round)

I found no hole.

- **Who can set it:**
  - It exists on `RunContext` only. `CommandContext`, which is what callers pass, has no such field.
  - The pipeline builds `rc = {...ctx, ..., skipVersionCheck: false}` after the spread, so a value smuggled in through a context object is overwritten.
  - Probe: a stale `sprint.update` called as a user with `skipVersionCheck: true` in the context still returns `version_conflict`.
  - The only `true` assignment in `src/` is the child context in `proposal.accept` (`proposals.ts:446`).
  - That context is built only after the proposal was locked and found pending on this board, and the value is `overwrite === true && row.itemId === null`.
  - A system or Anson caller cannot reach it. `proposal.accept` is `forbidden` for both, and the generic `/commands/:name` route and the batch route only call `executeCommand`, which resets it.
- **Leaks:**
  - The context is a fresh object per `executeCommand`, so there is no leak across a batch or into the next command.
  - `applyCommand` with a child is used only by `undo.*`, which is not proposable, so no nested stored command inherits it.
- **Safety on a sprint or comment, probes against the real database:**
  - Overwrite on an archived comment gives `invalid_state` ("This comment was removed"), and the proposal stays pending.
  - Overwrite on an archived sprint gives `not_found`, from `loadSprint`'s `archived_at IS NULL`, and the proposal stays pending.
  - A sprint whose state changed is still refused by the state rules, which do not depend on the version: `validateSprintStart` needs `planned`, `validateSprintComplete` needs `active`, and `validateSprintUpdate` blocks a completed sprint.
  - The `UPDATE ... WHERE version = $n` statements use the version loaded under the lock, so they stay consistent.
  - Skipping the comparison therefore only lets the person's explicit overwrite win over an unrelated edit, which is the stated intent.
- **Pool clients:**
  - After 20 failing snapshots, one throwing and one with a SQL error, the pool had 1 total, 1 idle and 0 waiting, and the next snapshot worked.
  - `withSnapshot` rolls back on error and releases with `broken = true` if the rollback fails. It removes its `error` listener.

## Findings

### LOW-1: "Someone already set the proposed value" compares against the original preview value, not the edited one

- **Where:** `src/server/commands/proposal-conflicts.ts`, in the `computeConflict` loop (`sameValue(current, diff.to)`). The lines come from `preview`, whose `to` is the original value.
- **Scenario (probed):**
  1. Anson proposes `title: 'X'`.
  2. Another person sets the title to `X`.
  3. A Member accepts with `edits: {title: 'Z'}`. There is no conflict, and `Z` replaces that person's `X`.
- **Effect:** An edit is a deliberate decision, so it is minor. The card still shows no "Changed since".
- **Fix:** Prefer `changeValues[field]` over `diff.to` when it exists.

### LOW-2: Overwrite skips the version only when `row.itemId === null`

- **Where:** `src/server/commands/proposals.ts:446`.
- **Effect:** A future `ansonAllowed` or `proposable` item command that has `expectedVersion` but no `proposalTarget` would have its version check skipped silently under overwrite.
- **Fix:** Add a unit test that every command with `itemId` and `expectedVersion` declares `proposalTarget`, or skip the check only for definitions that have no `itemId` key.

### LOW-3: `skipVersionCheck` has no direct test

- **Effect:** The sprint overwrite integration test covers the happy path. Nothing pins that a context with the flag set from outside is neutralised, which I probed by hand.
- **Fix:** Add a small `executeCommand` test with a cast context.

### LOW-4: Accepting when every key already holds the proposed value is `accepted` with no change

- **Observed:** The proposal becomes `accepted`, the stored command's events are empty, and the item version does not move.
- **Effect:** Harmless.
- **Fix:** Optional. Report it as "already applied".

## Carried over by the coordinator (not findings)

- The list cursor.
- Wiring the expiry job.
- The `max(created_at)` index.
- The P3-20 run-row dependency.
