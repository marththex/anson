# P3-22 review A (round 1)

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 9 LOW.

## What was run

| Command | Result |
| --- | --- |
| `npx jest src/server/anson` | 16 suites, 323 tests passed |
| `npx jest test/integration/tools test/integration/context-fit test/integration/agent-loop` | 3 suites, 127 tests passed |
| `npm run lint` | passed (eslint and prettier) |
| `npm run typecheck` | passed |
| `npm run check:test-leftovers` | no leftovers |

`docs/design.md` is still fully CRLF (1,586 CRLF, 1,586 LF).

Mutations were run on a copy outside the repo (node_modules junctioned, removed with `rmdir`; copy deleted). 30 mutations, all of them killed except two, which the other test layer kills:

- Golden and forbidden: an extra tool `delete_item`, a `boardKey` argument on `get_item`, `update_item` running `member.setRole`, `get_retro` moved into `read`, and a templated or hostile description.
- Per-task subsets: `archive_item` added to `standup`, `request_tools` added to `draft`.
- Cap and size: cap 3→4, requests never counted, 6,000→9,000, 4,000→9,000, the 50% rule removed, "ask for everything together" always true, `get_retro` made grantable.
- Results: no untrusted wrapping, 25→50 rows, 8→80 calls, step spend ignored, no narrowing hint, `execTool` bypassing the access, results not logged.
- Pre-grant: substring match, no NFKC, no look-behind (killed by the ReDoS test).
- The loop seam (integration): tool names fixed at the first build, no step gate, no pre-grant rebuild, pre-grants counted as requests.
- Survivor: "pre-grants count toward the cap" survived the unit tests and died in the integration test (finding L2).

## Spec conformance (all checked, all conform)

- **Golden list.** The 41 names are written out by hand in the test and match design 7.4 name for name. The groups are exactly the group table (read 10, metrics 2, items 13, sprints 5, retro 3, helpers 5, plus `request_tools`, `get_retro` and `propose_style_guide`).
- **Chat start.** 13 tools (10 read, 2 metrics, `request_tools`). This matches the design's "(13 tools)". The acceptance wording "read, metrics and request_tools" means the two groups plus the meta-tool, so there is no discrepancy.
- **Per-task rows.** `TASK_TOOLS` equals the table for all 12 tasks. The per-task subsets are hand-written in the test, and no task has `request_tools` except `chat`.
- **Forbidden tools.** The assertion is real. It checks the tool-name words, every parameter name of every JSON Schema (no board, user, role, budget, provider, autonomy, tier, invite or secret parameter), and each listed command against `commandRegistry.ansonAllowed` (no `member.`, `autonomy.`, `budget.`, `board.`, `column.` or `schedule.` commands, and no delete). `propose_style_guide` is the only `jobOnly` tool and is asserted to be non-`ansonAllowed`.
- **Command cross-check.** Every `commands` entry exists in the production registry with `ansonAllowed: true`. The five commands of later tasks (`chart.pin`, `report.create`, `report.generate`, `retro.open`, `retro.setSummary`) are asserted absent for now. `mutates` is true exactly when `commands` is non-empty.
- **Size budgets.** `toolsTokens` is the loop's own count: one `tool_schema` segment of the canonical JSON, the same as `budget.ts:60`. Measured sizes:

  | Set | Estimated tokens |
  | --- | --- |
  | Chat start | 1,205 |
  | Largest task (`risk_check`) | 1,593 |
  | Largest group (`items`) | 1,588 |
  | Every group | 4,457 |

  Per-task sets are asserted at 4,000 or fewer, and every one of the 16 group combinations of a chat is checked against 4,000 (6,000 when every group is loaded).
- **Cap and refusal.** The cap is 3 requests. Both refused and granted requests count, and pre-grants do not. Refusal goes through `fixedPartFits`/`fixedPartMax` in `context-fit.ts`, which the builder now uses too, so there is one formula. `usable` is the same `usable(effective, maxOutputTokens)` as the builder.
- **Carry-overs.** All four are met: L11 (static schemas, runtime walk plus a TS AST scan with a "has teeth" test), P3-20 L5 (the `ToolAccess` seam, killed by the mutation of fixing names at the first build), P3-21 A (shared 50% rule, property test over window×notes×ratio×group, 16,384 case, plain refusal), and P3-21 B L2 (`StepResults`: 8 calls, 25% of usable, killed by mutation).
- **context-fit.int.test.ts window change.** The one test whose window went from 8,192 to 16,384 is the "counts with the calibration the loop passes" test, which only compares trimmed history lengths. The REQ-PROV-12#4 test (16,384 window, DEMO, 4 turns plus 2,048 output, fixed ≤ 6,000, tools ≤ 2,200) is untouched and still passes with the padded real tools. The guarantee is not weakened.

## Security (no HIGH or MEDIUM found)

- **Reaching an unlisted tool.** Reaching a tool outside the subset or grants is blocked:
  - `isToolName` uses `Object.hasOwn`, so `__proto__`, `constructor`, `toString`, case and Unicode variants are `unknown_tool`.
  - `registry.get` is a `Map`.
  - A fixed task's `admit` always answers `unknown_tool`.
  - `get_retro` and `propose_style_guide` are in the non-chat `task` group and cannot be granted.
  - After the cap, `admit` answers `tools_unavailable`.
- **Escalation by task.** Auto-grant cannot escalate past a task subset. Only `createChatToolAccess` grants, and only `CHAT_GROUPS`. A writer, triage or any other task gets `fixedToolAccess(TASK_TOOLS[task])`, and an unknown task name gets none.
- **Other boards.** No tool has a board parameter, and the tests assert that.
- **Pre-grant.** `pregrant.ts` is deterministic and linear: a single pass over word tokens, NFKC, `MAX_WORD` skip, and an item-key regex guarded by a look-behind. It adds tool definitions only, and the autonomy matrix and the command layer still decide what runs. A Viewer cannot start an Anson conversation under the design (the conversation routes are member-only), so keyword grants cannot give a Viewer write tools.
- **Wrapping.** `UserText.toJSON` goes through `untrusted()`, which escapes the framing tags (tested). The token cap cuts only the escaped string `head`.
- **Logging.** Args and results are never logged. `logError` receives only a fixed `Error` for a serialization failure. `ToolResultLog` lives in memory, is bounded at 2,000 entries, and each entry is capped at about 12k characters.

## Findings

### HIGH
None.

### MEDIUM
None.

### LOW

**L1. Wrapping of untrusted text is opt-in.** `src/server/anson/tools/exec.ts:63-69` (`UserText`) and `:130-142` (the `content` path of `shapeResult`).
- Scenario: a P3-24 read handler returns `{content: JSON.stringify({title: row.title})}`. The text reaches the model unwrapped, nothing catches it, and every existing test handler uses `content`. The acceptance says `execTool` wraps untrusted strings, but `execTool` cannot know which strings are untrusted.
- Fix: for tools that return board text, require the `value` path. For example, add `untrustedText: true` to the catalog entries of the read tools and make `shapeResult` reject `content` for them (or scan `content` for known item titles in tests). At the least, P3-24 must add one test per read tool asserting that every free-text field is `<untrusted …>`.

**L2. The unit test for "pre-grants do not count" does not bite.** `src/server/anson/tools/tools.test.ts:566-585`.
- Scenario: the mutation `load(wanted, true)` in `fit()` (`groups.ts:198`) survives the unit tests, because after the pre-grant the test makes 2 counted requests plus an `admit` of an already loaded group. Only `tools.int.test.ts:229` kills it.
- Fix: after the pre-grant, request three different groups (or `admit` a tool of each) and assert that all three are granted and that a fourth is `capped`.

**L3. Item keys, sprint names and UUIDs are not tied to the run's board in the schema.** `src/server/anson/tools/schemas.ts:22-31` (`ItemKey`, `Uuid`).
- Scenario: `get_item({key:"OTHER-5"})`, `get_retro({retroId:<uuid of another board>})` or `forget({memoryId:…})` pass the schema. The tools carry no board, so the handler must scope by the run's board. Nothing is wrong today because the handlers do not exist yet.
- Fix: carry this over to P3-23 and P3-24 as an explicit acceptance item, with a test per handler that a foreign key, retro id or memory id returns `not_found` (compare the key prefix with the board key, and scope every id lookup by `board_id`).

**L4. Production wiring depends on the caller passing `toolAccess`.** `src/server/anson/run.ts` (`makeAccess`, the `deps.toolAccess === undefined` branch).
- Scenario: a job or chat caller that forgets `RunDeps.toolAccess` gets `fixedToolAccess(task.tools)`, a caller-supplied list. That can be larger than the row in `TASK_TOOLS`, and a chat then never grows and never gets `request_tools`.
- Fix: P3-27 and the job tasks must build their `TaskSpec.tools` and `toolAccess` from `createAnsonToolAccess` (add a test where `runTask` for each production task name sees exactly `TASK_TOOLS[task]` at step 1). Optionally add a `strictTools` option that throws when `tools` is non-empty and `toolAccess` is missing.

**L5. A grant changes block 2, which is not documented, and the shared definition objects are not frozen.** `docs/design.md` (As built P3-22) and `src/server/anson/tools/catalog.ts` (`definitionCache`).
- Scenario: block 2 is sorted by name, so a granted group interleaves new tools. The provider's prefix cache is lost from the first changed byte, once per grant, and differs between runs with different pre-grants. This is acceptable, but the design says blocks 1 to 3 are stable and does not say that a grant is the exception. Separately, `toolDefinition()` and `registry.definitions()` hand out the same `parameters` object to every caller, and a future mutation would corrupt every prompt.
- Fix: add one sentence to the As-built block (a grant changes block 2 and costs one cache miss), and `Object.freeze` deeply or `structuredClone` in `toolDefinition`.

**L6. The design table and the code differ in a few parameters, and one test is a deliberate tripwire.** `docs/design.md` 7.4 table vs `schemas.ts:79` (`getSprintArgs`); `tools.test.ts:299-305` (`LATER_COMMANDS`).
- Scenario: the table says `get_sprint {id|'current'}` and the code takes `{sprint}`. `compute_metric` params and the write tools' `key` or name arguments are described only in the notes. The `LATER_COMMANDS` check asserts `commandRegistry.get(...)` is undefined, so the first command P3-23 lands will fail the test in an unrelated file.
- Fix: say so in the As-built block (`get_sprint` takes `sprint`: an id, a name or `current`), and have P3-23 delete the matching `LATER_COMMANDS` entry as part of its work (or change the assertion to "undefined or `ansonAllowed: true`").

**L7. `ToolResultLog` of `get_retro` and of truncated results.** `src/server/anson/tool-result-log.ts`.
- Scenario: the log keeps the full `get_retro` content in memory, while design 7.4 says the stored tool result is `{"redacted":"retro"}`. That is fine while the log is memory-only and per run, but a later task that persists the log would store retro text. Also, `values()` of a token-truncated result yields `{truncated, hint, head:"…"}`, so numbers inside `head` are invisible to the number check of P4. The run may be rejected falsely, but never passed falsely.
- Fix: add a `redact` flag to the entry (set for `get_retro`) and a comment that the log must not be persisted. Note for P4 that a `truncated` entry is not a source of numbers.

**L8. A test title overstates what it does.** `test/integration/tools.int.test.ts:183` ("loads a group with request_tools and refuses a tool that was never granted").
- Scenario: the body never makes a refused call. The refusal is covered by the cap test at line 204 and the window test at line 256.
- Fix: rename it, or add a call to an ungranted group after the cap.

**L9. The static schema scan is narrower than the runtime walk.** `tools.test.ts:1416-1590`.
- Scenario: the runtime walk checks `description`, `title`, `default`, `examples`, `enum` and `const`, but not property names. The AST scan checks `.describe/.enum/.literal` and `tool()` descriptions, but not computed property keys, `.default()` or `.meta()`. A schema such as `z.strictObject({[boardName]: z.string()})` would pass both.
- Fix: in the AST scan, flag every `ts.ComputedPropertyName` and any `.default(`, `.meta(` or `.regex(` call whose argument is not a literal, and walk `properties` names against `SAFE_ENUM`.

## Notes (not findings)

- The pre-grant item key is upper case only (`ans-12` does not pre-grant). This follows the design's `[A-Z][A-Z0-9]+-\d+`, and the model still gets the group by auto-grant.
- The "task-level limits inside a subset" (standup's `create_item` for tasks only, `commands` limited to the task's action types) and the draft fallback are correctly left to P3-23 and P3-27. The decisions note says so.
- REQ-CMD-01#2 (the spy test that every `mutates: true` tool reaches `executeCommand`) belongs to P3-23, when the handlers exist.
