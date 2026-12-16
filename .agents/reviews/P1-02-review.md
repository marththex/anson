# P1-02 re-review: ESLint boundary and guard rules

Verdict: 0 HIGH, 0 MEDIUM, 1 LOW. Approved.

## Verification run
- `npm test -- scripts/lint-rules`: 19 tests pass (up from 13).
- `npm run lint`: ESLint and Prettier both clean. The compose.yaml Prettier warning is gone.
- `npx eslint .`: clean. `npm run typecheck`: clean. `npm run test:cov`: 22 tests pass, 100% lines.
- `npm ci --dry-run`: succeeds.
- Probe files under src/ (removed afterwards, `git status src` clean). Every guard fired:
  - Dynamic `import('../../web/...')` and `import('../../web')` in server code, including server tests and `clock.ts`.
  - Dynamic `import('../../server/...')` in web code. `import('../../shared/...')` stays silent in web.
  - Dynamic import of server and of web in shared code.
  - Bare static `'../../server'` in web and `'../server'` in shared are now caught.
  - `import('./server-utils.js')` is not a false positive.
  - `import.meta`, `Date.now()`, `new Date()`, `toMatchSnapshot` and `toMatchInlineSnapshot` still behave as before.
  - `clock.ts` may use `Date.now()` but not `import.meta`.

## Prior findings
- MEDIUM, dynamic `import()` bypass: fixed with per-layer `ImportExpression` selectors, plus fixtures and tests.
- LOW 1 to 4 fixed:
  - Bare directory patterns were added.
  - The alias limits are documented in the config comment.
  - New fixtures and tests cover inline snapshots, shared -> server, and the other gaps.
  - The main.ts comment was fixed.
- LOW 5, `**/server/**` matching unrelated package paths, is left as is.

## Findings
### LOW
1. Static-import patterns `**/server` and `**/web` can match unrelated package subpaths such as `react-dom/server`. This is left as is and is not an issue in the current code.
