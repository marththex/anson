# P1-24 re-review (fix round 1)

Scope: `src/web/pages/Setup.tsx`, `SetupComplete.tsx`, `Setup.test.tsx`, `src/web/features/wizard/WizardSteps.tsx`, `src/web/app/App.test.tsx`, `router.tsx`, the P1-24 decision entry.

Verification run (all foreground):
- `npx jest --selectProjects web`: 7 suites, 87 tests pass (was 81).
- `npx eslint src/web test/support/web-pages.ts`: clean. `npx prettier --check src/web`: clean.
- `npx tsc -p tsconfig.web.json --noEmit`: clean. `npx tsc -p tsconfig.test.json --noEmit`: clean (ignoring `zzprobe.int.test.ts`).
- `npm run build:web`: builds (`dist/web/assets/index-CIUh4B34.js`).

Result: 0 HIGH, 0 MEDIUM, 2 LOW. Approved.

## Previous findings

- M1 (App.test `/setup` row checked nothing): fixed. The row is removed from the `it.each` table. New test `renders the setup form at /setup` (`src/web/app/App.test.tsx:50`) answers by URL (`/api/setup/status` gives `needsSetup: true`, everything else 401) and asserts the "Setup code" label and the "Create admin account" button, which only exist on the form, not on the error state. It fails if the route is the old placeholder or the page is broken.
- L1 (malformed 200 stuck on Loading): fixed. `Setup.tsx:108-111` the `.catch` sets the error phase unless `stale()`. Test `shows the retry page for a malformed 200 body` returns non-JSON, so `status.value` is undefined and the throw is real; it asserts the focused heading and the "Try again" button.
- L2 (error and no-session pages did not take focus): fixed. Both use `<StepHeading focusOnMount>`; the no-session test asserts focus on "Admin account created".
- L3 (test gaps): fixed. New tests: no-session page with sign-in link, wizard 403 (ends at login, then home for a signed-in admin), wizard 500 to retry, 429 focus on the summary, bad email client check with focus and no POST, CSRF token used on a later request (`X-CSRF-Token: fresh-token`).
- L4 (weak storage test, misnamed test): fixed. The storage test spies on `Storage.prototype.setItem` and checks it was never called and both stores are empty; the non-admin test is renamed to "sends a signed-in non-admin through login on to the home page".
- L5 (201 `wizard` ignored): fixed. `Setup.tsx:206-211` uses `visibleStep(created.wizard.done, created.wizard.skipped)`; the no-session check comes first.

## New or remaining findings

### LOW

L1. `src/web/pages/Setup.tsx:86,101`: a 200 JSON body of the wrong shape, for example `{}` or a JSON string, passes the `.catch` guard and is read as `needsSetup` false (status) or as an unfinished wizard (wizard), which redirects to `/login` instead of showing the retry page. Only a body that is not JSON (undefined value) throws. Server and client are in the same repo, so this is unlikely; if wanted, check `typeof status.value?.needsSetup === 'boolean'` and `Array.isArray(wizard.value?.done)` and fall to the error phase.

L2. `src/web/pages/Setup.test.tsx`: the display-name-over-200 client check is still untested, and the CSRF test cannot tell `setCsrfToken(created.csrfToken)` from the `refresh()` that also sets the same token (both give the same observable behavior, so this is acceptable). `Setup.tsx:207` reads `created.wizard.done` without a guard; a server that omitted `wizard` would throw inside the submit handler (the server always sends it).

## Checks that still hold

- API bodies and statuses match `src/server/api/setup.ts` (201, 403 `forbidden`, 404, 422 per-field, 429 `retryAfterMs`); wizard GET is admin-only and 403 is handled.
- No wizard PUT is needed in Phase 1 (server saves progress with the admin); resume after reload is correct.
- Session and CSRF are picked up through `setCsrfToken` and `refresh()`.
- Accessibility: step headings, focus on the "Setup complete", error and no-session headings, text progress, linked errors, announcer, `new-password`.
- Security: code and password read from `FormData` only; nothing in state, storage or logs; the redirect target is a constant.
- React: effect cleanup aborts, stale responses ignored, `useLatest` on submit.
- Tests use roles and labels, no snapshots, mock only at `fetch`.
