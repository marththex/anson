# P1-20 review A, round 2 (after the fix round for reviewer B)

Verdict: approved. High 0, medium 0, low 1.

## Verification run
- `npm run verify`: pass (46 suites, 786 passed and 2 skipped, build ok).
- `npx jest test/integration/invites`: 32 passed. `npm run check:test-leftovers`: clean.
- No postgres or server process left running. No source files modified.

## Changes re-reviewed
- Preview limit (`security/rate-limit.ts`, `api/invites.ts:95`): `tokenPreview` is 60 per 15 min per IP, keyed `preview|<ip>`. It is a separate store entry from `tokenUse`, which stays 10 per 15 min and is still applied to accept and reset use. The preview cannot spend or refill the accept budget, and the preview bucket cannot be used to skip the accept limit, because each accept request still passes its own `tokenUse` check. The new test shows 60 previews, then a 201 accept, then a 429 on the 61st preview. The unit tables in rate-limit.test.ts cover the new row.
- `frameworkErrors` mapping (`app.ts:69-80, 99-106`): the 410 applies only when `isLinkTokenRoute(method, rawPath)` matches three anchored patterns (`GET /api/invites/<seg>`, `POST /api/invites/<seg>/accept`, `POST /api/auth/reset/<seg>`; the query string is stripped, `[^/]*` means one segment). Any other route, method or depth falls through to the previous 400/414 body, so it cannot hide framework errors elsewhere. The test confirms `/api/health/%FF` is not 410, and the existing bad-URL tests (`app.test.ts`, `security.int.test.ts`) still pass. The 410 body is the same `gone` body as a dead token, with `no-store` and the base security headers, so it adds no new distinguishable answer. These errors fire before routing hooks, so no DB work happens for them (same as the old 400).
- Email clash (`auth/invites.ts:140-150`): the field is chosen from the violated index name in the internal message only; the client gets `fields[0].path` of `email` or `username` and the fixed text, with no constraint name leaked. The claim still rolls back and the invite stays usable (tested).
- New tests cover the reset 422 path and the `linkOrigin` fallbacks (my earlier L3 and L4). The decisions.md entries match the code (the supersede note for the shared limit and the API shapes entry are consistent with the routes).
- My earlier L1 (invite from a since-deactivated creator) is deferred to P1-21 by the coordinator. Not counted.

## Findings

### LOW-1: a link holder can probe for an existing username or email (src/server/auth/invites.ts:143-149)
Reporting the clashing field tells whoever holds a valid invite whether a username or email is already registered. This needs a live invite plus the 10 per 15 min limit, and setup already behaves the same way, so it is accepted by the design's own error shape. If wanted, return one generic field-free message and let the form handle both. No change required for approval.
