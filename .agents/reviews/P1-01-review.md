# P1-01 review, round 2

Verdict: 0 HIGH, 0 MEDIUM, 4 LOW. Approved.

## Verified by running

- `rm -rf dist; npm ci` exit 0. `npm run verify` exit 0 (lint, typecheck, 100% line coverage vs 80% threshold, build). `npm run build` exit 0 (Vite 8.4.4 builds). `node dist/server/main.js` prints the not-implemented line and exits 0. dist holds `server/main.js`, `shared/index.js`, `web/`.
- Deliberate `any` makes verify fail (exit 1, lint). Deliberate `number = "x"` makes verify fail (exit 1, typecheck). Both reverted exactly (diff against backup clean).
- `npm run migrate` and `npm run test:e2e:smoke` print the "not implemented until P1-15 / P1-27" message and exit 1. P1-15 is the serve and migrate entry task in plan.json.
- A temporary web test with an extensionless import and a `.js` shared import passes `tsc -p tsconfig.test.json` and the Jest `web` project. The probe files were removed.

## Round 1 findings

- M1 resolved: `vite ^8.4.4`, `@vitejs/plugin-react ^6.3.1`, installed 8.4.4 and 6.3.1.
- M2 resolved: `migrate` stub added.
- M3 resolved: `tsconfig.test.json` uses ESNext with Bundler resolution.
- M4 resolved: outDir `dist`, rootDir `src`, so `dist/server/main.js` matches design 17. See L1 for a stale doc line.
- L1 (smoke stub id) and L3 (testMatch note) addressed. L2 (popover stubs) addressed: web-setup.ts now mentions popover.

## LOW

- L1. `AGENTS.md:38` still says "server to `dist/server` (tsc)". With outDir `dist`, tsc emits `dist/server/main.js` and `dist/shared/`. Reword to "server and shared to `dist/` (tsc; entry `dist/server/main.js`), web to `dist/web` (Vite)". `docs/design.md:27` and `:59` say the same; leave for the orchestrator or fix with a decisions note.
- L2. `package.json:78-80` `overrides` for `@babel/plugin-transform-runtime` is dead config. The package is absent from `package-lock.json` (grep: no match). Without the override a fresh `npm install --package-lock-only` on the full tree resolves cleanly (880-892 packages, no ERESOLVE), and `npm ci --dry-run` passes with the current lock. The decisions rationale (a conflict with an 8.0.0-rc peer) could not be reproduced. A `^7.29.0` pin on a package that is not used could silently block a legitimate 8.x later. Fix: remove the `overrides` block, run `npm install` to refresh the lock, re-run `npm ci` and `verify`, and drop the override sentence from the decisions entry. If kept, state the reproducible failure.
- L3. `docs/decisions.md`, the `migrate` stub entry has a typo: "`migrate``migrate`". Fix to "`migrate`".
- L4. `package.json` devDependencies: `vite` and `@vitejs/plugin-react` are appended out of alphabetical order after `typescript-eslint`. Cosmetic; move them into place.
