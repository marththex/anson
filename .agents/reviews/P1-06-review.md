# P1-06 re-review: Shared primitives (Result, errors, Clock)

Scope: src/shared/*, eslint.config.js, scripts/lint-rules.test.ts, and the P1-02 and P1-06 entries in docs/decisions.md.

## Verification run
- `npm test -- src/shared`: 3 suites, 35 tests pass.
- `npm run typecheck`: passes.
- `npm run verify`: exit 0. `npm run test:cov`: 55 tests pass, coverage 100% on src/shared.
- `npx eslint src/shared`: clean.
- Probe: a temporary src/shared/zz_probe.ts with `new Date()` and `Date.now()` is now rejected by eslint (2 errors, "Use the injected Clock ..."). The probe was removed afterwards. src/shared/clock.ts itself is not flagged.

## Acceptance criteria
All three met. 24 codes match design 5.4, httpStatusFor is tested for every code, Result defaults to CommandError, Clock/systemClock/fakeClock/advance are tested, exports are named, and shared imports nothing from server or web.

## Previous findings
- MEDIUM (clock guard vacuous in shared): fixed. The guard applies to src/shared/** (tests excluded), with an exemption only for src/shared/clock.ts. The stale src/server/clock.ts block is removed. The lint-rules tests now cover the implementation file (not flagged) and another shared file (flagged). The P1-02 decision is updated.
- LOW (fakeClock invalid input): fixed. It throws RangeError for an invalid start, advance or set, and the tests cover this.
- LOW (systemClock test): fixed. It brackets the result between Date.now() before and after.

## Remaining
No HIGH, MEDIUM or LOW findings. Note only: a file named clock.ts elsewhere in shared would also be exempt, which is acceptable.

## Verdict
Approved. HIGH 0, MEDIUM 0, LOW 0.
