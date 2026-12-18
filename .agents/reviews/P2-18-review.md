# P2-18 re-review (fix round 1)

Verdict: approved (0 HIGH, 0 MEDIUM, 0 LOW). No new findings.

## Commands run (foreground)
- `npx prettier --check src/web test/fixtures package.json`: pass.
- `npm test -- src/web/lib/markdown`: pass, 100 tests (up from 99).
- `npx jest --selectProjects web`: pass, 12 suites, 219 tests.
- `npx eslint src/web`: clean.
- `npx tsc -p tsconfig.web.json --noEmit`: clean.

## Fixes checked
- **HIGH (fixture formatting):** fixed. `test/fixtures/xss-corpus.json` now passes prettier.
- **L1 (protocol-relative links):** fixed. The `isSafeUrl` doc comment in `src/web/lib/markdown.ts` now says protocol-relative `//host` links are external and allowed by REQ-SEC-01. `markdown.test.ts:92-98` asserts that `[a](//evil.example/x)` keeps its href, gets `rel="noopener noreferrer nofollow"` and has no `target`.
- **L2 (innerHTML guard):** fixed. `Markdown.test.tsx` now flags `dangerouslySetInnerHTML`, `.innerHTML =`, `.outerHTML =` and `insertAdjacentHTML` in non-test files under `src/web`, and expects only `Markdown.tsx`.
- **L3 (size guard):** recorded in `docs/decisions.md` as a P2-18 entry: no input-size guard, 180 KB table about 1.4 s, nesting capped, callers should cap input.
- **decisions.md encoding:** the file decodes as strict UTF-8 and has no U+FFFD. Both P2-18 entries use the `2026-12-18 — P2-18:` format with a real em dash. Git's CRLF warning on this file was already there.

No source files were modified and no processes are left running. The earlier throwaway attack tests are already deleted.
