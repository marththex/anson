# P1-20 review B, round 2 (fix round 1)

Verdict: 0 high, 0 medium, 1 low. Approved.

Verified by running:
- `npm run verify` passed (46 suites, 786 tests, build).
- The integration project ran 3 times in a row, each followed by `check:test-leftovers`. All three runs passed (13 suites, 260 tests each) and each leftover check printed "No test leftovers." No flake seen.
- Throwaway probes (deleted afterwards, no source touched). No postgres process is left running.

## Round 1 findings
- **M1 fixed.**
  - `GET /api/invites/:token` now uses `tokenPreview` (60 per 15 min per IP). Its bucket key is `preview|<ip>`, separate from `tokenUse`.
  - The test sends 60 previews, then accepts (201), then the 61st preview gets 429 with `Retry-After`.
  - Probe: 61 previews, then a reset use from the same IP gave 410, not 429, so the buckets are separate.
  - `rate-limit.test.ts` covers the limits table and the per-IP keying.
- **L1 fixed.**
  - `frameworkErrors` in `app.ts` maps 414 and 400 to the 410 `gone` body, judged by method and raw path. Only `GET /api/invites/<x>`, `POST /api/invites/<x>/accept` and `POST /api/auth/reset/<x>` match.
  - Probe, 10 000-character, `%FF`, `%`, `%zz` and unicode tokens: all three routes returned 410.
  - Probe, neighbouring routes: `/api/admin/%FF`, `/api/auth/login/%FF`, `GET /api/invites/%FF/accept` and `POST /api/invites/%FF` still return 400 `validation_failed`.
  - The one case left unmapped is a 10 000-character token on a non-matching shape, where the 414 stays as before. This is correct.
  - The mapping cannot swallow errors elsewhere. It runs only for framework-level errors, and the regexes are anchored and use `[^/]*`.
- **L2 and L4 fixed.**
  - The field is chosen from the violated index name (`users_email_lower_key`, which exists in the migration).
  - Probe: a taken email gave `[{path:'email'}]`, a taken username gave `[{path:'username'}]`, and the invite stayed open and was usable afterwards.
  - A test covers the email clash.
- **L3 fixed.** decisions.md now lists the shapes for all six endpoints (status codes, bodies, the strict bodies, no reset preview, no list endpoint, path prefix dropped), and the tokenPreview entry says it supersedes the earlier sentence.

## Re-run probes
- Parallel accept: one 201 and five 410. Parallel reset: one 200 and five 410.
- Four invites accepted with the same username: one 201, three 422, and three invites left open.
- No token appears in the logs.
- Spoofed Referer, Origin, `X-Forwarded-*` and Host headers never produced an attacker link. The link was the public URL or a 403.

## LOW
- L5. `src/server/auth/invites.ts` chooses the clashing field by checking whether the `mapPgError` message contains `users_email_lower_key`. That ties it to the message text and to the index name. A test pins the behavior, so a change would be caught. Optional fix: have `mapPgError` or `tryQuery` expose the constraint name.
