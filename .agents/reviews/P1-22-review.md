# P1-22 re-review (fix round 1)

Verdict: approved (0 high, 0 medium, 7 low).

## Verification run (foreground, web scope only)
- `npm test -- src/web`: 3 suites, 17 tests, all pass.
- `npx eslint src/web`: clean. `npx prettier --check src/web`: clean.
- `npx tsc -p tsconfig.web.json --noEmit` and `npx tsc -p tsconfig.test.json --noEmit`: clean.
- `npm run build:web`: succeeds.

## Fixed since the first review
- M1 fixed: `src/web/testing/polyfills.test.ts` is gone; the TextEncoder/TextDecoder polyfill is in `test/support/web-setup.ts` (runs before every web test file), and nothing references the old file. No duplicate test registration.
- M2 fixed: `src/web/app/auth.tsx` `apply` signs out only on `unauthenticated`; other errors keep a signed-in state or move to `{status: 'error'}`. `router.tsx` renders "Cannot reach Anson" with an alert and a Retry button on `/` and `/settings/:tab`. `App.test.tsx` covers a 500 then a network failure then success through two Retry clicks, and checks the login heading never shows.
- L1 fixed: a 200 with a missing `csrfToken` or `user` is treated as an error state instead of throwing.

No new problems found in the changed code (the Retry path keeps the "error" state while the request runs, and a later 401 correctly redirects to login).

## Remaining LOW (skipped by the coordinator, not blocking)
- L2. `src/web/api/client.ts:62` abort rethrows while every other failure returns a `Result`; document it on `request`.
- L3. `src/web/components/Announcer.tsx:63,71` alert text is never cleared and polite line keys repeat, so identical repeated messages are not re-announced.
- L4. `Announcer.announce(message: string)` accepts any string; "never retro text" is only a comment. Use a template table or branded type when `useBoardStream` lands.
- L5. `src/web/api/fakeResponse.ts` is test-only code in the production source tree; move to `src/web/testing/`.
- L6. `src/web/app/App.tsx` has no test (skip link, `header` and `main` landmarks); no test that `AuthProvider` passes the session `csrfToken` to the shared `api`; the unmount tests in `Announcer.test.tsx` and `client.test.tsx` assert on `console.error`, which React 19 does not emit, so they would pass without the cleanup (assert `jest.getTimerCount()` is 0 instead).
- L7. `/settings/<unknown>` renders a Settings page instead of Not found (design 16.2 lists account, users, models, voice); the Loading placeholder has no heading.
- L8. Nothing moves focus to `main` or the `h1` after navigation.
