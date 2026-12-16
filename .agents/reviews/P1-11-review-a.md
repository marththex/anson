# P1-11 re-review A, round 3 (scanner-based redact, pool password registration)

Verdict: approved. 0 HIGH, 0 MEDIUM, 3 LOW. (Round 2: 0/0/3; round 1: 0 HIGH, 1 MEDIUM, 6 LOW.)

Scope this round: src/server/security/redact.ts (rewritten value matching), src/server/db/pool.ts and pool.test.ts (password registration), the new tests, decisions.md round-2 entry. Earlier-round code (crypto, secrets file, SecretValue, Config) is unchanged and its conclusions stand.

## Verification run
- `npm test -- src/server`: 5 suites, 101 passed, 2 skipped (POSIX-only mode tests, skipped on Windows).
- `npx eslint src` clean, `npm run typecheck` clean, `prettier --check src docs` clean.

## redact.ts scanner review
Design: two bounded regexes find only a header name plus separator (`\{0,3}["']?` name, `[ \t]*[:=][ \t]*`; or a quoted name followed by a comma and a quote lookahead for rawHeaders pairs). The value is read by `valueEnd`: quoted string with backslash skipping, array with quoted strings inside (so `]` in a cookie string is safe), escaped-quote opener (up to three backslashes, found by `indexOf` of the same closer), else rest of line. Scanning resumes after each value (`re.lastIndex = max(end, start)`), and a closer that failed once is cached in `absent`, so an unterminated opener is never searched for again. Every position is read a bounded number of times, so it is linear. Input over `MAX_REDACT_LENGTH` (1 MiB) is cut and tagged `[truncated]` before any scanning; registered secrets are removed after masking. I could not find a way to make an unmasked value survive: unterminated or odd values fall back to masking to end of line, which errs toward over-redaction.

Correctness probes (throwaway probe deleted), all as expected:
- escaped quote inside a JSON value (`"Bearer a\"b"`) fully masked; 1, 2 and 3 levels of JSON-in-JSON escaping masked; pretty-printed multi-line `set-cookie` arrays (including a `]` inside a cookie string) masked; single-quoted pseudo-JSON; `=` and `:` separators with spaces, tabs or none; CRLF; flat `rawHeaders` text and `redactDeep` arrays; header arrays for Authorization; unterminated quote and array fall back to end of line; several headers on one line; registered secret removed; seven sentinel leak checks (LEAKA to LEAKI) none leaked.
- Performance at the 1 MiB cap on 22 adversarial shapes (pure backslash runs, backslash-quote runs, `authorization: \"x ` repeated, three-backslash openers, unterminated and closed arrays, quote and apostrophe spam, repeated names, colon spam, pair spam, 1 MiB of whitespace after a name, a 5 MiB plain string): each 1 to 12 ms. A registered secret placed after the cap is dropped with the tail, and the result ends in `[truncated]`.
- Behavior changes from the rewrite (acceptable): the separator no longer spans newlines (`Authorization:\nBearer x` is not matched); oversize text loses its tail instead of being scanned; `x-authorization:` is still over-masked (safe side).

## pool.ts and pool.test.ts
`createPool` registers the URL password raw and percent-decoded before creating the pool, inside a try/catch (an unparseable URL or malformed `%` escape cannot throw; the raw value is registered first). Passwords under 4 characters are ignored by `registerSecret` as documented. Tests cover raw and decoded forms in `redact` output, a URL without a password, and an unparseable URL, and end the pools. This resolves round-2 LOW 1.

## LOW (do not block)
1. Registered pool passwords are never unregistered (process lifetime); harmless for a long-running server, but a test or rotation that creates many pools with different passwords accumulates entries. `registerSecret` returns an unregister function that `createPool` discards.
2. `[redacted]` (redact.ts) versus `[Redacted]` (pino censor) are still two spellings; design-faithful and recorded.
3. The POSIX-only 0600 and chmod-tighten tests are skipped on Windows, so only Linux CI proves the file mode. Also note `redact` silently truncating over 1 MiB is a deliberate trade and is documented in the decisions entry; callers that log very large bodies will lose the tail.
