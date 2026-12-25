# P3-23 review A (round 1)

Scope: the uncommitted P3-23 change (write tools for items, sprints, memory; per-task limits; rate-limit stop).
Verdict: **not approved: 0 HIGH, 1 MEDIUM, 6 LOW.** No security finding. The one MEDIUM is a missing test for a specified behaviour.

## Runs (all mine, with timeouts)
- `npx jest test/integration/write-tools src/server/anson src/server/api/registry`: 19 suites, 451 tests, pass.
- `npx jest test/integration/write-tools` (the task's verify line): 26 tests, pass.
- `npx jest test/integration/tools test/integration/agent-loop test/integration/anson-pipeline test/integration/approval`: 4 suites, 225 tests, pass.
- `npm run lint`: exit 0. `npm run typecheck`: exit 0. `npm run check:test-leftovers`: "No test leftovers" (also after my mutation runs).
- design.md: all 1588 lines are CRLF (HEAD had 0 CRLF lines in the git blob view because of autocrlf; the working file is uniformly CRLF, and the diff adds one paragraph and one blank line).

## Mutation results (copy outside the repo, node_modules junctioned, copy deleted)
Run against `write-tools` integration + `write.test.ts` + `tools.test.ts`. "Killed" = at least one test fails.
- Killed: board scope removed from the item query (11 failures), the sprint/column query (9), the member query (4), the link query (1); `taskMayCall` always true; `refusalOf` always null; `createdByRun` always 0; forged quote forwarded by `rank_item`; `MAX_RATE_LIMITED` 3 -> 99; `rateLimited` flag dropped; ambiguous resolution replaced by "first row"; `criteriaInput` dropping ids; carry-over keywords removed; the cancel check removed; limit table: standup types widened, draft max 2, draft `sprint` forbid removed, risk_check `only` widened, grooming archive forbid removed, grooming `only` widened.
- **Survived** (tests do not notice): the reverse direction of `link()` removed (M-C2, finding 1); `removed_at IS NULL` removed from `member()` (finding 3); `interview` `create_item` forbid list emptied (finding 4); a forged quote forwarded by `comment_on_item`, `set_item_sprint`, `link_items` and `remember` when the handler is called directly (finding 5).

## What I checked and found sound (security)
- Board comes only from `ctx.boardId` / `ctx.boardKey`, set in `run.ts` `toolContext()` from the loop. Every `BoardLookup` query has `board_id = $1`. A key, sprint name, column name, member name, memory id, carry-over key or link target from another board is `not_found` (tests per tool family; mutations kill the scope). The not-found answer is the same for another board's object and a missing one (no existence oracle). Link ids and criteria ids are only reached through ids already found on the run board.
- Member lookup is limited to live, active, human members of this board, so a non-member, a removed member and Anson give `not_found`. A Viewer can be named but `item.assign` and `sprint.setCapacity` re-check role `owner|member` in the transaction and refuse (see finding 3 for the cosmetic side).
- The quote: only `ctx.commandContext({reason, confirmsUserRequest})` puts it on the actor, only on the six tools whose schema has it; `requestMessage` is loaded by the loop from the stored message of the trigger (`loadRequestMessage`), never from args. Schemas are `strictObject`, so `confirmed`, `requestMessage`, `actor`, `boardKey` are `validation_failed` before the handler. A model quote still has to pass the P3-15 grammar (`approval.ts`); non-request triggers have no `requestMessage`, so a scheduled task can never confirm. `remember`/`forget` take no quote and `remember` is in `NEVER_BY_QUOTE`.
- Hard limits: no delete, outbound, member, role, autonomy or budget tool exists among the 17; the P2-14 registry guard allows only `write-common.ts` to call `executeCommand`, and `write.test.ts` checks that each handler names its command and calls `write(ctx,`.
- Per-task limits are checked in every handler through `precheck` with `ctx.taskName` from the loop; a task outside `TASK_TOOLS` writes nothing. A proposal that is accepted later is executed by `proposal.accept` as the person who accepts, so the task limit is a limit on what Anson may propose or apply, which is the design's reading. A different tool reaching the same command: only `item.create` is reachable from `create_item` (the one tool); `sprint.*` and `item.update` are likewise single-tool. `draft` `maxCreates` counts events and proposals of the run; tool calls of a step run one after another (`run.ts` loop awaits each), so the count-then-write is not racy within a run.
- Errors leak no internals: `internal` is a fixed sentence; command messages go through `systemText(cleanMessage())`; field errors pass a plain-character check; version conflicts carry `currentVersion` only. No handler logs; the `console` test covers it.
- `sprint.update` of an active sprint's dates is `change_scope_active` and the tool has no quote, so it is always a proposal in Autopilot; same for `item.create` into an active sprint and `item.setSprint`. This matches the command comments (no quote path).

## Findings

### HIGH
None.

### MEDIUM

1. **Unlink in the reverse direction is not tested; the clause can be deleted without a test failing.**
   `src/server/anson/tools/write-common.ts:325` (`... OR (from_item_id = $3 AND to_item_id = $2)`). Design 7.4 and the coder's decision say `unlink_items` finds the link in either direction. Mutation: remove the second disjunct, all 277 tests in the three files still pass. `test/integration/write-tools.int.test.ts:1265-1274` links `h -> i` and unlinks `h, i` (same direction); `write.test.ts:723` only covers `ambiguous` with a mock. Scenario: the model links `A blocks B` then calls `unlink_items {from: B, to: A}`; a later refactor of the SQL could break this unnoticed.
   Fix: in the integration test (or a short DB-backed test) unlink with `from`/`to` swapped, with and without `type`, and assert the link is removed (and that two links between the pair, one in each direction, without `type` give `ambiguous`).

### LOW

2. **The budget half of "budget and rate-limit errors reach the model" is not literally met.**
   `test/integration/write-tools.int.test.ts:724-748`, `.agents/notes/P3-23-decisions.md` (budget entry). The write returns `budget_exceeded` as the tool result, the log and the `tool` event, but the run then ends `budget_exceeded` at the next guard, so no model call ever reads it (the rate-limit half does: `requests[3].promptText` contains `rate_limited`). The coder explains why both checks cannot pass and documents it. Fix: either accept the deviation explicitly in the verdict, or have the orchestrator word the acceptance line as "the tool result carries the error". No code change needed.

3. **`BoardLookup.member` does not restrict the role, and its removal filter is untested.**
   `write-common.ts:300-308`. (a) A Viewer who shares a display name or username with a Member makes the name `ambiguous` although only the Member can be assigned; a lone Viewer gives the command's field error ("must be an active member") rather than `not_found`. Cosmetic, never a wrong write. Fix: add `AND m.role IN ('owner','member')` to the query (the same filter the commands use). (b) Mutation removing `m.removed_at IS NULL` survives. Fix: a test with a removed member named in `assign_item` and `set_sprint_capacity` expecting `not_found`.

4. **Interview limit is untested, and the design's "always proposals" for the interview task is not enforced by the tool layer.**
   `task-limits.ts:84`. Emptying `interview.create_item` (`forbid: ['sprint','assignee']`) leaves all tests green. Separately, design 7.4 says the interview's `create_item` and `remember` are "always proposals"; only `remember` is guaranteed (matrix). Whoever builds the interview task must force proposals (for example by running it on a board state or flag the pipeline honours); worth a line in the P3 interview task. Fix now: one unit test for the interview refusals.

5. **Forged-quote ("handler called past the schema") test covers only `archive_item` and `rank_item`.**
   `write.test.ts:565-606`. Forwarding `args.confirmsUserRequest` from `comment_on_item`, `set_item_sprint`, `link_items` or `remember` survives. The strict schemas make this unreachable from a model, and `remember` is `NEVER_BY_QUOTE` in the grammar, so there is no bypass, only a thin test. Fix: loop the hostile-field direct call over all 17 handlers and assert the actor never gets a quote on the 11 without the field.

6. **Small points.**
   (a) `task-limits.ts:78` and `refusalOf` treat `archiveChildren: false` as "set" and refuse it for grooming (`present` counts any non-undefined value). Harmless but stricter than the sentence "never archives the children". (b) `write-sprints.ts` `carryOver` resolves each distinct sprint name with its own query (up to 200 names). Bounded, fine. (c) The integration test wraps `executeCommand` in a passthrough spy (`jest.fn(actual.executeCommand)`) that records calls and changes no behaviour; I judge that within "mock at module boundaries" and not a mocked internal. Unit tests in `write.test.ts` mock `executeCommand` at the pipeline module boundary, which is also fine because the integration test covers the real path. (d) The decisions are in `.agents/notes/P3-23-decisions.md`; as for P3-22 they need merging into `docs/decisions.md` at commit (not done in this change).

## Spec conformance
- 17 tools present with the argument shapes of design 7.4: items by `key` + `expectedVersion`, `reason` required (1 to 200, matching `ansonActorSchema`), `confirmsUserRequest` on the six tools that have a quote path (`update_item`, `assign_item`, `move_item`, `archive_item`, `start_sprint`, `complete_sprint`; `rank_item`, `set_item_sprint`, links, comments, creates, `update_sprint`, capacity, memory have none, consistent with the commands' `approvalTarget` and `ACTION_KEYWORDS`).
- Results are `applied`, `proposed` or an error value; proposals count no write, no-ops report `changed: false`.
- Rate-limit stop after the third `rate_limited` of a run: implemented in `run.ts:544`, tested end to end (mutation killed).
- Registry guard: `registry.test.ts` lists `write-common.ts` as the sole allowed `executeCommand` caller in the tool layer.
- Version conflicts: `currentVersion` only; the criteria ids survive an `update_item` (tested, mutation killed); `next_sprint`/`backlog` keywords tested (mutation killed). TOCTOU: lookups run outside the command transaction, but item ids and link ids are immutable per key, sprint/column names resolve to ids that the command re-validates inside the transaction, and the item/sprint `expectedVersion` makes a change between lookup and command a `version_conflict`; the criteria-id mapping read at lookup time cannot be stale at an unchanged version.
