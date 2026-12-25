# P3-23 review B, round 1

Reviewer B, independent. Approved: yes. HIGH 0, MEDIUM 0, LOW 6.

## What I ran
- `npx jest test/integration/write-tools src/server/anson src/server/api/registry`: 19 suites, 458 tests pass.
- `npx jest test/integration/tools test/integration/agent-loop test/integration/anson-pipeline test/integration/approval`: 4 suites, 225 tests pass.
- `npm run lint`, `npm run typecheck`, `npm run check:test-leftovers`: clean.
- `docs/design.md`: 1588 lines, 1588 CRLF, so it is still CRLF throughout.
- 30 mutations on a copy in a new folder outside the repo. The folder, its node_modules junction and my probe test are deleted, and no process of mine is left. 27 mutants were killed. Three survived (L3).
- One probe on the copy for NUL bytes in names (L1). The commands of every write tool were also read for board scoping and lock order.

## Acceptance and carry-overs, checked by me
- 17 tools with the right arguments: catalog and schemas match design 7.4. Items are addressed by key and `expectedVersion`. `reason` is required (1 to 200, the pipeline's length). `confirmsUserRequest` exists on exactly the six tools whose action types can be ask and have a quote path. `set_item_sprint` has none by design (item-moves.ts says so) and `rank_item` is auto.
- Results are `applied`, `proposed` or an error value. A no-op is `changed:false` and counts no write; a proposal counts none.
- Registry guard: `write-common.ts` is the only call site of `executeCommand` in the tool layer, and the P2-14 guard lists it. Mutants M2, M15 and M29 show the source and behaviour tests catch a handler that skips `write()` or forwards a quote.
- P3-14: the board is `ctx.boardId` and `ctx.boardKey`, set by the loop. Tools have no board argument (the strict schema refuses one). There is no delete or outbound tool, and the integration test offers unknown names and checks the offered tool names.
- P3-15: the model supplies only the quote string, and `ctx.commandContext` puts it on the actor next to the stored message the loop loaded. No other field of the model's reaches the actor. Forged `confirmed`, `requestMessage` and `confirmsUserRequest` fields on tools without the field are refused, or never forwarded when a handler is called directly.
- P3-22 A L3: every lookup has `board_id = $1`. The integration test makes 19 cross-board attempts across items, sprints, columns, members, links and memory. All are `not_found` and nothing is written on either board. M1 and M9 (dropping the board filter) are caught.
- P3-22 B L6: `taskName` comes from the loop; the table is enforced in `precheck`. M2, M3, M16, M17, M18, M19 and M26 are all caught.
- Rate-limit stop after 3: `rateLimited` is set only for the `rate_limited` code and counted per run. M13 (4 instead of 3) and M14 (flag dropped) are caught.

## Security reading (no HIGH or MEDIUM)
- **TOCTOU.** The lookup runs outside the transaction, but every id it returns goes into a command that reloads the row by `board_id` and id under the per-board lock. I checked `loadItems` (items.ts:124), the parent load (items.ts:366), the move column load (item-moves.ts:168), `loadMemoryEntry`, the link load (links.ts:154) and `sprintSetCapacity.load`. A version-guarded tool (all item tools, `update_sprint`, `start_sprint` and `complete_sprint`) also checks `expectedVersion` under the lock. The criteria ids read in the lookup are paired with the caller's `expectedVersion`. A change between lookup and command bumps the version, so it is a `version_conflict`, never a mis-keyed write. `set_sprint_capacity` has no version, but its command reloads the sprint and the member (role, live, active) under the lock.
- **Quote.** A tool can confirm only through `confirmsUserRequest` on the actor, and the grammar and target-set check run on the stored message in `approval.ts` (P3-15). A quote on a tool with no quote path is never forwarded (M15 and M29 prove it).
- **Per-task limits.** The sequential loop (tool calls of a step run in order) means `maxCreates` cannot race inside a run. A proposal later accepted by a person is a person's act, and the limit was already applied when it was proposed. The only tools that reach `item.create` are `create_item` in a task's row.
- **Errors and logs.** Command error messages are fixed text (I grepped `commandError(` for interpolated user text: only constants). Field messages pass an allow-list or become `invalid`. A version conflict returns `currentVersion` only. `internal` has no request id. Nothing in the 5 new files logs.

## LOW

**L1. A control character in a name argument makes the handler throw.** `schemas.ts:40` (`Name = z.string().trim().min(1).max(100)`), used by `BoardLookup.byName` and `member` in `write-common.ts:238-290`. Scenario: the model calls `move_item` with `column: "To\u0000Do"`, `assign_item` with `assignee: "a\u0000b"` or `update_sprint` with `sprint: "x\u0000"`. PostgreSQL refuses 0x00 in a text parameter, the lookup throws, and `execTool` returns `internal: "The tool failed. Do not retry it."` and calls `logError`. I confirmed this with a probe: all three calls gave `internal` and the run went on. No leak and no write, but the model is told something misleading, and a validation error is the right answer. Fix: refuse control characters in `Name` (the way `trimmedText` does with `CONTROL`), so it is `validation_failed` with the field named. The same schema is used by the read tools.

**L2. A tool-layer refusal does not count against the write limiter.** `write-common.ts:395-410` (`precheck`) and the lookups. A `not_found`, `ambiguous` or `not_allowed` is returned before `executeCommand`, so it is not an "attempt" in the sense of REQ-TOOL-04#3 and does not count toward the 25 per run, and it does not set `rateLimited`. A model can repeat such calls until the step limit or the token budget stops it. These are reads and cost no write, so this is a judgement call, not a defect. Fix (optional): one line in design 7.6 saying that attempts the tool layer refuses are not counted, or count `not_allowed` toward the run's refusal count.

**L3. Three behaviours are not pinned by any test (surviving mutants).**
- M4 and M27: dropping `archived_at IS NULL` from the sprint and column name lookup (`write-common.ts:246-249`). With an archived column named like a live one, the tool would then answer `ambiguous` or resolve to the archived row.
- M10: dropping `removed_at IS NULL` from the link lookup (`write-common.ts:297`). After link, unlink, link again, a second `unlink_items` without a type would find two rows (one removed) and answer `ambiguous`. I ran link, unlink, link, unlink against the current code and it works; only the guard is untested.
Fix: add an integration case for each (an archived column with the same name as a live one; link, unlink, link, unlink).

**L4. `next_sprint` and `backlog` are carry-over keywords before sprint names.** `write-sprints.ts:15, 62`. The keyword set is exact lower case. A sprint literally named "backlog" or "next_sprint" cannot be named as a carry-over target, and "Backlog" (capital) is looked up as a sprint and is `not_found` (or reaches a sprint named "Backlog"). This is documented in the notes and the design, and it fails safe. Fix (optional): when a keyword also matches a sprint name, say `ambiguous` instead of silently choosing the keyword, or put the hint in the `not_found` sentence.

**L5. Name matching is as case-insensitive as the database's `lower()`.** `write-common.ts:246`. In a database with the C locale, "Éclair" and "éclair" are different names; in a UTF-8 locale they are the same. So whether two sprints tie, and whether a model's spelling matches, depends on the deployment. It fails safe (`not_found` or `ambiguous`), and the notes say so. No fix needed beyond the note; the exact-spelling tie-break already makes the model's own spelling win.

**L6. "Interview always proposals" is carried over, not enforced.** Accepted by the task. `docs/plan.json` P3-29 does not mention the forced-proposal path in its acceptance. The orchestrator should add that line when it updates the plan, so it is not lost. Also noted: a budget error reaches the tool result and the stored message but the model never reads it in a prompt (the next guard ends the run); the rate-limit half is proved end to end.

## Tests
Real PostgreSQL, real pipeline and the fake model server. The only module mock in the integration test is a passthrough recorder around `executeCommand`, which keeps the real behaviour. The unit test replaces `executeCommand` and the pool at the module boundary, and says so; the integration file covers the real path for the same cases. 27 of 30 mutants are killed, and the three survivors are L3.

## Docs
Design 7.4 "As built (P3-23)" matches the code (names, the exact-spelling rule, role filter, keywords, `maxCreates` in events and proposals, the reason length of 200, the rate-limit stop). The file is CRLF throughout. `decisions.md` entries sit in `.agents/notes/P3-23-decisions.md`, as for P3-22, and the orchestrator copies them.
