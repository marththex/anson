# P1-16 review B (round 2)

Commands run: `npm run verify` (exit 0, 37 suites, 597 tests, build ok), `npx jest test/integration` (9 suites, 151 tests pass), `npm run check:test-leftovers` (clean). No postgres or node process of mine remains; probe scripts were deleted.

Totals: HIGH 0, MEDIUM 0, LOW 1.

## Round 1 findings

- H1 (CSRF bypass via percent-encoded path): fixed. `registerCsrf` no longer reads the URL; every non-safe method is checked, with the only exemption being route config `PRE_SESSION_CONFIG` that is also in `PRE_SESSION_ENDPOINTS` by method and pattern. Probe with a session cookie and no token: `/%61pi/x/1`, `/api/%78/1`, `/api/x/1;a=b`, `/other`, an unmatched `DELETE`, and the unknown verb `PROPFIND` all return 403 csrf_failed. A route that carries the config but is not in the list (`/api/other/login`) is protected like any other (403 with a session cookie, 403 without a same-origin Origin). Encoded spellings of the pre-session routes still match by pattern. Tests added in `csrf.test.ts` and `security.int.test.ts` (`/%61pi/...`, `/api/auth/%6cogin`).
- M1 (headers missing on early rejections): fixed. The headers hook is now the first security hook; Host 403, CSRF 403, static-path Host 403 and the framework bad-URL 400 (`/%zz`) all carry CSP and `X-Frame-Options: DENY` in the probe; 404, 200, 429 still do.
- M2 (CSRF/session ordering contract): fixed. `csrfTokenFor` and the now-async `rateLimit.identify` can share one `perRequest` memoized lookup; probe confirms one lookup per request across the CSRF hook and the rate-limit key (lookups=1), and zero when Host or Origin rejects first. Contract documented in `csrf.ts` and `docs/decisions.md`; `perRequest` has a unit test.

## LOW

- L1 (carried over, was L1 and L3). `rate-limit.ts` applies limits in `preHandler`, so requests rejected earlier (Host 403, CSRF 403, schema or body-parse failures) do not count against the global or per-route limits. Acceptable for the design (the rejected requests do nothing), but say so in `docs/decisions.md`. Also `isApiPath` is still duplicated in `app.ts` for the SPA fallback only, which is harmless.

## Notes

- Fail-open caveat for P1-18: a pre-session route that forgets `config: PRE_SESSION_CONFIG` gets no Origin check when the caller has no session (nothing to forge) and a CSRF token demand when it has one. P1-18 should add a test per route.
