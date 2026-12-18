# P1-23 re-review (fix round 2)

Scope: src/web/pages (Login, InviteAccept, ResetPassword and tests), src/web/components/FormParts.tsx, src/web/app/auth.tsx, router.tsx, global.css, test/support/web-pages.ts, the P1-23 decisions entries. P1-21 is out of scope.

Verification run (all foreground):
- `npx jest --selectProjects web`: 6 suites, 69 tests pass.
- `npx eslint src/web test/support/web-pages.ts`: clean.
- `npx prettier --check src/web test/support/web-pages.ts`: clean.
- `npx tsc -p tsconfig.web.json --noEmit`: clean.
- `npx tsc -p tsconfig.test.json --noEmit`: clean (this covers test/support/web-pages.ts).
- `npm run build:web`: succeeds. The bundle contains no `renderPublic` or testing-library code.

## Status

- M1 (round 1: `safeNext` could return `//evil.com` for dot-segment input): fixed. The rebuilt target is now checked for a leading `//` or a backslash and falls back to `/`. I ran a bypass battery against a copy of the function (the same code, run in Node with origin `http://localhost:3000`):
  - Return `/`: `/.//evil.com`, `/..//evil.com`, `/a/..//evil.com`, `/%2e//evil.com`, `/%2E%2E//evil.com`, `/././/evil.com`, `/x/../..//evil.com`, `/.`, `/..`, `/./`, and the ideographic space `/U+3000/evil.com`.
  - Safe same-origin values (a percent-encoded or fragment/query-only path, never a host): `/.%2f/evil.com`, `/%2e%2f/evil.com`, `/%2F/evil.com`, `/%2f%2fevil.com` and `/%5Cevil.com` (each stays a literal path with percent escapes). Also `/?next=//evil.com` and `/#//evil.com`. Also the RLO U+202E, NEL U+0085, U+180E, U+200B and fullwidth solidus U+FF0F cases, which the URL parser percent-encodes into a path segment.
  - Earlier cases still rejected: TAB/CR/LF, backslashes, `//`, `///`, `https://...`, `javascript:`.
  - Normal paths are kept: `/ok?a=1#h` is unchanged and `/a/./b/../c` becomes `/a/c`.
  No bypass found. The table test now includes the dot-segment, encoded dot-segment, mixed and parent-segment cases (Login.test.tsx:33-36).
- Helper move: `src/web/pages/testSupport.tsx` is gone; `test/support/web-pages.ts` (createElement, no JSX) is imported only by the three page tests. It is outside `collectCoverageFrom` (`src/**` only), covered by `tsconfig.test.json` (`test/**/*.ts`) and by the eslint `test/**` globs, and the jest `web` project only matches `src/web/**/*.test.*`, so it is not run as a test. It is not in the production bundle. Satisfactory.
- ResetPassword is keyed by token (ResetPassword.tsx:20-25). Fixed.
- Display-name message: updated. Fixed.
- L7 (no `?next=` on the `Home` and `Settings` redirects to `/login`, router.tsx) was skipped by choice and remains the only open item, LOW. Not blocking.

## HIGH (0)
None.

## MEDIUM (0)
None.

## LOW (1)
- L1. `Home` and `Settings` redirect signed-out users to `/login` without `?next=`, so the login `next` support is not used by any in-app redirect yet (src/web/app/router.tsx, `Home` and `Settings`). Add an encoded `?next=` when the settings tabs land.
