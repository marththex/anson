# P2-26 review, round 2 (reviewer a)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW remaining (both minor, not blocking).

## Test results
- `npm run e2e`: run 1 (with build) 13 passed (34.2 s); run 2 30.9 s, 13 passed. No flakiness. `npm run check:test-leftovers` after each: "No test leftovers."
- `npm test -- src/web scripts`: 39 suites, 666 tests pass (was 660; new `embedded-pg.test.ts`, L1 test, rewritten `ItemRoute.test.tsx`).
- `npx jest src/web/features/item`: 0 "same key" and 0 "not wrapped in act" console errors.
- `npx eslint e2e scripts src/web`: clean. `prettier --check e2e scripts src/web AGENTS.md`: clean. `npm run typecheck`: clean.
- Scratch probes (spec files added under `e2e/`, run, and deleted; `git status` shows none left).

## Round-1 findings, re-checked
- **M1 fixed, re-proved.** `e2e/support/a11y.ts` `expectFocusRing` now asserts `outline-style === 'solid'`, width >= 2 and a contrast of at least 3:1 against the first opaque ancestor background. My probe set the outline on a Tab-focused link and ran the real helper: `none` fails (outline-style), `auto 1px` fails (outline-style), `1px solid #000` fails (outline-width), `2px solid #fefefe` fails (outline contrast), `2px dashed #000` fails (outline-style); the control `2px solid #000` on the light page passes. The unmodified app passes in light and dark. (A `<style>` injection is blocked by the app's CSP `style-src 'self'`, so the probe used the CSSOM instead.)
- **L1 fixed.** `itemApi.ts:201-207` resets `warned` when a field newly becomes unsaved; test "stays open once for field B although field A was already warned about" (`ItemDrawer.test.tsx:1393`).
- **L2 fixed; checked in a real browser.** The timer is gone; `hasEarlierEntry()` reads `history.state.idx` (React Router's position), and Close takes the Board fallback with `replace` when the idx is 0, missing or not a number. Probe against the built app (Chromium, seeded server): (1) in-app card click then Close goes back to `/b/DEMO/board`; (2) reload on the open drawer (state and idx survive the reload) then Close returns to the Board; (3) a pasted item URL typed into the same tab (state null) then Close goes to the Board; (4) a new tab opened on the item URL then Close goes to the Board; (5) two quick Escapes close once and end on the Board. The existing e2e drawer test (Escape, URL, focus back on the card) also passes. Unit tests use a mocked `navigate` and `window.history.state`, which is sensible for the three branches.
- **L3 fixed.** No console errors in the item suites.
- **L4 fixed.** `scripts/e2e-server.ts:142` makes `randomBytes(15).toString('base64url')` per start (empty when not seeded), passes it to the seed only through the child env, returns it as `E2eServer.demoPassword`; global setup puts it in `process.env` for the workers; nothing prints it. (`scripts/dev.ts` keeps its own documented dev constant; out of scope.)
- **L5 fixed.** Global setup gives both servers explicit `seedDemo`, `port`, `fakeLlmPort`; the failure path uses `allSettled`, logs stop failures and rethrows the original start error; teardown uses `allSettled` and throws an `AggregateError`.
- **L6 fixed.** `scripts/embedded-pg.test.ts` (4 tests): dead pid with and without label removed; own and running pids kept; names without a pid or not harness names kept; nothing outside the root touched.
- **L7 fixed.** `AGENTS.md` lines 42-43 describe `--seed-demo`, the two servers and the random password; JSDoc merged; `docs/decisions.md` updated.
- **L8 fixed.** `tabTo` presses Tab for real and is bounded (`max` presses, default 40; then a final `toBeFocused` with a 1 s timeout fails the test), so it cannot loop forever; a missing target fails by Playwright's own timeout. Used with 60 for the Complete dialog (focus wraps inside a modal dialog) and 10 for the Start dialog. The carry-over select is changed with ArrowDown/ArrowUp. The rank test asserts the status text `<key> moved.`. The no-self-announcement check comes after the watcher's own announcement (which only arrives after the 2 s join), and `FEW_SECONDS` is 5 s: both runs finished the live tests in about 2.6 s each, so there is a 2x margin.

## Remaining findings (LOW)
1. **Page-level starting points still use `.focus()`** (`backlog.spec.ts:87,119,150`, `board.spec.ts:94,132`). Activation, selection and dialog navigation are real key presses; only the first control of each path is focused by script. Acceptable.
2. **`expectFocusRing` background fallback** (`a11y.ts`): if no ancestor has an opaque background it assumes black or white from `color-scheme`. In the app `body` has an opaque `--bg`, so the fallback is never used; it is only a guard. No action needed.

## Regressions
None found: the drawer, Backlog, settings dialogs (`ModalDialog` default unchanged), Announcer, wizard spec and `smoke` inputs are unchanged by this round; all unit and e2e tests pass.
