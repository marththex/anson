# Phase 3 gate (2026-12-25, HEAD b1e875e)

| # | Step | Result | Key numbers |
|---|---|---|---|
| 1 | Initial git status | PASS | clean |
| 2 | npm run verify | PASS | exit 0; 219 suites; 7247 passed, 2 skipped; 96.41% lines, 90.87% branches, 95.96% funcs; no leftovers |
| 3 | Static checks | PASS | check:quickstart 3 commands ok; check:outbound clean; check:prod-deps 103 packages, none forbidden (run in a scratch copy) |
| 4 | Docker smoke (scripts/docker-smoke.sh) | PASS | exit 0, 55 s (image layers cached, content-identical); healthy, setup code in log, wizard smoke 5 passed, backup/restore counts equal, anson-smoke project removed |
| 5 | Playwright chromium (axe incl.) | PASS | 31 passed, 0 retries, 74 s; no axe violations at any impact |
| 6 | Ollama suite (qwen3:14b, context 16384) | PASS | 5 passed in 47 s, no retries |
| 7 | Screenshot review | PASS | no broken layout; three presentation points carried to P8-09 |
| 8 | Final git status | PASS | clean; no leftover containers or volumes |

Presentation points carried to P8-09: raw `<untrusted ...>` envelope visible in the chat tool-line disclosure; an empty "Anson:" line before tool notes in the interview transcript; centre-aligned, very long Backlog rows.
