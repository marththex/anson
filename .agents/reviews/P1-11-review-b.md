# P1-11 re-review B, round 3 (security, concurrency, failure modes)

Scope: `src/server/security/`, `src/server/config.ts` and its test, `src/server/logging.ts`, `src/server/db/pool.ts` (URL password registration), and the P1-11 entries in `docs/decisions.md`. `scripts/` ignored.

Verdict: APPROVED. HIGH 0, MEDIUM 0, LOW 4.

## Verification run

- `npm test -- src/server`: 5 suites, 101 passed, 2 skipped (Windows-only variants). `npx eslint src`, `npm run typecheck` and `prettier --check` are clean.
- Rounds 1 and 2 checks still hold: the config and `SecretValue` leak probes were not re-run this round (the files did not change in a way that affects them); the Linux race run from round 2 was not repeated because `secrets.ts` is unchanged since then.
- Previous MEDIUM M1 (quadratic `redact`) is fixed. The same probe (`authorization:\"` plus 200,000 backslashes) now takes 3 ms (it took about 0.9 s at 40,000 before). The regexes only locate a header name and separator, with bounded repetition. A hand-written scanner reads the value, resumes after each value, and remembers closers that were not found.
- New adversarial inputs against the scanner, each 170,000 to 2,000,000 characters, all finished in 0 to 6 ms:
  - 20,000 headers, each on its own line and all on one line
  - repeated unterminated `"` and unterminated `[ "` values, with and without newlines
  - alternating `"` and `'` runs, with and without a header in front
  - mixed escaped closers (`\"`, `\\"`, `\\\'`)
  - a flood of every header name, `["authorization",` pair floods in double and single quotes
  - nested `set-cookie: ["` repeated, `["\` repeated, and `"cookie":\\\"` repeated
  - a 2,000,000-character value (cut at 1 MiB with a `[truncated]` marker)
  - a 900,000-character pseudo-random mix of all of the above tokens
- A differential fuzz of 60,000 inputs (1 to 4 headers each, 11 formats including escaped JSON, pretty arrays and flat pair arrays, random quote, bracket, backslash and newline noise around them) found 0 cases where a secret value survived.
- Round 1 and 2 masking cases still mask: multi-line and inline `set-cookie` arrays, escaped and double and triple escaped header JSON, `rawHeaders` (`redact` and `redactDeep`, compact and pretty), CRLF plain headers, `key=value` forms, single-quoted values and escaped quotes inside values.
- `createPool` registers the URL password raw and URL-decoded, inside a `try`, so a malformed URL only skips registration. The raw value is registered before the decode can throw.

## LOW

1. Four or more levels of JSON escaping are not recognized (`\\\\"cookie\\\\":\\\\"SECRETX\\\\"` left the value in the clear). The scanner caps the backslash run at 3. Registered secrets are still removed in that case.
2. `Authorization:\n Bearer X` (value on the next line) is no longer consumed: the separator now allows only spaces and tabs, so the output is `Authorization:[redacted]` followed by the unmasked next line. Header folding is obsolete and the pretty-printed JSON forms are handled, so this is narrow.
3. `createPool` registers the URL password on every call and never unregisters it, so repeated pool creation in a long-lived process only grows the reference counts (the registry is a map keyed by value, so memory does not grow). `decrypt(non-string)` and `redact(non-string)` still throw a TypeError (type-only guarantee).
4. Notes only: no AAD, and no keyring or key id beyond the `v1` slot (design 6 defers rotation). The POSIX 0600 tests are skipped on Windows hosts (verified manually on Linux in round 2).

## Acceptance criteria

1. ensureSecrets: met.
2. encrypt and decrypt: met.
3. redact: met, including the performance bound.
4. No secret in logs or returned values, including `JSON.stringify` of a successful config: met.
