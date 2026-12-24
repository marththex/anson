# P3-07 re-review A (fix round 1)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 4 LOW, none blocking).

Run: `npx jest src/server/providers` gives 7 suites and 548 tests, all green. eslint and prettier are clean on `src/server/providers`, `test/support` and `docs/design.md`. I re-ran my probes and mutations on a throwaway copy in the OS temp dir (deleted; `node_modules` is intact). No DB tests or verify.

## Status of the earlier findings

| ID | Result |
|---|---|
| M1 | **Fixed.** Probe through the real client and the fake server: `Item 'rs_123' of type 'reasoning' was provided without its required following item`, `Invalid 'input[2].encrypted_content'…`, a pass-back message whose `param` is `input[1].encrypted_content`, and `Invalid parameter: 'input[1]'; Reasoning items must be…` each give 1 request, no handler call, and the next call still sends `reasoning` and `include`. Real effort wording (`Unsupported parameter: 'reasoning.effort'…`, `Unknown parameter: 'reasoning'.`) still retries and records the tier. New negative tests assert the same through the client (including "next call still sends the effort"). |
| L1 | **Fixed.** `EFFORT_MENTIONS` is exported, and a `NAMING` wording table runs through the client for every entry. A guard test requires each mention to appear in some wording. Mutations: dropping `reasoning_effort` fails 1 test, dropping `parameter: reasoning` fails 1, and re-adding a bare `encrypted_content` or `'reasoning'` fails 1 and 2. |
| L2 | **Fixed.** `inputItems` sends reasoning only when the turn has text or calls (`responses.ts:90-101`). Removing the guard fails 1 test. |
| L3 | Accepted as a documented limit. The carry-over is a P6-07 acceptance line in `plan.json` and `plan.md` (live Responses provider, interleaved reasoning/text/calls). |
| L4 | **Fixed**, with one note (L3 below). `hasErrorPayload` is in `errors.ts`: only a non-empty object or string counts. Probe: a Responses reply with `status:'completed'` and `error:false` or `error:{}` now parses as a normal reply. |
| L5 | **Fixed.** `tool-args.ts` holds `parseToolArguments` and `argumentsText`; both adapters use it. The message now reads "is not available". |
| L6 | **Fixed** (code comment and design 9.3 sentence). |
| L7 | **Fixed** (`it.each`). |

Chat Completions behaviour under `hasErrorPayload` (the coordinator's question): `error: {message}` and `error: 'text'` still give `provider_error` with a redacted prefix (probe). `error: null`, `false` and `{}` no longer count. A Chat reply with `error:{}` and valid `choices` now parses as a success (it was a hard error before), and `error:{}` with no choices gives `provider_bad_output`. That is the intended, safer reading. No existing test regressed (the 548 tests pass). An `error: true` or numeric value is no longer classified as a provider error; it falls to `provider_bad_output` when there are no choices. That is harmless.

## New findings (all LOW)

**L1. The mention `'reasoning' is not supported` can still match a pass-back-adjacent message.**
`responses.ts` `EFFORT_MENTIONS`, last entry. Probe: `Input item type 'reasoning' is not supported by this model.` (plausible from a compatible server that cannot take reasoning input items) matches it. It is read as parameter-level via the "not supported" cue, so the client retries without the field, remembers it in memory and calls the handler, which persists `reasoning_effort_supported=false` for the tier. That is the same class as the earlier M1, but it needs a server that rejects reasoning input items it never produced (we only send back items that carried `encrypted_content`), so I rate it LOW. Fix: anchor it as `parameter 'reasoning' is not supported` or `'reasoning' parameter is not supported`, or drop it. The `NAMING` table entry `'reasoning' is not supported by this model` would change with it.

**L2. Azure-style wording is not caught (under-trigger).**
`Unrecognized request argument supplied: reasoning` (the Responses analogue of the `…: reasoning_effort` message the Chat table uses) names the field with no `parameter:` anchor, so no fallback happens and the call fails hard. Consider adding `argument supplied: reasoning`. Cheap, and it fits the same "name the request field" rule.

**L3. `hasErrorPayload` has no direct tests.**
The only new case I found is a `status:'failed'` with `error:{}` (`responses.test.ts` ~582). Nothing pins that a `completed` reply with `error:false`, `error:{}` or `error:""` parses as success on either adapter, or that Chat `error:{}` plus choices succeeds. A small table in each adapter test would lock the L4 fix.

**L4. Process note.**
`docs/plan.json` and `docs/plan.md` were edited (the P6-07 carry-over). AGENTS.md says to change them only when the orchestrator asks. Confirm that this was asked for. The edit itself is one added acceptance line.
