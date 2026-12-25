# P3-21 review B (round 2, delta check)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW).

## What I ran
- `npx jest src/server/anson src/server/domain test/integration/context-fit test/integration/agent-loop`: 24 suites, 413 tests pass.
- `npm run lint`: clean. `npm run typecheck`: clean. `npm run check:test-leftovers`: "No test leftovers."
- `docs/design.md`: 0 LF-only lines (still CRLF).
- Mutations on a copy outside the repo (deleted afterwards). 14 killed, 2 survived (see L1 and L2 below).
  - **Killed:**
    - L1: `requestAt` computed over history plus transcript.
    - L2: the latest results not re-cut; the "tool results are too large" notice removed; the minimum cap raised.
    - L3: `cutUnits` made plain in `text-cut.ts`, `team-notes.ts` and `capToolResult`'s first cut.
    - L8: `createContextBuilder` ignoring `ContextRequest.calibration`; the `Object.hasOwn` lookup removed.
    - L4: the no-thread open mutation.
    - Drop limit off by one.
    - Round 1 survivors M16, M18 and M35: all now killed (L5 and L6 fixed).
  - **Survived:** see L1 and L2 below.

## Per-fix check
- **L1.** `requestAt = lastUserIndex(history)` is taken after `task.input` is pushed and before the transcript is appended.
  - The model always keeps the request: the drop loop stops at `most = requestAt`, and the last candidate slices from the request.
  - It is not duplicated: for a `request` trigger with a non-empty history, `task.input` is not pushed. A feedback turn stays after the request.
  - A request that cannot fit ends as `context_too_small`, and a test covers it.
- **L2.** After the drops, `elided.slice(most)` is re-capped at half, a quarter and so on, down to 25 tokens. `capToolResult` rebuilds a JSON object each time, so the content is always valid JSON (nested if it was already cut). `callId` is kept and the candidate goes through `repairToolPairs`, so a result stays with its call. Elided results are untouched. The notice names tool results when the transcript has any.
- **L3.** `cutUnits` backs off one unit when the cut falls between the halves of a surrogate pair, and leaves an already-lone surrogate alone. It is used in the notes label and in the first cut of `capToolResult`.
- **L4 residual (my judgment: LOW, not MEDIUM).** A run with no conversation now gets `CHANNEL_THREAD`: notes allowed, user turns wrapped. A request run with no thread and a Viewer asker would still get notes.
  - It cannot happen today: `runTask` has no production caller, and `type: 'request'` is built only in tests. In a no-thread run the history is empty, and the request is `task.input`, which stays plain.
  - Carry this to P3-27 and the Phase 4 task templates: a request run must either carry a conversation or an asker role.
  - The prompt rule that team notes are internal stays in place meanwhile.
- **L7.** The timing limit is 2,000 ms.
- **L8.**
  - The prompt wording covers `task.input`.
  - `Object.hasOwn` is used for both lookups.
  - `run.ts` passes `calibration` in the request. `createContextBuilder` prefers `input.calibration`, and the `ContextDeps` one is only the fallback.
- **P3-20 guarantees.** `run.ts` changes only by passing `calibration`, so repair, `forTarget` and the budget checks are unchanged.

## LOW
**L1. `src/server/anson/run.ts:~329` (mutation N10 survives).**
- Scenario: no test checks that the loop passes its own calibration to the builder. Removing `calibration` from the request leaves every test green.
- Fix: in an agent-loop test, give the loop a calibration instance with a ratio and assert the builder saw the same instance.

**L2. `src/server/anson/context-fit.ts` shrink loop (mutation N8 survives).**
- Scenario: the shrink step of `capToolResult` still uses the plain `slice` semantics when `cutUnits` is replaced. No test needs it to cut inside an emoji.
- Fix: add a case with content full of emoji and quotes.
- Impact: only a rare lone surrogate. This is a nit.
