# P1-07 re-review: config parsing and privacy-safe logging

Verdict: HIGH 0, MEDIUM 0, LOW 1. Approved.

## Verification run
- `npm test -- src/server/config src/server/logging`: 2 suites, 28 tests pass.
- `npx eslint src`, `npx prettier --check src/server docs/decisions.md` and `npm run typecheck` are clean.
- Coverage: config.ts 99.1% lines (173-174 uncovered), logging.ts 100% lines.
- Earlier MEDIUM (`inject()` failing under Jest) is resolved. jest.config.mjs now has the innermost-node_modules pattern with `cookie`. The logging tests use `app.inject()` with a `remoteAddress`, and they pass.
- Earlier LOWs: Fastify's logger option type is used instead of a local type. The `*.secret`, `*.password` and `*.token` redact paths are added. There is an `onError` hook, and runtime tests for set-cookie, a 400 and a 500. The decisions.md line is corrected.
- Privacy at `info`:
  - The request line has only requestId, method, route, status and durationMs, plus pino's fixed fields.
  - Query strings, bodies, response text, the client IP, the raw URL on 404, and the Authorization, Cookie, x-api-key, proxy-authorization and Set-Cookie header values do not appear. `*.token` and `*.password` are redacted.
  - A thrown error produces one `request error` line with method, route, status, errorName and errorCode. The error message, which here quotes a secret and a prompt, is absent.
  - A 400 with a malformed body leaks nothing.
  - `printSetupCode` is independent of a silent logger.
- Config behaviour was probed earlier (defaults, production host, empty-as-unset, no values echoed in errors) and is unchanged.

## LOW
1. `errorCode` is logged verbatim. It is fine for Fastify and Node error codes, but a later handler or domain error with a free-form `code` would be logged as is. Later error classes should keep `code` to fixed identifiers.
