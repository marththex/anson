# P3-23 review A (round 2)

Verdict: **approved: 0 HIGH, 0 MEDIUM, 0 LOW.** Every round-1 finding is fixed, and the fix tests bite.

## Runs
- `npx jest test/integration/write-tools src/server/anson`: 18 suites, 449 tests, pass.
- `npm run lint`: exit 0. `npm run typecheck`: exit 0. `npm run check:test-leftovers`: no leftovers (also after the mutation runs).
- `docs/design.md`: 1588 lines, all CRLF (`file` reports CRLF line terminators; the diff is the same 2 added lines).

## Fixes checked (mutations on a copy in a new, uniquely named folder, junction removed and copy deleted)
Each mutant was run against `write-tools` integration plus `write.test.ts` (106 tests).
- **M1, reverse unlink.** Removing the reverse disjunct in `write-common.ts` `link()` now fails 1 test; removing the `type` filter fails 2. The new tests (`write-tools.int.test.ts:1264` onward) cover swapped with and without type, ambiguous and wrong type. Fixed.
- **L3, member lookup.** Removing `m.role IN ('owner','member')` fails 2 tests; removing `m.removed_at IS NULL` fails 2. The viewer and removed-member name-clash tests bite. Fixed.
- **L4, interview.** Emptying the `interview` `create_item` forbid list fails 2 tests. Fixed.
- **L5, forged quote on all handlers.** Forwarding the quote from `comment_on_item`, `set_item_sprint`, `link_items`, `remember` and `set_sprint_capacity` each fails 1 test (these all survived in round 1). Fixed.
- **L6, `archiveChildren: false`.** Removing the `!== false` exemption fails 2 tests; replacing it with a looser test fails 11 (`null`-style loosening) or 1 (`Boolean(args[k])`). Fixed.

## Regression check on the L6 exemption
`refusalOf` exempts only the literal boolean `false` (`args[k] !== false`, `task-limits.ts:133`). A string `"false"`, `0`, `null`, `""` or any other value is still refused. Only `archiveChildren` is a boolean, and its schema is `z.boolean()` in a strict object, so `"false"` or `0` never reaches the handler from a model. `sprint` and `assignee` are strings in their schemas, so a `false` there is a `validation_failed` before the handler, and a direct call with `false` there would be dropped by the command's own input schema. The command default for `archiveChildren` is off, so the exemption sets nothing. No bypass.

## The interview "always proposals" carry-over (acceptable)
- It is not enforced at the tool layer, which is right today: the pipeline has no way to force a proposal for one run (triggers are `request`, `schedule`, `event`; the gate reads only the matrix), and a tool-layer flag would be a second way around the matrix.
- No interview task can run before P3-29: no code in `src/server` creates a task named `interview` (the name exists only in the `TASK_TOOLS` table and the limit table), and `docs/plan.json` P3-29 (depends on P3-28, status todo) owns "all outputs are proposals even in Autopilot" with an integration test for it. Until then nothing starts such a run.
- It is written down in the design (the P3-23 paragraph says the interview task must add the forced-proposal path to the pipeline) and in the decisions note. Orchestrator action: make sure the P3-29 acceptance line stays and that the pipeline change is part of P3-29's files (its file list does not name `src/server/commands`, so add it when P3-29 starts).
- Residual risk if someone starts an `interview` run before P3-29: its `create_item` would follow the matrix (a `create_task` could apply in Autopilot). Not reachable now.

## Round-1 LOW items
- L2 (budget error not read by a model): accepted with a decision line, as the coder says.
- L6 small points: (a) fixed above; (b) and (c) were observations that needed no change; (d) merging `.agents/notes/P3-23-decisions.md` into `docs/decisions.md` is still an orchestrator step at commit.
