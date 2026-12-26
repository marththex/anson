# Anson: build plan

Splits the 8 build phases of `docs/BRIEF.md` into tasks for one coding session each (roughly 1 to 6 source files plus tests, one coherent change). Source of truth for status is `docs/plan.json`; this file is the human-readable view and is regenerated from the same data. Requirement ids come from `docs/requirements.md`, design references from `docs/design.md`.

## How to read this plan

- Tiers follow the model policy in `docs/ORCHESTRATION.md`: `mechanical` (scaffolding, config, docs, CI YAML), `standard` (feature code and tests), `complex` (command layer, permissions, autonomy, provider layer, agent loop, auth and sessions, migrations, security-sensitive code). Tasks are ordered so consecutive tasks often share a tier; the orchestrator batches each run of consecutive same-tier tasks.
- `verify` entries are runnable commands. Integration tests need no Docker: they use embedded Postgres when `DATABASE_URL` is unset (Phase 1, P1-05 and P1-10).
- Each phase ends with a gate. A gate failure becomes new tasks appended to the phase in `docs/plan.json`.
- Unit tests never call a real model; only `e2e/ollama/` and `npm run eval` do, and neither is part of `npm run verify`.
- Task ids are stable. Planning decisions are recorded in `docs/decisions.md` under "Plan".

## Summary

| Phase | Tasks | mechanical | standard | complex |
| --- | --- | --- | --- | --- |
| 1 | 27 | 5 | 12 | 10 |
| 2 | 27 | 0 | 17 | 10 |
| 3 | 42 | 1 | 21 | 20 |
| 4 | 24 | 0 | 20 | 4 |
| 5 | 10 | 0 | 5 | 5 |
| 6 | 13 | 0 | 10 | 3 |
| 7 | 7 | 1 | 4 | 2 |
| 8 | 11 | 5 | 2 | 4 |
| Total | 161 | 12 | 91 | 58 |

## Phase 1: Skeleton, harness, CI, Docker, migrations, first-run setup, accounts and sessions

**Goal.** A verified repo skeleton (`npm run verify` green), a Postgres-without-Docker test and dev harness, the migration runner and migration 0001, secrets, security plumbing (headers, Host/Origin, CSRF, rate limits), accounts, sessions, invites, reset links, first-run setup code, the Phase 1 setup wizard UI, written-and-linted Dockerfile, Compose and CI workflows, and `e2e/setup-wizard.spec.ts` (Phase 1 scope) with axe and screenshots.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P1-01 | mechanical | Repo skeleton: package.json, TypeScript, ESLint 9, Prettier, Jest with @swc/jest, verify script, AGENTS.md | - |
| P1-02 | mechanical | ESLint boundary and guard rules (imports, import.meta, clock, snapshots) | P1-01 |
| P1-03 | mechanical | Dockerfile, Compose, Caddyfile, .env.example | P1-01 |
| P1-04 | mechanical | CI workflows, Dependabot, release workflow draft, DCO check script | P1-01 |
| P1-05 | mechanical | Community files and README skeleton with quick-start markers | P1-01 |
| P1-06 | standard | Shared primitives: Result, errors, Clock, ids | P1-02 |
| P1-07 | standard | Config parsing and privacy-safe logging | P1-06 |
| P1-08 | standard | Embedded Postgres harness and `npm run dev:db` | P1-06 |
| P1-09 | standard | DB pool, transaction helper, SQL helpers | P1-07, P1-08 |
| P1-10 | standard | Static checks: compose and workflow lint tests, prod-deps check, quick-start check, smoke script | P1-03, P1-04, P1-05, P1-06 |
| P1-11 | complex | Secrets file and AES-256-GCM crypto, redaction | P1-07 |
| P1-12 | complex | Migration runner with role creation and checksums | P1-09, P1-11 |
| P1-13 | complex | Migration 0001: users, sessions, invites, resets, settings, audit, Anson user | P1-12 |
| P1-14 | complex | Integration harness: template DB, createTestDb as anson_app, grants and no-delete tests | P1-13 |
| P1-15 | standard | Fastify app skeleton: errors, request ids, health, static SPA, serve and migrate entry | P1-07, P1-09, P1-12, P1-14 |
| P1-16 | complex | Security plumbing: headers and CSP, Host/Origin rule, CSRF, rate limits, cookies helper | P1-15, P1-11 |
| P1-17 | complex | Audit writers with per-action Zod schemas | P1-13, P1-15 |
| P1-18 | complex | Auth core: argon2 passwords, sessions, login, logout, session endpoint | P1-16, P1-17 |
| P1-19 | complex | First-run setup code, setup admin endpoint, wizard progress | P1-18 |
| P1-20 | complex | Invite links and password-reset links | P1-19 |
| P1-21 | complex | Admin user management and own-account endpoints | P1-20 |
| P1-22 | standard | Web foundation: shell, router, API client, auth context, styles, announcer | P1-15, P1-06 |
| P1-23 | standard | Public screens: login, invite accept, password reset | P1-22, P1-20 |
| P1-24 | standard | Setup wizard UI (Phase 1 scope) and Setup complete screen | P1-23, P1-19 |
| P1-25 | standard | Settings pages: account, sessions, users, invites, reset links | P1-24, P1-21 |
| P1-26 | standard | Dev runner and e2e server: `npm run dev`, scripts/e2e-server.ts | P1-15, P1-08, P1-25 |
| P1-27 | standard | Playwright config and `e2e/setup-wizard.spec.ts` (Phase 1) with axe and screenshots | P1-26 |

### P1-01 · Repo skeleton: package.json, TypeScript, ESLint 9, Prettier, Jest with @swc/jest, verify script, AGENTS.md

- Tier: mechanical. Depends on: none.
- Requirements: REQ-TEST-01, REQ-TEST-05, REQ-OSS-03.
- Design: design.md §1, design.md §2.1, design.md §2.2.
- Files: `package.json`, `package-lock.json`, `tsconfig.base.json`, `tsconfig.server.json`, `tsconfig.web.json`, `tsconfig.test.json`, `eslint.config.js`, `.prettierrc`, `.prettierignore`, `.editorconfig`, `.gitignore`, `jest.config.mjs`, `vite.config.ts`, `index.html`, `src/shared/index.ts`, `src/shared/index.test.ts`, `src/server/main.ts`, `src/web/main.tsx`, `test/support/web-setup.ts`, `test/support/style-stub.cjs`, `AGENTS.md`.
- Acceptance:
  - package.json is `"type":"module"`, `engines.node ">=22"`, and pins exactly as in design 1: `embedded-postgres` `17.12.0-beta.19` (no caret), `typescript ~6.0`, `eslint ^9`, `@huggingface/transformers ^3`, `undici ^7`, `jest ^30`, `react-router ^7.18`, `zod ^4`, `fastify ^5`, `luxon ^3`; browser-only packages are devDependencies; server packages the design lists are dependencies.
  - Scripts from design 2.1 exist. Scripts whose target lands later (`dev`, `e2e`, `test:e2e:*`, `eval`, `seed:demo`, `check:prod-deps`) print a clear "not implemented until P1-xx" message and exit 1; `lint`, `typecheck`, `test`, `test:cov`, `build`, `verify` work.
  - `npm run verify` (eslint + prettier --check, `tsc --noEmit` for server, web and test configs, Jest with coverage threshold 80% global lines, `build:server` then `build:web`) passes on the near-empty codebase and fails non-zero when any stage fails (checked by temporarily breaking one).
  - jest.config.mjs follows design 2.2: `@swc/jest` to CommonJS, `.js` specifier mapper, ESM-only d3 transform exception, `coverageProvider v8`, `coverageThreshold` 80 lines, projects `unit` and `web` (the `integration` project is added in P1-08).
  - ESLint 9 flat config uses typescript-eslint, react-hooks and jsx-a11y; enforces `consistent-type-definitions: interface`, `no-explicit-any`, `no-floating-promises`, named exports only (`import/no-default-export` or equivalent, with config files excepted).
  - AGENTS.md is written from the brief "Engineering rules" plus design conventions: stack, code style, test rules (no snapshots, mock at boundaries, no real providers in unit tests), React effect cleanup rule, DB rules (forward-only checksummed migrations, no DELETE grant, audit in the same transaction, ids and counts only), privacy rules, Node 22 compatibility list, repo layout, commands, commit rules (Conventional Commits, `git commit -s`), and how to read `docs/plan.json`.
  - `package-lock.json` is committed and `npm ci` succeeds on Node 22.
- Verify: `npm ci`; `npm run lint`; `npm run typecheck`; `npm run test:cov`; `npm run build`; `npm run verify`.

### P1-02 · ESLint boundary and guard rules (imports, import.meta, clock, snapshots)

- Tier: mechanical. Depends on: P1-01.
- Requirements: REQ-TEST-01.
- Design: design.md §1, design.md §2.2, design.md §4.6.
- Files: `eslint.config.js`, `scripts/lint-rules.test.ts`, `test/fixtures/lint/`.
- Acceptance:
  - `no-restricted-imports` rules: `src/web` cannot import `src/server`, `src/server` cannot import `src/web`, `src/shared` imports neither.
  - `import.meta` is rejected outside `src/server/main.ts` and `scripts/`; `Date.now()` and `new Date()` are rejected in `src/server` outside the Clock implementation (tests and scripts excepted); `toMatchSnapshot`, `toMatchInlineSnapshot` are rejected.
  - A Jest test uses the ESLint Node API on fixture strings and asserts each rule fires on a violating fixture and stays silent on a compliant one.
  - `npm run lint` still passes on the repo.
- Verify: `npm test -- scripts/lint-rules`; `npm run lint`.

### P1-03 · Dockerfile, Compose, Caddyfile, .env.example

- Tier: mechanical. Depends on: P1-01.
- Requirements: REQ-DEP-01, REQ-DEP-02, REQ-DEP-03, REQ-DEP-04, REQ-DEP-05, REQ-DEP-06.
- Design: design.md §17.1, design.md §17.2, design.md §17.3.
- Files: `Dockerfile`, `.dockerignore`, `compose.yaml`, `docker/Caddyfile`, `.env.example`.
- Acceptance:
  - Dockerfile is multi-stage on `node:24-bookworm-slim` exactly as design 17.2 (deps with `npm ci --ignore-scripts`, build, prod-deps with `npm ci --omit=dev`, runtime with Chromium, fonts, tini, non-root `node` user, `/data` volume, `CMD node dist/server/main.js serve`).
  - compose.yaml has `postgres`, one-shot `migrate`, `anson`, and profiles `https` (Caddy with fixed IP), `whisper`, `ollama` exactly as design 17.3: ports bound to `127.0.0.1`, no Postgres port, `host.docker.internal` mapped, healthcheck via Node `fetch` to `/api/health`, `anson` depends on `migrate` `service_completed_successfully`, `ANSON_SUBNET` and `ANSON_CADDY_IP` overridable, `ANSON_TRUST_PROXY` set to Caddy IP only.
  - .env.example documents every Compose-read variable and the Ollama `OLLAMA_CONTEXT_LENGTH>=32768` advice; docker/Caddyfile is `{$ANSON_DOMAIN} { reverse_proxy anson:3000 }` with the `tls internal` note.
  - Docker is not installed on the host: the files are written to the design and validated by the static check task (P1-10); no `docker` command is required here.
- Verify: `node -e "const y=require('fs').readFileSync('compose.yaml','utf8'); if(!y.includes('service_completed_successfully')) process.exit(1)"`; `npm run lint`.

### P1-04 · CI workflows, Dependabot, release workflow draft, DCO check script

- Tier: mechanical. Depends on: P1-01.
- Requirements: REQ-OSS-02, REQ-OSS-01, REQ-DEP-06, REQ-DEP-09, REQ-TEST-05.
- Design: design.md §17.4, design.md §17.7.
- Files: `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/workflows/security.yml`, `.github/workflows/docker-smoke.yml`, `.github/workflows/release.yml`, `.github/dependabot.yml`, `scripts/check-dco.mjs`.
- Acceptance:
  - `ci.yml`: `verify` on Node 22 and 24 with a `postgres:17` service and `DATABASE_URL`, `npm ci` first, then lint, typecheck, test with coverage gate, build, coverage upload; an `e2e` Playwright job; a `prod-deps` job (`npm ci --omit=dev` then `node scripts/check-prod-deps.mjs`); a `dco` job running `scripts/check-dco.mjs` on PR commits.
  - `codeql.yml` (JS/TS, PR, push, weekly), `security.yml` (gitleaks, `npm audit --omit=dev --audit-level=high`, Docker build amd64 plus Trivy fail on HIGH/CRITICAL with fixes), `docker-smoke.yml` (runs `bash scripts/docker-smoke.sh`, triggers per design 17.4), `release.yml` (tag `v*`, QEMU + buildx `linux/amd64,linux/arm64`, push to `ghcr.io/<owner>/anson:<version>` and `:latest`, provenance and SBOM, Trivy on the pushed image), `dependabot.yml` for npm, docker, github-actions weekly.
  - Every third-party action is pinned to a full commit SHA with a version comment.
  - `scripts/check-dco.mjs` takes a git revision range and exits non-zero when any commit lacks a `Signed-off-by:` line; the plain Node script is covered by a unit test in P1-10.
  - The release workflow here is a draft written to the design; the final review happens in P8.
- Verify: `node scripts/check-dco.mjs HEAD~0..HEAD`; `npm run lint`.

### P1-05 · Community files and README skeleton with quick-start markers

- Tier: mechanical. Depends on: P1-01.
- Requirements: REQ-OSS-01, REQ-OSS-05, REQ-DEP-07.
- Design: design.md §17.5, design.md §17.7.
- Files: `NOTICE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `README.md`.
- Acceptance:
  - `NOTICE`, `CONTRIBUTING.md` (DCO, `git commit -s`, Conventional Commits, how to run `npm run verify`, embedded Postgres needs no Docker), `SECURITY.md` (reporting, supported versions, known-limitation placeholders for retro metadata and pasted secrets), `CODE_OF_CONDUCT.md` (Contributor Covenant text) exist; `LICENSE` is untouched.
  - `README.md` has a short description, the principles, and a quick start between `<!-- quickstart -->` and `<!-- /quickstart -->` markers that names only files that exist or will exist by the end of this phase (`compose.yaml`, `.env.example`, `docker compose up -d --wait`, `docker compose logs anson`); a backup and restore section copies the commands from design 17.5; a "Run without Docker" section documents `npm run dev`.
  - Full polish of all of these is repeated in Phase 8; this task makes the Phase 1 requirement true.
- Verify: `node -e "const r=require('fs').readFileSync('README.md','utf8'); if(!r.includes('<!-- quickstart -->')||!r.includes('<!-- /quickstart -->')) process.exit(1)"`; `npm run lint`.

### P1-06 · Shared primitives: Result, errors, Clock, ids

- Tier: standard. Depends on: P1-02.
- Requirements: REQ-CMD-09, REQ-TEST-01.
- Design: design.md §4.1, design.md §4.6, design.md §5.4.
- Files: `src/shared/result.ts`, `src/shared/errors.ts`, `src/shared/clock.ts`, `src/shared/result.test.ts`, `src/shared/clock.test.ts`.
- Acceptance:
  - `Result<T,E>`, `ok()`, `err()`, `CommandError`, `ErrorCode` (every code in design 5.4) and an `httpStatusFor(code)` map exist with unit tests covering every code.
  - `Clock` interface, `systemClock`, and a controllable `fakeClock(start)` with `advance()` exist; tests prove the fake clock is deterministic.
  - All exports are named exports; `src/shared` imports nothing from server or web (lint rule from P1-02 holds).
- Verify: `npm test -- src/shared`; `npm run typecheck`.

### P1-07 · Config parsing and privacy-safe logging

- Tier: standard. Depends on: P1-06.
- Requirements: REQ-SEC-03, REQ-DEP-08.
- Design: design.md §17.1, design.md §6.
- Files: `src/server/config.ts`, `src/server/config.test.ts`, `src/server/logging.ts`, `src/server/logging.test.ts`.
- Acceptance:
  - One Zod schema parses every variable in design 17.1 with the stated defaults (`HOST` differs for container vs bare via `NODE_ENV`/explicit env), fails fast with a readable list of problems, and never echoes secret values in error text.
  - `ANSON_TRUST_PROXY` parses comma-separated IPs and CIDRs; `ANSON_ALLOWED_HOSTS` parses hostnames; `ANSON_COOKIE_SECURE` accepts `always|auto|never`; paths are `process.cwd()`-relative and overridable (no `import.meta`).
  - Logger options (pino) redact `authorization`, `cookie`, `set-cookie`, `x-api-key`, `proxy-authorization`; request log lines contain only method, route pattern, status, duration and request id (no user id, IP, query string, or body); the setup-code print path is separate from the level-filtered logger.
  - Unit tests capture log output at `info` and assert secrets, request bodies, and query strings never appear.
- Verify: `npm test -- src/server/config src/server/logging`.

### P1-08 · Embedded Postgres harness and `npm run dev:db`

- Tier: standard. Depends on: P1-06.
- Requirements: REQ-TEST-02, REQ-DEP-08.
- Design: design.md §2.3.
- Files: `scripts/embedded-pg.ts`, `scripts/dev-db.ts`, `package.json`, `jest.config.mjs`, `test/support/global-setup.ts`, `test/support/global-teardown.ts`, `test/integration/embedded-pg.int.test.ts`.
- Acceptance:
  - `startEmbeddedPg({dir, port?, persistent})` picks a free port, uses `.anson-dev/pg` (persistent) or a per-pid temp dir (tests), initialises only when the dir is new, creates database `anson`, and returns `{ownerUrl, stop()}`; `stop()` is also hooked to SIGINT, SIGTERM and process exit.
  - `npm run dev:db` starts the persistent instance and prints `DATABASE_URL`.
  - An integration test starts it, runs `select version()`, asserts PostgreSQL 17.x, stops it, and asserts no `postgres` process or temp directory is left behind.
  - The Jest `integration` project (design 2.2: `test/integration/**/*.int.test.ts`, 30 s timeout) is added now with a minimal globalSetup that uses `DATABASE_URL` when set and otherwise starts embedded Postgres and exports its owner URL to the workers, and a globalTeardown that stops it; P1-14 extends the setup with the migrated template database. Integration tests that need a database before P1-14 create their own database from the owner URL.
  - `.anson-dev/` is gitignored; the harness works on Windows (this host) and Linux (CI).
- Verify: `npx jest test/integration/embedded-pg`; `npm run typecheck`.

### P1-09 · DB pool, transaction helper, SQL helpers

- Tier: standard. Depends on: P1-07, P1-08.
- Requirements: REQ-CMD-05, REQ-SEC-05.
- Design: design.md §3.1, design.md §3.5.
- Files: `src/server/db/pool.ts`, `src/server/db/tx.ts`, `src/server/db/sql.ts`, `test/integration/db-tx.int.test.ts`.
- Acceptance:
  - `createPool(url)` and `withTx(pool, fn)` commit on success and roll back on throw or on a returned error Result; nested use is rejected with a clear error; the helper exposes `query` with typed rows.
  - `sql.ts` offers safe identifier and literal helpers (`format %L` style) and a `mapPgError(e)` that turns unique, check, and foreign-key violations into `CommandError` codes (`key_taken`, `invalid_parent`, ...), anything else `internal`.
  - Integration test against embedded Postgres proves commit, rollback, and error mapping.
- Verify: `npx jest test/integration/db-tx`.

### P1-10 · Static checks: compose and workflow lint tests, prod-deps check, quick-start check, smoke script

- Tier: standard. Depends on: P1-03, P1-04, P1-05, P1-06.
- Requirements: REQ-OSS-05, REQ-DEP-09, REQ-DEP-07, REQ-TEST-05, REQ-OSS-02, REQ-SEC-05.
- Design: design.md §17.4, design.md §17.7, design.md §1.
- Files: `scripts/check-quickstart.ts`, `scripts/check-quickstart.test.ts`, `scripts/check-prod-deps.mjs`, `scripts/check-compose.test.ts`, `scripts/check-dco.test.ts`, `scripts/docker-smoke.sh`, `scripts/check-sql-guard.test.ts`.
- Acceptance:
  - `check-quickstart.ts` extracts the fenced commands between the markers and a unit test asserts every command and path they name exists (compose file, `.env.example`, profiles, scripts); the Docker smoke script runs those extracted commands as written.
  - `check-compose.test.ts` parses `compose.yaml` and the workflow files with the `yaml` devDependency and asserts: ports on `127.0.0.1`, no Postgres `ports`, `depends_on migrate` completed, healthcheck present, profiles `https|whisper|ollama`, every action pinned to a 40-char SHA, release builds `linux/amd64,linux/arm64`.
  - `check-prod-deps.mjs` (plain Node, no TS) fails if `onnxruntime-node`, `onnxruntime-web`, `sharp`, `@huggingface/*`, `react`, `react-dom`, `react-router`, `d3-*`, `@dnd-kit/*`, `@tanstack/*`, `markdown-it` or `dompurify` appear in `node_modules` after `npm ci --omit=dev`; its test uses a temp node_modules fixture.
  - `scripts/docker-smoke.sh` follows design 17.7 (project `anson-smoke`, port 3123, 127.0.0.1 base URL, setup code from `docker compose logs anson`, `npm run test:e2e:smoke`, backup and restore rehearsal, `docker compose down -v`) and passes `bash -n` and shellcheck-style review; it cannot run here.
  - `check-sql-guard.test.ts` scans `src/` and `migrations/` and fails on `DELETE FROM` or `TRUNCATE` (allow-list for test helpers only) per REQ-SEC-05.
  - `check-dco.test.ts` runs the DCO script against a temp git repo with signed and unsigned commits.
- Verify: `npm test -- scripts/check-`; `bash -n scripts/docker-smoke.sh`.

### P1-11 · Secrets file and AES-256-GCM crypto, redaction

- Tier: complex. Depends on: P1-07.
- Requirements: REQ-ACC-11, REQ-SEC-04, REQ-SEC-03.
- Design: design.md §6, design.md §9.6.
- Files: `src/server/security/secrets.ts`, `src/server/security/crypto.ts`, `src/server/security/redact.ts`, `src/server/security/secrets.test.ts`, `src/server/security/crypto.test.ts`.
- Acceptance:
  - `ensureSecrets(dataDir)` creates `secrets.json` (mode 0600 on POSIX) with `encryptionKey` and `appDbPassword` using a temp file plus hard link so two simultaneous starts never overwrite or read a half-written file; env `ANSON_ENCRYPTION_KEY` and `ANSON_DB_PASSWORD` override the file; a concurrency test starts several in parallel.
  - `encrypt`/`decrypt` use AES-256-GCM, 12-byte random IV, format `v1:<iv>:<ct>:<tag>` (base64); tamper, wrong key and truncated input fail with a Result error, never throw secrets into messages.
  - `redact(text)` replaces known secret values with `[redacted]` and masks Authorization, Proxy-Authorization, X-Api-Key, Api-Key, Cookie, Set-Cookie values; a registry lets modules register secret values at runtime.
  - No function logs or returns a secret; tests assert `JSON.stringify` of config and error objects contains no secret value.
- Verify: `npm test -- src/server/security`.

### P1-12 · Migration runner with role creation and checksums

- Tier: complex. Depends on: P1-09, P1-11.
- Requirements: REQ-CMD-12, REQ-CMD-11, REQ-ACC-11.
- Design: design.md §3.5.
- Files: `src/server/db/migrate.ts`, `src/server/db/roles.ts`, `src/server/db/migrations-dir.ts`, `test/integration/migrate.int.test.ts`.
- Acceptance:
  - Runner follows design 3.5 exactly: advisory lock 727274, `ensureRoles(appPassword)` (create `anson_app` LOGIN if missing, always reset its password with `%L`, grant CONNECT and schema USAGE, revoke CREATE on public from PUBLIC), `schema_migrations`, checksum of file bytes with CRLF normalised, abort naming the modified file, reject out-of-order or gapped numbers, each file in its own transaction, summary line `n applied, m already applied`.
  - Integration tests use temp migration directories: applies in order, is idempotent, aborts on a modified applied file with `migration 0003_x.sql was modified after it was applied`, rejects a gap and an out-of-order file, and a failing file rolls back and names the file.
  - A second concurrent runner waits on the advisory lock and then reports everything already applied.
  - Restoring a database and re-running migrate resets the `anson_app` password to the secrets-file value (test simulates it).
- Verify: `npx jest test/integration/migrate`.

### P1-13 · Migration 0001: users, sessions, invites, resets, settings, audit, Anson user

- Tier: complex. Depends on: P1-12.
- Requirements: REQ-CMD-11, REQ-CMD-12, REQ-ACC-08, REQ-SEC-05, REQ-SEC-04.
- Design: design.md §3.1, design.md §3.2, design.md §3.5.
- Files: `migrations/0001_init.sql`, `test/integration/migration-0001.int.test.ts`.
- Acceptance:
  - Creates `users` (including the fixed Anson row id `00000000-0000-4000-8000-00000000a501`, kind `anson`, null password hash), `sessions` (token hash, csrf token, hour-truncated timestamps by app), `invites` (`board_id` plain nullable uuid), `password_resets`, `instance_settings`, `audit_log` (append-only, `forbid_update_delete()` trigger), `schema_migrations`, with the unique indexes (`lower(username)`, `lower(email)` where not null), CHECK-enumerations, and grants: `anson_app` gets SELECT, INSERT, UPDATE on mutable tables, SELECT, INSERT only on `audit_log`, SELECT on `schema_migrations`; no DELETE or TRUNCATE anywhere.
  - The file contains no `DELETE FROM` or `TRUNCATE` (the scan from P1-10 passes) and stores no IP address or user agent column anywhere (REQ-ACC-08#2 asserted by a schema test).
  - Integration test connected as `anson_app`: insert and update succeed on allowed tables, `DELETE` and `TRUNCATE` fail with permission denied on every table, `audit_log` update fails, and the Anson row exists after a second migrate run without duplicating.
  - Migration 0001 does not create schema_migrations (the runner owns it, see P1-12).
  - Default privileges give anson_app SELECT and INSERT only; 0001 explicitly GRANTs UPDATE on each mutable table and never on append-only tables (audit_log and the design list). A test asserts UPDATE fails on append-only tables and succeeds on mutable ones.
- Verify: `npx jest test/integration/migration-0001`.

### P1-14 · Integration harness: template DB, createTestDb as anson_app, grants and no-delete tests

- Tier: complex. Depends on: P1-13.
- Requirements: REQ-TEST-02, REQ-CMD-11, REQ-SEC-05, REQ-TEST-01.
- Design: design.md §2.3, design.md §2.4.
- Files: `test/support/global-setup.ts`, `test/support/global-teardown.ts`, `test/support/db.ts`, `jest.config.mjs`, `test/integration/grants.int.test.ts`.
- Acceptance:
  - The `integration` project globalSetup from P1-08 is extended to run the real migration runner (including roles) into database `anson_template` and close its connections; it still uses `DATABASE_URL` when set (CI) and otherwise embedded Postgres.
  - `createTestDb()` clones `anson_template` into a fresh `t_<random>` database in about 200 ms and returns an `anson_app` pool, an owner pool, and `drop()`; teardown stops embedded Postgres and removes its directory, leaving no process or temp data (asserted by a leftovers check script).
  - `grants.int.test.ts` iterates `information_schema` for every table and asserts `anson_app` has no DELETE or TRUNCATE privilege and that append-only tables lack UPDATE; this test is reused as tables are added in later phases (it reads the schema, so no edits are needed).
  - `npm test` runs unit, web and integration projects and the 80% coverage threshold counts all three.
  - All integration test files share one anson_app password source (no per-file ALTER ROLE races); the 28P01 retry in test/integration/migration-0001.int.test.ts is removed and the integration project passes 3 runs in a row.
- Verify: `npm test -- test/integration`; `npm run test:cov`.

### P1-15 · Fastify app skeleton: errors, request ids, health, static SPA, serve and migrate entry

- Tier: standard. Depends on: P1-07, P1-09, P1-12, P1-14.
- Requirements: REQ-DEP-03, REQ-CMD-12, REQ-SEC-03.
- Design: design.md §1, design.md §5.1, design.md §5.4, design.md §3.5.
- Files: `src/server/app.ts`, `src/server/api/health.ts`, `src/server/api/errors.ts`, `src/server/main.ts`, `test/integration/health.int.test.ts`.
- Acceptance:
  - `buildApp(deps)` returns a Fastify instance with request-id (accept `X-Request-Id` or generate, echo in responses and error bodies), the error handler producing the design 5.4 body for every `ErrorCode` and a body with only code and request id for `internal`, JSON 400 for malformed bodies, and 413 for oversized payloads.
  - `GET /api/health` returns `{ok, version}` 200 only when the DB answers and migrations are current; it returns non-200 when the database is behind (test uses a pending migration file); `/api/health` works under any `Host`.
  - `main.ts` supports `serve` (default), `migrate`, and `seed-demo` (stub until Phase 2) subcommands; `serve` runs as `anson_app`, exits with `database is behind; run the migrate service` if behind, and serves `dist/web` with SPA fallback for non-`/api` GETs.
  - Integration tests use `app.inject` and a test DB.
- Verify: `npx jest test/integration/health`; `npm run build`.

### P1-16 · Security plumbing: headers and CSP, Host/Origin rule, CSRF, rate limits, cookies helper

- Tier: complex. Depends on: P1-15, P1-11.
- Requirements: REQ-SEC-02, REQ-ACC-04, REQ-ACC-03.
- Design: design.md §5.3, design.md §6.
- Files: `src/server/security/headers.ts`, `src/server/security/origin.ts`, `src/server/security/csrf.ts`, `src/server/security/rate-limit.ts`, `src/server/security/cookies.ts`, `test/integration/security.int.test.ts`.
- Acceptance:
  - `@fastify/helmet` sets the exact CSP of design 5.3 (no inline scripts, `img-src self data: blob:`, `frame-ancestors none`), `X-Content-Type-Options`, `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`, HSTS only when served over HTTPS; CORS is not enabled.
  - `origin.ts` implements the Host allow-list (`ANSON_PUBLIC_URL` host, `ANSON_ALLOWED_HOSTS`, loopback) returning 403 for unknown hosts except `GET /api/health`, and the Origin rule (same host, public origin, loopback alias on same port); a table-driven test covers every combination including ports.
  - CSRF hook: unsafe methods with a session need `X-CSRF-Token` equal to the session token (constant-time compare) else 403 `csrf_failed`; the four pre-session endpoints are exempt from the token but need a same-origin Origin or Referer else 403; a test lists exactly those four; GET, HEAD and SSE are exempt.
  - `cookieSecure(req)` table test: https, http plus `localhost`/`127.0.0.1`/`[::1]`, http plus LAN name, proxied https (only when the proxy is trusted); cookie name is `__Host-anson_sid` when Secure else `anson_sid`; both names are read.
  - `@fastify/rate-limit` (in-memory) with global 300/min per session or IP and the named per-route limits as options; `trustProxy` is off unless `ANSON_TRUST_PROXY` lists addresses and a test proves a spoofed `X-Forwarded-For` does not change the limiter key.
- Verify: `npx jest test/integration/security`.

### P1-17 · Audit writers with per-action Zod schemas

- Tier: complex. Depends on: P1-13, P1-15.
- Requirements: REQ-SEC-06, REQ-ACC-07, REQ-CMD-05.
- Design: design.md §3.2, design.md §3.1.
- Files: `src/server/audit/audit.ts`, `src/server/audit/schemas.ts`, `src/server/audit/audit.test.ts`, `test/integration/audit.int.test.ts`.
- Acceptance:
  - `writeAudit(tx, action, ctx, details)` inserts inside the caller transaction; `details` is validated by a per-action Zod strict schema holding ids, enums and counts only.
  - A unit test walks every schema and asserts no string field has free-text capacity (only uuid, enum, or integer types allowed; an arbitrary `z.string()` fails the test); adding an action without a schema is a type error.
  - Integration test proves the audit row rolls back with a failed transaction and is committed with a successful one.
- Verify: `npm test -- src/server/audit`; `npx jest test/integration/audit`.

### P1-18 · Auth core: argon2 passwords, sessions, login, logout, session endpoint

- Tier: complex. Depends on: P1-16, P1-17.
- Requirements: REQ-ACC-03, REQ-ACC-04, REQ-ACC-08, REQ-SEC-04.
- Design: design.md §5.3, design.md §6, design.md §3.2.
- Files: `src/server/auth/password.ts`, `src/server/auth/sessions.ts`, `src/server/api/auth.ts`, `src/server/auth/hook.ts`, `test/integration/auth.int.test.ts`.
- Acceptance:
  - Passwords hash with argon2id (`m=19456`, `t=2`, `p=1`); length 10 to 128; unknown users verify against a fixed dummy hash so wrong-password and unknown-user responses are identical and similarly timed; outdated parameters are rehashed on login.
  - Sessions store only the SHA-256 of a 32-byte random token plus csrf token; every session timestamp is truncated to the hour and `idle_expires_at` advances at most once an hour; 14 days idle, 30 days absolute; revoked, expired and deactivated-user sessions return 401.
  - `POST /api/auth/login` accepts username or email; sets the cookie with HttpOnly, SameSite=Lax, Path=/, Secure per `cookieSecure`; limits 10 per 15 min per IP+username and 30 per hour per username with 429 and `Retry-After`; a lockout writes an `audit_log` row (user id when known, count only otherwise); `POST /api/auth/logout` revokes the row; `GET /api/auth/session` returns user, boards (empty in Phase 1) and `csrfToken`.
  - No IP or user agent is stored; integration test inspects `sessions` columns; deactivated users cannot log in and open sessions stop on the next request.
  - An integration test walks the real route table: every unsafe-method route is either CSRF-checked or one of the four pre-session endpoints carrying PRE_SESSION_CONFIG, and the session hook wires csrfTokenFor (P1-16 review A, L-item).
- Verify: `npx jest test/integration/auth`.

### P1-19 · First-run setup code, setup admin endpoint, wizard progress

- Tier: complex. Depends on: P1-18.
- Requirements: REQ-ACC-01, REQ-ACC-02, REQ-ACC-09.
- Design: design.md §6, design.md §5.2.
- Files: `src/server/auth/setup-code.ts`, `src/server/api/setup.ts`, `src/server/auth/wizard-state.ts`, `src/server/main.ts`, `test/integration/setup.int.test.ts`.
- Acceptance:
  - With no human user the server prints `Anson setup code: XXXX-XXXX (open /setup)` via a direct `process.stdout.write` (visible at `LOG_LEVEL=warn`); the code is 8 Crockford base32 characters from `crypto.randomInt`, held in memory only; a restart makes a new code and the old one stops working.
  - `GET /api/setup/status` returns `{needsSetup}` and never the code; `POST /api/setup/admin` with a wrong or missing code returns 403 and creates no user; 5 failed attempts per 15 min per IP return 429; after an admin exists it returns 404 for any code.
  - Creating the admin validates display name, username (`[a-z0-9._-]`, 3 to 32, case-insensitive unique), optional email, password; starts a session; and runs check plus insert in one transaction under an advisory lock so two simultaneous valid requests create exactly one admin and the loser gets 404 (concurrency test).
  - `GET/PUT /api/setup/wizard` (admin only) stores `{step, done[], skipped[]}` in `instance_settings`; progress resumes at the first unfinished step.
- Verify: `npx jest test/integration/setup`.

### P1-20 · Invite links and password-reset links

- Tier: complex. Depends on: P1-19.
- Requirements: REQ-ACC-05, REQ-ACC-06, REQ-ACC-04.
- Design: design.md §6, design.md §5.2.
- Files: `src/server/auth/invites.ts`, `src/server/auth/resets.ts`, `src/server/api/invites.ts`, `src/server/api/resets.ts`, `test/integration/invites.int.test.ts`.
- Acceptance:
  - Admin creates an invite (instance role, default 7-day expiry); the link (built from the request origin when it passes the origin rules, else `ANSON_PUBLIC_URL`) is returned once and only the SHA-256 is stored; `GET /api/invites/:token` shows the invite, `POST /api/invites/:token/accept` creates the user (kind human), starts a session, and a used, expired or revoked invite returns 410 and creates nothing; Admin can revoke.
  - `POST /api/admin/users/:id/reset-link` creates a 24 h one-use link for a human user; `POST /api/auth/reset/:token` sets the password, revokes all of that user's sessions, starts a new session; a second use returns 410.
  - Board-scoped invites are not implemented yet; `invites.board_id` and `board_role` stay null and a test notes the Phase 2 follow-up (P2-07).
  - Audit rows are written for create, accept, revoke and reset with ids only; accept and reset are in the pre-session CSRF exemption list from P1-16.
- Verify: `npx jest test/integration/invites`.

### P1-21 · Admin user management and own-account endpoints

- Tier: complex. Depends on: P1-20.
- Requirements: REQ-ACC-07, REQ-ACC-10, REQ-ACC-08.
- Design: design.md §5.2, design.md §6.
- Files: `src/server/api/admin-users.ts`, `src/server/api/account.ts`, `src/server/auth/users.ts`, `test/integration/users.int.test.ts`.
- Acceptance:
  - `GET /api/admin/users`, `PATCH /api/admin/users/:id` (role, display name, active); users are deactivated, never deleted; the last active Admin cannot be demoted or deactivated (409 `last_admin`); every change writes an audit row with ids only; non-admins get 403.
  - `POST /api/auth/password` needs the current password, revokes the user's other sessions; `GET /api/auth/sessions` lists own sessions, `POST /api/auth/sessions/:id/revoke` revokes only own sessions (another user's id returns 404); display name change.
  - All routes need the CSRF token (tested) and the session hook.
  - Deactivating a user (or demoting an admin) in the same transaction consumes every unused invite link that user created and every open reset link for that user; an integration test shows an admin-role invite created by a since-deactivated admin no longer works (P1-20 review A, L1).
- Verify: `npx jest test/integration/users`.

### P1-22 · Web foundation: shell, router, API client, auth context, styles, announcer

- Tier: standard. Depends on: P1-15, P1-06.
- Requirements: REQ-UI-07, REQ-UI-10, REQ-LIVE-03, REQ-ACC-03.
- Design: design.md §16.1, design.md §16.2, design.md §16.7, design.md §16.8.
- Files: `src/web/app/App.tsx`, `src/web/app/router.tsx`, `src/web/api/client.ts`, `src/web/app/auth.tsx`, `src/web/components/Announcer.tsx`, `src/web/styles/global.css`, `src/web/api/client.test.ts`, `src/web/components/Announcer.test.tsx`.
- Acceptance:
  - API client wraps `fetch` with `AbortSignal`, JSON, `X-CSRF-Token` from the session, error body to typed `Result`, and a `useLatest` helper so stale responses are ignored; effects return cleanups.
  - CSS variables for light and dark (`prefers-color-scheme`), 2 px `:focus-visible` outlines, `prefers-reduced-motion`, skip link, landmark layout, system font stack, no UI kit.
  - `Announcer` has one polite live region and one `role="alert"` region, coalesces within 2 s, shows at most 3 lines then "N more updates", and never includes retro text.
  - Router handles `/login`, `/setup`, `/invite/:token`, `/reset/:token`, `/settings/:tab`, and redirects a signed-in user at `/` to `/settings/account` (Phase 1 behaviour); unknown routes render Not found.
  - React Testing Library tests cover stale-response handling, CSRF header, and announcer coalescing.
- Verify: `npm test -- src/web`.

### P1-23 · Public screens: login, invite accept, password reset

- Tier: standard. Depends on: P1-22, P1-20.
- Requirements: REQ-ACC-03, REQ-ACC-05, REQ-ACC-06, REQ-UI-10.
- Design: design.md §16.2, design.md §6.
- Files: `src/web/pages/Login.tsx`, `src/web/pages/InviteAccept.tsx`, `src/web/pages/ResetPassword.tsx`, `src/web/pages/Login.test.tsx`, `src/web/pages/InviteAccept.test.tsx`.
- Acceptance:
  - Login form with labelled fields, error and rate-limit messages (uses `Retry-After`), keyboard-only operation, loading and error states; redirect after login.
  - Invite page shows the invite details or a "link no longer works" message for 410; accepting signs the user in; reset page sets a new password and signs in.
  - Tests assert accessible names, focus moves to the first error, and no password is kept in state after submit.
- Verify: `npm test -- src/web/pages`.

### P1-24 · Setup wizard UI (Phase 1 scope) and Setup complete screen

- Tier: standard. Depends on: P1-23, P1-19.
- Requirements: REQ-ACC-01, REQ-ACC-02, REQ-ACC-09, REQ-UI-10.
- Design: design.md §16.2, design.md §2.6.
- Files: `src/web/pages/Setup.tsx`, `src/web/features/wizard/WizardSteps.tsx`, `src/web/pages/SetupComplete.tsx`, `src/web/pages/Setup.test.tsx`.
- Acceptance:
  - `/setup` asks for the setup code, display name, username, optional email and password (10 to 128), shows server validation errors per field, and shows only steps whose phase has shipped (step 1 now); steps resume from saved progress.
  - After success it shows "Setup complete" with links to Account settings, Users and invites, and the model step is skipped when not present; then `/settings/account` shows the display name.
  - When `needsSetup` is false `/setup` redirects to `/login`.
  - Tests cover validation, 403 wrong code message, 429 message, resume, and focus management.
- Verify: `npm test -- src/web/pages/Setup`.

### P1-25 · Settings pages: account, sessions, users, invites, reset links

- Tier: standard. Depends on: P1-24, P1-21.
- Requirements: REQ-ACC-05, REQ-ACC-06, REQ-ACC-07, REQ-ACC-10, REQ-UI-09.
- Design: design.md §16.9, design.md §5.2.
- Files: `src/web/pages/Settings.tsx`, `src/web/features/settings/AccountTab.tsx`, `src/web/features/settings/UsersTab.tsx`, `src/web/features/settings/InviteLinkDialog.tsx`, `src/web/features/settings/UsersTab.test.tsx`.
- Acceptance:
  - Account tab: display name, change password (current password required), own sessions list with revoke; Users tab (admin only): list, role select, active toggle, create invite and reset link in a native `<dialog>` that shows the link once with a copy button and a clear "shown once" warning.
  - Last-admin 409 shown as a clear message; non-admins never see the Users tab.
  - All controls native and keyboard-operable; tests cover the dialog focus trap, copy button, and error states.
- Verify: `npm test -- src/web/features/settings`.

### P1-26 · Dev runner and e2e server: `npm run dev`, scripts/e2e-server.ts

- Tier: standard. Depends on: P1-15, P1-08, P1-25.
- Requirements: REQ-DEP-08, REQ-TEST-03, REQ-TEST-02.
- Design: design.md §2.1, design.md §2.6.
- Files: `scripts/dev.ts`, `scripts/e2e-server.ts`, `vite.config.ts`, `package.json`.
- Acceptance:
  - `npm run dev` starts embedded Postgres unless `DATABASE_URL` is set, runs migrations, then `tsx watch` for the server and Vite dev with `/api` proxied; it needs only Node and npm and shuts everything down on Ctrl+C.
  - `scripts/e2e-server.ts` starts a fresh embedded Postgres, migrates, starts the built app on a free port, captures the server stdout, writes the setup code to the file named by `ANSON_SETUP_CODE_FILE`, prints the base URL, and stops cleanly; a placeholder hook exists for the fake LLM server on a second port (filled in Phase 3).
  - A smoke script run (`tsx scripts/e2e-server.ts` in the background, `curl /api/health`, then stop) works and leaves no `postgres` process.
- Verify: `npm run build`; `npx tsx scripts/e2e-server.ts --self-test`.

### P1-27 · Playwright config and `e2e/setup-wizard.spec.ts` (Phase 1) with axe and screenshots

- Tier: standard. Depends on: P1-26.
- Requirements: REQ-TEST-03, REQ-ACC-09, REQ-ACC-01, REQ-ACC-02, REQ-ACC-03, REQ-UI-07.
- Design: design.md §2.4, design.md §2.6.
- Files: `playwright.config.ts`, `e2e/setup-wizard.spec.ts`, `e2e/support/shot.ts`, `e2e/support/axe.ts`, `package.json`.
- Acceptance:
  - Projects `chromium` (against `scripts/e2e-server.ts`, in `npm run e2e` which builds first) and `smoke` (against `ANSON_BASE_URL`, `npm run test:e2e:smoke`); `ollama` project is added in Phase 3.
  - The spec gets the setup code (`ANSON_SETUP_CODE`, else `ANSON_SETUP_CODE_FILE`, else `docker compose logs anson` match `Anson setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})`), opens `/setup`, completes step 1, sees "Setup complete", lands on `/settings/account` showing the display name, logs out, logs in again and lands on the same page.
  - axe (`@axe-core/playwright`) runs on `/setup`, `/login` and the landing page in light and dark with zero serious or critical violations; `shot(page, name)` saves `.agents/screenshots/setup-wizard-<name>.png`.
  - A wrong-code attempt shows an error and creates no user; the spec passes on a clean run twice in a row.
  - Playwright starts the app through startE2eServer() (scripts/e2e-server.ts) in globalSetup and stops it gracefully in globalTeardown; it does not use the webServer option, because webServer force-kills the process tree and leaves e2e and pg-test dirs. After npm run e2e, npm run check:test-leftovers is clean on Windows and Linux (orchestrator decision after the P1-26 review).
- Verify: `npm run e2e`; `npx playwright test e2e/setup-wizard.spec.ts --project=chromium`.

### Phase 1 gate

Commands, in order (all must pass):

- `npm ci`
- `npm run verify`
- `npm run e2e`
- `npm run check:prod-deps`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: Docker smoke test (`docker build`, `docker compose -p anson-smoke up -d --wait`, `npm run test:e2e:smoke`, backup/restore rehearsal per design 17.7) is required (Docker Desktop installed 2026-12-16); the same wizard spec runs locally as Playwright project `chromium` against `scripts/e2e-server.ts`. `npm run check:prod-deps` must be run after `npm ci --omit=dev` in a scratch copy (the script itself documents this); the gate may instead rely on the CI job. The gate verifier looks at `.agents/screenshots/setup-wizard-*.png`.

## Phase 2: Boards, members and roles, work items, sprints, command layer, history, live updates, Board and Backlog pages, seed data

**Goal.** The single command pipeline (validate, permission, version check, state plus event in one transaction, SSE push), every board, item, sprint, comment, link, column, member and undo command, read endpoints, server-sent events, sanitized markdown, the Board, Backlog, item drawer and Settings (board, members) pages, wizard steps 3 and 4, and deterministic seed data (one `DEMO` board, five finished sprints, an active sprint).

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P2-01 | standard | Fractional rank keys | - |
| P2-02 | standard | Shared command schemas and pure domain rules | P2-01 |
| P2-03 | complex | Migration 0002: boards, board_state, board_members, columns, invite FK | P2-02 |
| P2-04 | complex | Migration 0003: items, links, comments, sprints, commitments, capacity, events | P2-03 |
| P2-05 | complex | Command pipeline: registry, context loader, permissions, version check, events, notify | P2-04, P1-17, P1-09 |
| P2-06 | complex | Board and column commands (create, update, archive, restore, columns) | P2-05 |
| P2-07 | complex | Member commands, board invites, last-owner rule | P2-06, P1-20 |
| P2-08 | complex | Item commands: create, update, toggle criterion, assign | P2-07 |
| P2-09 | complex | Item commands: move, rank, sprint, archive, links, rank rebalance | P2-08 |
| P2-10 | complex | Comment commands and sprint planning commands | P2-09 |
| P2-11 | complex | Sprint start and complete commands | P2-10 |
| P2-12 | complex | Undo as a new command (events, sprint start and complete guards) | P2-11 |
| P2-13 | standard | SSE bridge, board hub, stream endpoint | P2-05 |
| P2-14 | standard | REST: generic command endpoint, board and member routes, route registry guard | P2-12, P2-13 |
| P2-15 | standard | REST reads: items, search, history, sprints, events feed | P2-14 |
| P2-16 | standard | Deterministic seed data generator and `npm run seed:demo` | P2-15 |
| P2-17 | standard | Seed integration tests: determinism, idempotency, shape | P2-16 |
| P2-18 | standard | Markdown rendering with sanitization and XSS corpus | P1-22 |
| P2-19 | standard | Web shell: sidebar, board switcher, nav, board context, live updates hook | P2-14, P1-22 |
| P2-20 | standard | Board page: columns, cards, Move to menu, WIP, drag extra | P2-19, P2-18 |
| P2-21 | standard | Backlog page: ordered lists, rank menu, filters, inline add | P2-20 |
| P2-22 | standard | Sprint planning UI: capacity, goal, start and complete dialogs | P2-21 |
| P2-23 | standard | Item drawer: fields, criteria, links, comments, history, conflicts | P2-21 |
| P2-24 | standard | Create-board form and wizard steps 3 and 4 | P2-19, P1-24 |
| P2-25 | standard | Settings tabs: board, members, columns editor, archive | P2-24 |
| P2-26 | standard | Playwright specs: Board, Backlog, item drawer, live updates, accessibility | P2-22, P2-23, P2-25, P2-17 |
| P2-27 | standard | Setup-wizard spec grows: create board and invite | P2-26, P2-24 |
| P2-28 | standard | List open invites: board and instance invite list routes, Members and Users tabs show them | P2-25 |

### P2-01 · Fractional rank keys

- Tier: standard. Depends on: none.
- Requirements: REQ-ITM-07.
- Design: design.md §3.4.
- Files: `src/shared/rank.ts`, `src/shared/rank.test.ts`.
- Acceptance:
  - `rankInitial()` is `"V"`; `rankBetween(a,b)`, `rankAfter`, `rankBefore` return keys strictly between neighbours over base-62 digits `0-9A-Za-z`, compared with the "C" collation order, never ending in `0`, extending by a digit when there is no room.
  - Property tests (seeded RNG): random insert and move sequences stay sorted and unique; ties sort by id in the comparator helper.
  - The 1,000-move test moves one item 1,000 times between random neighbours and asserts exactly one rank changed per move and the order stays consistent.
  - A `needsRebalance(keys)` helper reports true when any key exceeds 64 characters and a `rebalanceKeys(n)` helper returns evenly spaced 4-character keys.
- Verify: `npm test -- src/shared/rank`.

### P2-02 · Shared command schemas and pure domain rules

- Tier: standard. Depends on: P2-01.
- Requirements: REQ-CMD-02, REQ-ITM-01, REQ-ITM-02, REQ-ITM-03, REQ-ITM-04, REQ-ITM-09, REQ-SPR-05, REQ-BRD-05.
- Design: design.md §4.3, design.md §3.3.
- Files: `src/shared/commands/common.ts`, `src/shared/commands/items.ts`, `src/shared/commands/sprints.ts`, `src/shared/commands/boards.ts`, `src/server/domain/rules.ts`, `src/server/domain/rules.test.ts`, `src/shared/commands/commands.test.ts`.
- Acceptance:
  - Zod v4 strict schemas for every Phase 2 command input exactly as in design 4.3 (`Id`, `Ver`, `Points` scale, `Criterion`, `Label`, `ItemType`, `Priority`, `ItemRef`, item, comment, sprint, board, column and member inputs).
  - Pure domain functions with tests: allowed parent matrix (Epic none; Story, Bug, Spike an Epic or none; Task a Story, Bug, Spike, Epic or none), blocked computation (non-empty `blockedReason` or an open incoming `blocks` link from a non-done item), blocks-cycle detection, link validation (no self, no duplicate), WIP over-limit check, status-group rules (one To Do and one Done column kept), sprint date overlap check, capacity arithmetic (available days, focus factor, team total).
  - Unknown keys fail validation and error `fields[].path` names the offending key.
- Verify: `npm test -- src/shared/commands src/server/domain`.

### P2-03 · Migration 0002: boards, board_state, board_members, columns, invite FK

- Tier: complex. Depends on: P2-02.
- Requirements: REQ-BRD-04, REQ-BRD-03, REQ-BRD-05, REQ-CMD-11, REQ-CMD-12.
- Design: design.md §3.1, design.md §3.2, design.md §3.5.
- Files: `migrations/0002_boards.sql`, `test/integration/migration-0002.int.test.ts`.
- Acceptance:
  - Creates `boards` (key check `^[A-Z][A-Z0-9]{1,5}$`, unique, `unique(id)` for composite FKs), `board_state` (no version column), `board_members` (PK board+user, CHECK Anson never `owner`), `columns` (`unique(board_id,id)`, rank, wip, status group enumeration, archived) and adds the foreign key from `invites.board_id` to `boards`; grants follow design 3.5 (no DELETE).
  - The board-scoped test reads `information_schema` and asserts every table outside the instance list has a non-null `board_id` and composite FKs to parents; it is written to extend automatically with later migrations.
  - Integration test as `anson_app`: Anson cannot become owner (CHECK), cross-board column references are rejected.
  - The migration extends guard_anson_user to also freeze the Anson row username and is_active (P1-13 review L5: renaming frees the reserved name).
- Verify: `npx jest test/integration/migration-0002 test/integration/grants`.

### P2-04 · Migration 0003: items, links, comments, sprints, commitments, capacity, events

- Tier: complex. Depends on: P2-03.
- Requirements: REQ-CMD-06, REQ-BRD-04, REQ-ITM-07, REQ-SPR-02, REQ-CMD-11.
- Design: design.md §3.2, design.md §3.4, design.md §4.4.
- Files: `migrations/0003_items_sprints_events.sql`, `test/integration/migration-0003.int.test.ts`.
- Acceptance:
  - Creates `items` (key, number, rank `text collate "C"`, criteria jsonb, labels, `done_at`, `blocked_reason`, `last_anson_event_id`, generated `search` tsvector over title and description with a GIN index, composite FKs), `item_links`, `comments`, `sprints` (partial unique index: one active sprint per board; unique number per board; `start_no`), `sprint_commitments` (append-only, keyed by `start_no`), `sprint_capacity`, and `events` (identity id, all columns of design 3.2, `undo_of`, `command_id`, `payload` jsonb) with indexes (board,id), (item,id).
  - `events`, `sprint_commitments` get the `forbid_update_delete()` trigger and INSERT/SELECT-only grants; every other table gets SELECT, INSERT, UPDATE only.
  - Integration test: second active sprint rejected by the partial unique index, duplicate item number rejected, events UPDATE/DELETE rejected even for the owner role, grants test still passes.
  - Carry-over from the P2-03 review: `is_iso_weekday_set` (0002) is replaced so multi-dimensional arrays are rejected (`array_ndims(days) = 1`); invites get the CHECK `(board_id is null) = (board_role is null)`; `audit_log.board_id` gets a foreign key to `boards` (nullable). Each has an integration test.
- Verify: `npx jest test/integration/migration-0003 test/integration/grants`.

### P2-05 · Command pipeline: registry, context loader, permissions, version check, events, notify

- Tier: complex. Depends on: P2-04, P1-17, P1-09.
- Requirements: REQ-CMD-01, REQ-CMD-02, REQ-CMD-03, REQ-CMD-04, REQ-CMD-05, REQ-CMD-06, REQ-CMD-09, REQ-BRD-03, REQ-BRD-04.
- Design: design.md §4.1, design.md §4.2, design.md §4.4, design.md §5.4.
- Files: `src/server/commands/registry.ts`, `src/server/commands/pipeline.ts`, `src/server/commands/context.ts`, `src/server/commands/permissions.ts`, `src/server/commands/events.ts`, `test/integration/pipeline.int.test.ts`.
- Acceptance:
  - `executeCommand(name, rawInput, ctx)` implements the five steps of design 4.2: Zod validation (strict; Anson `reason` 1 to 200 chars required for Anson callers), `loadBoardContext` as the only place membership is read (non-member and non-admin gets `not_found`; archived board gives `invalid_state` except `board.restore` by an Admin; Admin acts as Owner), role check from the minRole table (`forbidden`), per-board advisory lock taken first so event ids are commit-ordered, `load` with `FOR UPDATE` and `expectedVersion` compare returning `version_conflict` with current values, `run` plus events inserted in the same transaction (shared `command_id`, injected Clock time, actor, trigger fields), `pg_notify` on channel `anson_board` inside the transaction.
  - `CommandDef` includes `ansonAllowed` (default false), `proposable`, `actionTypes` (stub returning `[]` until Phase 3) and `minRole`; a golden-list test asserts the Anson allow-list equals the list in design 4.3 (initially empty for Phase 2 commands that are allowed, filled as defined).
  - Fault-injection test: when the event insert throws, the state change rolls back (REQ-CMD-05#1); two edits from the same version give one success and one `version_conflict` and no silent overwrite; a successful change bumps version by exactly 1; counters in `board_state` never bump `boards.version`.
  - Known DB errors map to Result codes through `mapPgError`; unexpected exceptions return `internal` with only a request id; a viewer calling a member command gets `forbidden`; every non-member attempt returns `not_found`.
  - AUTONOMY_MODES lives in src/shared/autonomy.ts next to AUTONOMY_ACTION_TYPES, and src/server/audit/schemas.ts imports it instead of hard-coding the enum (P2-02 review L1).
  - Carry-over from the P2-04 review: the pipeline writes events with actor rules the schema does not enforce: `actor_type='anson'` always uses the Anson user's id and carries trigger, run and reason as the design requires; `actor_type='user'` never uses the Anson id; `system` events have no `actor_id`; `reason`, when present, is non-empty. Unit or integration tests cover each rule.
- Verify: `npx jest test/integration/pipeline`.

### P2-06 · Board and column commands (create, update, archive, restore, columns)

- Tier: complex. Depends on: P2-05.
- Requirements: REQ-BRD-01, REQ-BRD-05, REQ-BRD-06, REQ-SEC-06, REQ-CMD-02.
- Design: design.md §4.3, design.md §3.3.
- Files: `src/server/commands/board.ts`, `src/server/commands/columns.ts`, `test/integration/board-commands.int.test.ts`.
- Acceptance:
  - `board.create` (any signed-in user; one transaction creates the board, `board_state`, the owner membership, Anson membership as Member, the columns with defaults To Do, In Progress (WIP 5), Review (WIP 3), Done, working days Mon to Fri, 14-day sprints starting Monday, Autopilot); duplicate key returns 409 `key_taken`; key and time zone (IANA via `Intl.DateTimeFormat`) validated.
  - `board.update` (Owner, `expectedVersion`, applies to future sprints only), `board.archive` (Owner) and `board.restore` (Admin) write `audit_log` rows with ids only; an archived board rejects every write with `invalid_state`.
  - `column.create/update/reorder/archive`: status group fixed at creation, a column with items cannot be archived without `moveItemsTo` naming another active column, a board always keeps one To Do and one Done column, renaming changes no stored status group.
  - Integration tests cover each rule, role checks, and audit rows.
  - Carry-over from the P2-05 review: commands that take user-supplied ids of other board rows pre-check them in `load` (returning `not_found` or `invalid_parent`) or list the composite FK in `constraintErrors`, so a cross-board id never answers `internal`; every command test asserts the version bump of exactly 1 and a stale `expectedVersion` giving `version_conflict`.
  - Carry-over from the P2-05 review (A-L8): the pipeline scrubs every error Result a command returns (for example from `tx.tryQuery`/`mapPgError`), so no constraint name or `error.constraint` reaches the client; a test returns such a Result from a test command and asserts the scrubbed shape.
- Verify: `npx jest test/integration/board-commands`.

### P2-07 · Member commands, board invites, last-owner rule

- Tier: complex. Depends on: P2-06, P1-20.
- Requirements: REQ-BRD-03, REQ-ACC-05, REQ-SEC-06, REQ-BRD-04.
- Design: design.md §4.3, design.md §6, design.md §5.2.
- Files: `src/server/commands/members.ts`, `src/server/auth/board-invites.ts`, `src/server/api/board-invites.ts`, `test/integration/members.int.test.ts`.
- Acceptance:
  - `member.add/setRole/remove` (Owner): removal sets `removed_at` and history keeps naming the person; the board always keeps at least one Owner (409 `last_owner`); Anson can never be Owner or changed; audit rows with ids only.
  - `POST /api/boards/:key/invites` (Owner) creates an invite with a board role; accepting adds the `board_members` row in the same transaction as the user creation; a signed-in user opening an invite is handled by the accept path; the creating Owner or an Admin can revoke.
  - Invite and accept paths from Phase 1 now fill `invites.board_id` and `board_role`; tests prove an expired or revoked board invite returns 410 and adds no membership.
  - Every member command takes the per-board lock (`FOR NO KEY UPDATE` on `boards`) before reading owners; an integration test runs two concurrent demotions of the last two Owners and proves exactly one succeeds and the other returns 409 `last_owner`; a test covers removing and re-adding a member (upsert clears `removed_at`) under the runtime role's grants.
- Verify: `npx jest test/integration/members`.

### P2-08 · Item commands: create, update, toggle criterion, assign

- Tier: complex. Depends on: P2-07.
- Requirements: REQ-ITM-01, REQ-ITM-02, REQ-ITM-03, REQ-ITM-09, REQ-CMD-01, REQ-CMD-04, REQ-SEC-01.
- Design: design.md §4.3, design.md §4.4, design.md §3.2.
- Files: `src/server/commands/items.ts`, `src/server/commands/snap.ts`, `src/server/domain/keys.ts`, `test/integration/item-commands.int.test.ts`.
- Acceptance:
  - `item.create` takes the next number from `board_state.next_item_number` in the same transaction (two parallel creates never share a number; keys never reused), validates parent rules (`invalid_parent` 422), ranks last in the target column unless `position` is given, and stores description up to 20,000 chars raw.
  - `item.update` edits title, description, criteria (add, edit, reorder, tick, remove with stable ids), points, priority, labels (max 10), parent, `blockedReason` and returns `version_conflict` on a stale `expectedVersion`; `item.toggleCriterion` records the criterion id in the event; `item.assign` requires an active non-Anson board member.
  - Every item event stores `payload.before`, `payload.after` and `payload.snap {group, points, sprintId, archived, columnId}` and sets `items.last_anson_event_id` when the actor is Anson (Phase 3 fills it).
  - Integration tests: events written in the same transaction, conflict path, label and criteria limits, assignee rules.
  - blockedReason is trimmed before validation and storage, so a whitespace-only reason is rejected and the stored value, isBlocked and any SQL check agree (P2-02 review L3).
  - Carry-over from the P2-06 review: every free-text input (descriptions, goals, notes, `blockedReason`, comment bodies) rejects NUL and other disallowed control characters with `validation_failed`, never `internal`; a shared helper in src/shared/commands/common.ts covers multi-line text (tab, LF, CR allowed) and is tested.
- Verify: `npx jest test/integration/item-commands`.

### P2-09 · Item commands: move, rank, sprint, archive, links, rank rebalance

- Tier: complex. Depends on: P2-08.
- Requirements: REQ-ITM-04, REQ-ITM-06, REQ-ITM-07, REQ-ITM-08, REQ-ITM-09, REQ-BRD-05, REQ-CMD-06.
- Design: design.md §4.3, design.md §3.4, design.md §4.4.
- Files: `src/server/commands/item-moves.ts`, `src/server/commands/links.ts`, `src/server/commands/rebalance.ts`, `test/integration/item-moves.int.test.ts`.
- Acceptance:
  - `item.move` (optional position; without it the rank is unchanged), sets `done_at` when entering a Done-group column and clears it on leaving, returns `wipWarning` when the target column is over its soft limit; `item.rank` rewrites exactly one rank (neighbours locked with `FOR UPDATE`); `item.setSprint` records scope-change events when the sprint is active.
  - `item.archive/unarchive` (archiving an Epic with active children returns 409 unless `archiveChildren`, which archives them in the same transaction) and `item.link/unlink` (blocks-cycle, duplicate and self-link return 422; unlink sets `removed_at`).
  - `rank.rebalance` (system actor only, never callable by users) renumbers a board in one transaction with one count-only event when any key exceeds 64 chars.
  - Integration test repeats the 1,000-move check against the database: exactly one row changes rank per move.
  - Moving or ranking next to neighbours whose rank keys are equal (or too close for rankBetween) triggers a rebalance of that list in the same transaction instead of a 500; rankBetween throws on tied keys (P2-01 review, L3).
  - itemRankInput.position requires exactly one of afterItemId or beforeItemId (or an explicit top/bottom anchor if the design has one); {} is rejected. Add the undo.event, undo.run and rank.rebalance schemas the design lists if this task or P2-12 needs them (P2-02 review L2, L4).
  - Carry-over from the P2-04 review: `item.setSprint` rejects an archived sprint, and item reads treat a sprint with `archived_at` set as no sprint.
  - Carry-over from the P2-06 review: `item.move` uses the same `done_at` rule (`doneAtChange`) and the same `item.moved` payload `snap` shape as `column.archive` (src/server/commands/columns.ts), shared from one helper, with a test that both produce identical payloads for the same transition.
  - Carry-over from the P2-08 review: rank rebalance also triggers when a new or moved item's key would exceed 64 characters (as `column.create`/`column.reorder` do in P2-06), so `item.create` appends and repeated inserts at one anchor stay short; `item.create` uses the same helper; a test creates 400 items at one anchor and asserts every key is at most 64 characters.
- Verify: `npx jest test/integration/item-moves`.

### P2-10 · Comment commands and sprint planning commands

- Tier: complex. Depends on: P2-09.
- Requirements: REQ-ITM-05, REQ-SPR-01, REQ-SPR-04, REQ-SPR-05, REQ-CMD-06.
- Design: design.md §4.3.
- Files: `src/server/commands/comments.ts`, `src/server/commands/sprint-planning.ts`, `test/integration/sprint-planning.int.test.ts`.
- Acceptance:
  - `comment.add/edit/archive`: Members and Owners add (Viewer gets `forbidden`), only the author edits (earlier text stays in the event `before`), the author or an Owner archives; comments are never deleted.
  - `sprint.create` (default name "Sprint N" from `board_state.next_sprint_number`, default end = start + sprint length ending on a working day, goal up to 300 chars, no overlap with another non-completed sprint), `sprint.update` (goal editable until completion, notes after), `sprint.setCapacity` (`daysOff` 0.5 steps within working days, `focusFactor` 0.1 to 1.0 default 0.8).
  - Integration tests: overlap rejection, role checks, capacity bounds, goal limit.
- Verify: `npx jest test/integration/sprint-planning`.

### P2-11 · Sprint start and complete commands

- Tier: complex. Depends on: P2-10.
- Requirements: REQ-SPR-02, REQ-SPR-03, REQ-CMD-05, REQ-CMD-07.
- Design: design.md §4.3, design.md §4.4, design.md §3.2.
- Files: `src/server/commands/sprint-lifecycle.ts`, `test/integration/sprint-lifecycle.int.test.ts`.
- Acceptance:
  - `sprint.start`: only one active sprint (partial unique index, `invalid_state` otherwise), writes `sprint_commitments` rows with points at that moment under the current `start_no`, stores `committed_points` and `committed_item_count`, returns 422 for an empty sprint unless `allowEmpty`; scope changes afterwards are recorded events.
  - `sprint.complete`: per-item carry-over (`next_sprint` creating one if none planned, `backlog`, or a named planned sprint; default next sprint); Done-group items stay; stores `completed_points` and `completed_item_count`; all moves in one transaction with one event per changed item sharing a `command_id`; a completed sprint cannot be restarted or edited except its summary notes.
  - Integration tests cover empty start, double start, carry-over variants, and events sharing a command id.
  - Carry-over from the P2-04 review: tests prove the sprint state machine in the command layer (planned -> active -> completed only, plus undo of start and complete): an active sprint always has `start_no >= 1` and `started_at`, a completed sprint cannot return to planned except via undo, and every commitment row's `start_no` equals the sprint's current `start_no` when written.
  - Carry-over from the P2-10 review: the planned-sprint insert used by `sprint.create` is extracted as an exported helper (for example `insertPlannedSprint` in src/server/commands/sprint-planning.ts) and reused by `sprint.complete` to create the next sprint; capacity and commitment maths clamp stored `daysOff` to the sprint's current working days (it can exceed them after a sprint shrinks or `board.update` changes `workingDays`), with tests for both cases; the clamping rule is recorded in docs/decisions.md.
- Verify: `npx jest test/integration/sprint-lifecycle`.

### P2-12 · Undo as a new command (events, sprint start and complete guards)

- Tier: complex. Depends on: P2-11.
- Requirements: REQ-CMD-07, REQ-CMD-09.
- Design: design.md §4.4.
- Files: `src/server/commands/undo.ts`, `src/server/commands/undo-inverse.ts`, `test/integration/undo.int.test.ts`.
- Acceptance:
  - `undo.event` builds the inverse from `payload.before` for field edits (only fields whose current value still equals `payload.after[field]`, others skipped and listed in `skippedFields`), created entities (archive), archive (unarchive), move (move back with column and rank), sprint set, links, comments, capacity; nothing restorable returns `undo_conflict`; undo of an undo restores the first change; events flagged not undoable are refused.
  - `sprint.started` undo only while the sprint is still active, nothing later changed its items' sprint and no item moved to done; it reverts to `planned`, nulls `committed_*`, keeps the commitment rows under their `start_no`; a restart uses `start_no + 1`; `sprint.completed` undo has the similar guard.
  - The inverse runs through the normal pipeline with `undo_of` set and the acting user's trigger (`manual`, design 4.4: the same trigger as the user's click; amended by the P2-12 review); `undo.run` is implemented as a reusable function (used in Phase 3 for Anson runs) that applies all or nothing and lists conflicts.
  - Integration tests for each family plus start, undo, restart producing a new commitment set.
  - Carry-over from the P2-05 review: before undo first uses `applyCommand`, `applyParsed` asserts that a child's `lockUserIds` were all locked by the parent (`ctx.lockedUserIds`, amended by the P2-12 review) (else `internal`, tested), and a `mergeRuns` helper merges children's events, audit rows and notifications into the parent (tested).
  - Carry-over from the P2-08 review: undo that replays through a command which now refuses (an assignee who left, was deactivated or became a Viewer gives `validation_failed`; a since-archived parent gives `invalid_parent`) returns an undo conflict with a plain reason, never `internal`; tests cover both.
  - Carry-over from the P2-09 review: undo of `item.moved`/`item.ranked` places the item by position (neighbours), not by the old rank key, because a rebalance may have renumbered keys in between; a test rebalances between a move and its undo.
  - Carry-over from the P2-09 review: undo of `item.unlinked` when an end item has since been archived, and other replays the current rules refuse (completed or archived sprint, archived column), return `undo_conflict` with a plain reason; tests cover the unlinked-archived case.
  - Carry-over from the P2-10 review: design 4.3 marks `comment.archived` and `comment.edited` undoable; undo uses internal-only inverses (an unarchive step for comments and an edit replay that is not limited to the author when performed as an undo by someone design 4.4 allows), never exposed as user commands, never in the Anson allow-list, with tests; `sprint.capacitySet` undo of a created row resets it to 0 days off and focus 0.8.
  - Carry-over from the P2-10 review: undo of `sprint.capacitySet` restores the stored `before` values without re-running the `daysOff` working-day validation (the sprint or working days may have changed since), with a test.
- Verify: `npx jest test/integration/undo`.

### P2-13 · SSE bridge, board hub, stream endpoint

- Tier: standard. Depends on: P2-05.
- Requirements: REQ-LIVE-01, REQ-LIVE-02, REQ-CMD-05.
- Design: design.md §4.5.
- Files: `src/server/sse/bridge.ts`, `src/server/sse/hub.ts`, `src/server/api/stream.ts`, `test/integration/sse.int.test.ts`.
- Acceptance:
  - One dedicated `LISTEN anson_board` connection as `anson_app` reconnects with backoff and emits `resync` to every stream on reconnect; the hub keeps `Map<boardId, Set<Stream>>` and writes `id/event/data` frames with no free text in the data.
  - `GET /api/boards/:key/stream` checks session and membership (non-member 404); `Last-Event-ID: n` replays up to 500 events from `events` and sends `event: resync` beyond that; a `: ping` comment every 25 s.
  - Notifications fire only on commit (a rolled-back command produces no frame); integration test opens two streams for two boards and proves isolation.
  - Carry-over from the P2-07 review: the hub LISTENs on `anson_control` (payloads `{userId, boardId}` from `member.remove` and `{userId}` from deactivation, see docs/decisions.md P2-07) and closes the affected user's streams for that board, or all their streams, at once; integration tests prove a removed member's and a deactivated user's open streams close without waiting for the 60 s timer.
- Verify: `npx jest test/integration/sse`.

### P2-14 · REST: generic command endpoint, board and member routes, route registry guard

- Tier: standard. Depends on: P2-12, P2-13.
- Requirements: REQ-CMD-01, REQ-BRD-02, REQ-BRD-04, REQ-CMD-09.
- Design: design.md §5.1, design.md §5.2, design.md §5.4.
- Files: `src/server/api/commands.ts`, `src/server/api/boards.ts`, `src/server/api/registry.ts`, `test/integration/api-commands.int.test.ts`, `test/integration/isolation.int.test.ts`.
- Acceptance:
  - `POST /api/boards/:key/commands/:name` with `{input}` returns `200 applied`, `202 proposed` (Phase 3) or the error body; `GET /api/boards` (mine; Admin `?all=1`), `POST /api/boards` runs `board.create`, `GET /api/boards/:key`, `GET /api/boards/:key/members`.
  - Every route has a `mutates` registry entry; a guard test spies on `executeCommand` and asserts every `mutates:true` route goes through it, and a second guard asserts only `src/server/commands/**` and `src/server/db/**` contain SQL that writes board data tables (REQ-CMD-01#3).
  - Isolation test: for every command and every read route, a signed-in non-member receives 404 and a member of another board never sees ids from this board (REQ-BRD-04#4).
  - Carry-over from the P2-07 review: the route-registry `mutates` guard allow-lists the invite accept/join paths (`src/server/auth/invites.ts` `joinBoard`), which write `board_members` outside `executeCommand` by design; the guard test names them explicitly.
  - Carry-over from the P2-12 review: the generic command endpoint checks the registry first and answers 404 `not_found` for an unknown or internal-only command name (the `undo.*` internal inverses are never reachable); `undo_conflict` maps to 409 with its `fields`.
- Verify: `npx jest test/integration/api-commands test/integration/isolation`.

### P2-15 · REST reads: items, search, history, sprints, events feed

- Tier: standard. Depends on: P2-14.
- Requirements: REQ-ITM-10, REQ-ITM-11, REQ-CMD-10, REQ-SPR-01, REQ-SPR-02, REQ-SPR-03, REQ-SPR-05, REQ-ITM-09, REQ-CMD-06.
- Design: design.md §5.2, design.md §3.2.
- Files: `src/server/api/items.ts`, `src/server/api/sprints.ts`, `src/server/api/events.ts`, `src/server/domain/queries.ts`, `test/integration/reads.int.test.ts`.
- Acceptance:
  - `GET /api/boards/:key/items` supports `q, type, assignee, label, priority, sprint, column, epic, blocked, archived, limit, cursor`; key match is exact then prefix (`ANS-12`, `ans-1`); other text uses prefix-aware full-text (`word:*` tsquery built safely from user input, injection-proof) over title and description.
  - `GET .../items/:itemKey` (criteria, links in both directions with inverse labels, recent comments, `blocked` flag), `GET .../items/:itemKey/history` (50 per page, newest first, description and comment edits carry before and after text), `GET .../sprints` and `/sprints/:id` (items, commitments, capacity with per-person and team capacity days), `GET .../events` (`after, limit, actor, itemKey, type`).
  - Cursor pagination returns `{items, nextCursor}`; a key from another board returns 404.
  - Integration tests cover filters, search by partial word, archived visibility, pagination and the blocked rule.
  - Carry-over from the P2-04 review: if the events feed filters by actor or sprint, a new forward migration adds the supporting index (for example `(board_id, actor_id, id)`), and readers exclude archived sprints.
  - Carry-over from the P2-14 review: the SQL-scan guard in src/server/api/registry.test.ts also treats the generic write helpers (insertStatement, updateStatement, quoteIdent in src/server/db/sql.ts, and command-layer entry points such as applyParsed) as board writers, so only allow-listed files may import them.
  - Carry-over from the P2-14 review: the non-member vs unknown-board 404 tests in api-commands and isolation compare the status, the full body minus requestId, and the headers minus x-request-id, date and content-length; new read routes are covered the same way.
  - Carry-over from the P2-14 review: GET /api/boards/:key stops returning autonomyMode (design 5.2 keeps the mode on the owner-only /autonomy route), or a decisions.md entry records that all members may see it; and the decisions.md entry on the generic endpoint order is corrected (a missing input is rejected by the envelope with 422 at path input).
- Verify: `npx jest test/integration/reads`.

### P2-16 · Deterministic seed data generator and `npm run seed:demo`

- Tier: standard. Depends on: P2-15.
- Requirements: REQ-CMD-13.
- Design: design.md §2.4, design.md §4.6.
- Files: `src/server/seed/prng.ts`, `src/server/seed/demo.ts`, `src/server/seed/scenario.ts`, `scripts/seed-demo.ts`, `src/server/main.ts`, `package.json`.
- Acceptance:
  - A seeded PRNG (mulberry32 or equivalent) and a fake clock drive the generator; it creates, through commands only, one board `DEMO` with 6 members (one Owner), 5 completed sprints with realistic events (created, estimated, moved across columns, a few blocked, some carry-over, scope changes), one active sprint, and a backlog of unstarted items with epics, stories, bugs, tasks and links.
  - `npm run seed:demo` and `main.ts seed-demo` accept `--seed`, `--board-key` and run against any database; the same seed gives identical data (items, events, timestamps), different seeds give different data.
  - Running twice on the same database is a no-op (detects the existing board key).
  - Events are backdated through the injected clock; the active sprint is mid-way (about day 6 of 10) so burndown and status are meaningful.
- Verify: `npx tsx scripts/seed-demo.ts --help`; `npm run typecheck`.

### P2-17 · Seed integration tests: determinism, idempotency, shape

- Tier: standard. Depends on: P2-16.
- Requirements: REQ-CMD-13, REQ-CMD-06.
- Design: design.md §2.4.
- Files: `test/integration/seed.int.test.ts`, `test/support/seed.ts`.
- Acceptance:
  - Test helper `seedDemo(db, opts)` is reusable by metrics, e2e and eval fixtures.
  - Tests assert exactly one board `DEMO`, 5 completed sprints each with `committed_*` and `completed_*` values, one active sprint, 6 members, no event timestamps in the future of the fake "now", and that events and counters match the items table (no orphan or cross-board rows).
  - Same seed gives byte-identical item and event sets (compare a hash); a different seed differs; a second run changes nothing.
  - Carry-over from the P2-16 review: demo users are recognised by the exact usernames in DEMO_PEOPLE, not by the demo- prefix, so a real user named demo-manager still triggers the real-user guard and a real demo-alex is never adopted or promoted; a test covers it.
  - Carry-over from the P2-16 review: seed tests cover a real mid-run failure (no marker, rerun exits 1), the random password printed exactly once, the --anchor today cap at the real now, and promotion of an existing demo-alex; --help recommends ANSON_DEMO_PASSWORD over --password (process list visibility).
- Verify: `npx jest test/integration/seed`.

### P2-18 · Markdown rendering with sanitization and XSS corpus

- Tier: standard. Depends on: P1-22.
- Requirements: REQ-SEC-01, REQ-ITM-02.
- Design: design.md §16.1.
- Files: `src/web/lib/markdown.ts`, `src/web/lib/markdown.test.ts`, `src/web/components/Markdown.tsx`, `test/fixtures/xss-corpus.json`.
- Acceptance:
  - markdown-it with raw HTML disabled, then DOMPurify; `javascript:` and `data:` links are removed; external links get `rel="noopener noreferrer nofollow"` and `target` is not `_blank` unless safe.
  - An XSS corpus of at least 40 payloads (script tags, event handlers, svg, `javascript:` hrefs, nested markdown tricks, entity-encoded schemes) renders without any script, event attribute or dangerous URL (asserted with DOM queries).
  - `<Markdown>` component renders sanitized output inside a styled container with no `dangerouslySetInnerHTML` outside this one component (lint rule or test).
- Verify: `npm test -- src/web/lib/markdown`.

### P2-19 · Web shell: sidebar, board switcher, nav, board context, live updates hook

- Tier: standard. Depends on: P2-14, P1-22.
- Requirements: REQ-BRD-02, REQ-UI-01, REQ-UI-10, REQ-LIVE-03, REQ-UI-08.
- Design: design.md §16.2, design.md §16.3, design.md §16.7, design.md §4.5.
- Files: `src/web/app/Shell.tsx`, `src/web/app/BoardSwitcher.tsx`, `src/web/app/boardContext.tsx`, `src/web/features/live/useBoardStream.ts`, `src/web/pages/NotFound.tsx`, `src/web/features/live/useBoardStream.test.tsx`.
- Acceptance:
  - Layout with `header`, `nav aria-label="Main"` (Home, Board, Backlog, Retro, Settings), `main`, `aside`; board switcher lists boards the user belongs to (Admin sees all) and remembers the last board for `/`; `/` redirects to the last board, else the first board, else "Create your first board" (a form lands in P2-24); unknown and non-member boards show the same Not found page.
  - `useBoardStream(key)` opens one `EventSource` per board per browser (Web Lock owner relays through `BroadcastChannel`), maps event types to React Query invalidations, sends human-readable strings to the Announcer (ignores the user's own actions, no retro text), reconnects with `Last-Event-ID`, and refetches on `resync`.
  - Loading, empty and error states exist for the shell; manual editing works with no model connected (no Anson controls are rendered in Phase 2).
  - Tests cover invalidation mapping, stale responses ignored, announcer coalescing and Not found parity.
  - Carry-over from the P2-09 review: the live-updates hook refetches item ranks for the board when it receives `board.ranksRebalanced` (a rebalance changes rank keys without bumping item versions); a component test covers it.
  - Carry-over from the P2-13 review: the live-updates hook follows the stream contract in .agents/notes/P2-19-sse-client.md (named listeners for board/resync/retro, id-only frames mapped to query invalidations, full refetch on resync, access-lost handling when the stream ends and reconnect gets 401/404).
- Verify: `npm test -- src/web/app src/web/features/live`.

### P2-20 · Board page: columns, cards, Move to menu, WIP, drag extra

- Tier: standard. Depends on: P2-19, P2-18.
- Requirements: REQ-UI-03, REQ-UI-06, REQ-ITM-06, REQ-BRD-05, REQ-ITM-09, REQ-UI-10.
- Design: design.md §16.5.
- Files: `src/web/pages/BoardPage.tsx`, `src/web/features/board/Column.tsx`, `src/web/features/board/Card.tsx`, `src/web/features/board/useMoveItem.ts`, `src/web/features/board/BoardPage.test.tsx`.
- Acceptance:
  - One `<section>` per column with name, count and WIP; over-limit styled and announced as text "over limit"; cards in `<ul>` with a link button opening the drawer, meta line (type, points, assignee, blocked badge with reason), and a native `<select aria-label="Move ANS-12 to">` that runs `item.move`; `@dnd-kit` drag is an extra with keyboard sensors.
  - A move that exceeds a WIP limit succeeds and shows the warning text; a `version_conflict` shows both values; sprint goal and status of the active sprint shown above the board; filters read and write the URL query string.
  - Tests: Move to via keyboard, WIP warning, conflict message, empty board state, no model needed.
  - Carry-over from the P2-19 review (privacy, must fix): a direct user swap (A to B with no signed-out state in between) must never render A's board for B: remount the routes keyed by user id (for example <AppRoutes key={userId}>) or clear the query cache inside AuthProvider before the new user state is set; a test covers the direct swap.
  - Carry-over from the P2-19 review: useBoardStream flushes pending invalidation keys (minimalKeys) on unmount or board change instead of dropping them; on access lost the view query is not removed in a way that flashes Loading or Cannot load before Not found or the login page; anson.lastBoard is cleared only on an explicit sign-out or a user change, not on an expired-session load.
  - Carry-over from the P2-19 review: streamTransport detects an existing owner with locks.request({ifAvailable:true}) (a null lock means an owner exists) so a quiet takeover always resyncs even when two tabs open at once; a non-abort locks.request rejection falls back to a per-tab EventSource instead of being swallowed.
- Verify: `npm test -- src/web/features/board`.

### P2-21 · Backlog page: ordered lists, rank menu, filters, inline add

- Tier: standard. Depends on: P2-20.
- Requirements: REQ-UI-04, REQ-ITM-07, REQ-ITM-10, REQ-UI-06, REQ-ITM-08, REQ-UI-10.
- Design: design.md §16.5.
- Files: `src/web/pages/BacklogPage.tsx`, `src/web/features/backlog/SprintSection.tsx`, `src/web/features/backlog/RankMenu.tsx`, `src/web/features/backlog/FilterBar.tsx`, `src/web/features/backlog/BacklogPage.test.tsx`.
- Acceptance:
  - Sections for planned sprints then Backlog, each an ordered `<ol>` with points totals; rows have a Rank menu (Move up, Move down, To top, To bottom via `item.rank`), an "Add to sprint" select (`item.setSprint`), inline "Add item" at the end, and an Archive action with "Show archived" filter.
  - Filter bar covers text, type, assignee, label, priority, sprint, epic, blocked, archived and keeps filters in the URL query string; key prefix search works (`ans-1`).
  - Tests: rank menu keyboard use, add to sprint, filters round-trip through the URL, empty and error states.
  - Carry-over from the P2-15 review: the items cursor filter hash (filterHash in src/server/domain/cursor.ts) sorts and de-duplicates comma-list values and lower-cases q before hashing, so reordered filters keep a cursor valid; the Backlog client drops its cursor whenever a filter or q changes.
  - Carry-over from the P2-20 review: useMoveItem patches the moved card on success whenever the cached card is still at the starting version (whatever its cached column), so a stale refetch during a move never leaves the card in its old column; BoardPage clears its pending focus target when the moved card is not on the page; a test releases the move after a stale refetch.
  - Carry-over from the P2-20 review: the Board WIP count fetch is invalidated only by column-changing frames (item moved, created, archived or restored, column changes, resync), reads at most a few pages and shows "n or more" beyond that, and shows visible text when the count cannot be read instead of silently falling back; the column header count updates together with the post-move notice.
- Verify: `npm test -- src/web/features/backlog`.

### P2-22 · Sprint planning UI: capacity, goal, start and complete dialogs

- Tier: standard. Depends on: P2-21.
- Requirements: REQ-SPR-01, REQ-SPR-02, REQ-SPR-03, REQ-SPR-04, REQ-SPR-05, REQ-UI-04.
- Design: design.md §16.5.
- Files: `src/web/features/backlog/PlanningPanel.tsx`, `src/web/features/backlog/StartSprintDialog.tsx`, `src/web/features/backlog/CompleteSprintDialog.tsx`, `src/web/features/backlog/CreateSprintDialog.tsx`, `src/web/features/backlog/PlanningPanel.test.tsx`.
- Acceptance:
  - Planning panel for a planned sprint shows per-person days off and focus factor inputs with available days, capacity days and team total; sprint goal editable until completion and shown on Board.
  - Native `<dialog>` for create sprint, start sprint (empty sprint needs explicit confirm) and complete sprint (per-item carry-over choices, default next sprint) with focus trap and Escape handling.
  - Tests: capacity arithmetic displayed matches the shared domain function, carry-over payload, errors for overlapping dates.
  - Carry-over from the P2-21 review: each Backlog sprint section header shows team capacity days next to the points total (REQ-UI-04 #3, design 16.5), from the sprint detail capacity or the members capacity read.
  - Carry-over from the P2-21 review: after Clear filters on the Backlog, keyboard focus moves to the Search field instead of falling to the page body.
- Verify: `npm test -- src/web/features/backlog/PlanningPanel`.

### P2-23 · Item drawer: fields, criteria, links, comments, history, conflicts

- Tier: standard. Depends on: P2-21.
- Requirements: REQ-UI-05, REQ-ITM-02, REQ-ITM-03, REQ-ITM-04, REQ-ITM-05, REQ-ITM-09, REQ-ITM-11, REQ-CMD-04.
- Design: design.md §16.5.
- Files: `src/web/features/item/ItemDrawer.tsx`, `src/web/features/item/CriteriaList.tsx`, `src/web/features/item/History.tsx`, `src/web/features/item/Comments.tsx`, `src/web/features/item/ItemDrawer.test.tsx`.
- Acceptance:
  - Drawer opens at `/b/:key/items/:itemKey` over the current page; edit-on-blur fields (title, description with Markdown preview, points, priority, assignee, labels, parent, blocked reason), native-checkbox criteria with add, edit, reorder, remove, links in both directions with inverse labels, comments, and history paged 50 per page with text diffs for description and comment edits.
  - A `version_conflict` shows both values, keeps the person's text in the field, and offers "Use theirs / Use mine".
  - Focus returns to the opener on close; Escape closes; Viewer sees read-only fields; tests cover blur save, conflict choice, criteria keyboard use and history paging.
  - Carry-over from the P2-09 review: archiving an item with active descendants (any type, not only Epics) shows the 409 as a choice to archive with its children (`archiveChildren: true`); unarchive offers to restore children archived with it; component tests cover both.
  - Carry-over from the P2-12 review: the history tab offers Undo only for events whose `undoable` is true and that have no live undo; it never offers undo for `sprint.startReverted`/`sprint.completionReverted`; undo is requested per original event (a multi-event command is undone through its primary event), and `undo_conflict` reasons are shown as plain text.
  - Carry-over from the P2-21 review: archiving a parent that has active children offers the children choice (archive the children too, or keep them) wherever Archive appears: the item drawer and the Backlog row action (which currently points people to the item page).
- Verify: `npm test -- src/web/features/item`.

### P2-24 · Create-board form and wizard steps 3 and 4

- Tier: standard. Depends on: P2-19, P1-24.
- Requirements: REQ-BRD-01, REQ-ACC-09, REQ-ACC-05, REQ-UI-01.
- Design: design.md §16.2, design.md §2.6.
- Files: `src/web/features/boards/CreateBoardForm.tsx`, `src/web/features/wizard/StepBoard.tsx`, `src/web/features/wizard/StepInvite.tsx`, `src/web/pages/Setup.tsx`, `src/web/features/boards/CreateBoardForm.test.tsx`.
- Acceptance:
  - Create-board form: name, key, time zone (validated list), working days, sprint length (7, 14, 21, 28; default 14), start day, columns editor with status groups and WIP limits, autonomy mode (Autopilot default; stored now, enforced in Phase 3); duplicate key shows the `key_taken` message.
  - Wizard shows steps 1, 3 and 4 (step 2 and 5 appear in Phase 3), resumes from saved progress, step 4 creates invite links with board roles and shows them once; the wizard ends on `/b/:key/board`.
  - The same form is used by "Create your first board" at `/` and by the switcher's "New board".
  - Tests: validation, resume, invite link creation, focus.
- Verify: `npm test -- src/web/features/boards src/web/pages/Setup`.

### P2-25 · Settings tabs: board, members, columns editor, archive

- Tier: standard. Depends on: P2-24.
- Requirements: REQ-UI-09, REQ-BRD-06, REQ-BRD-05, REQ-BRD-03, REQ-ACC-05.
- Design: design.md §16.9.
- Files: `src/web/pages/BoardSettings.tsx`, `src/web/features/settings/BoardTab.tsx`, `src/web/features/settings/ColumnsEditor.tsx`, `src/web/features/settings/MembersTab.tsx`, `src/web/features/settings/BoardTab.test.tsx`.
- Acceptance:
  - Board tab: name, key (read-only), time zone, working days, sprint length, start day, columns editor (add, rename, reorder, WIP limit, archive with move-to), and archive-board action with confirm; edits use `expectedVersion` and show conflicts.
  - Members tab: list with roles, role select, remove, board invite link creation (shown once), last-owner error text; tabs hidden or read-only for roles that cannot use them; Account, Users, Models, Voice tabs appear for the right roles.
  - Tests cover role gating, last-owner message, column archive with move-to.
  - Carry-over from the P2-07 review: the invite page (`InviteAccept.tsx`) reads `invite.board` from the preview; a signed-in user opening a board invite sees the board name and role and joins through `POST /api/invites/:token/join` (never creating a second account); 409 and 410 are shown as plain messages; Owners can create and revoke board invites in the Members tab. Component tests cover each path.
  - Carry-over from the P2-24 review: the CreateBoardForm announcement tests use fake timers (jest.useFakeTimers with userEvent advanceTimers) instead of waiting out the real 2 s Announcer coalescing; the anson.wizardBoard sessionStorage entry is cleared when the wizard finishes and on sign-out.
- Verify: `npm test -- src/web/features/settings`.

### P2-26 · Playwright specs: Board, Backlog, item drawer, live updates, accessibility

- Tier: standard. Depends on: P2-22, P2-23, P2-25, P2-17.
- Requirements: REQ-UI-07, REQ-UI-06, REQ-LIVE-03, REQ-TEST-03, REQ-UI-01, REQ-UI-03, REQ-UI-04, REQ-UI-05, REQ-UI-08, REQ-UI-10, REQ-LIVE-01, REQ-ITM-10.
- Design: design.md §2.4, design.md §16.7, design.md §16.8.
- Files: `e2e/board.spec.ts`, `e2e/backlog.spec.ts`, `e2e/live-updates.spec.ts`, `scripts/e2e-server.ts`, `e2e/support/auth.ts`.
- Acceptance:
  - `scripts/e2e-server.ts` can start with a seeded `DEMO` board (option) and signs specs in as a seeded Owner.
  - Specs load Board, Backlog, an item drawer and the Settings page, run axe in light and dark with zero serious or critical violations, and save screenshots to `.agents/screenshots/` (`board-*.png`, `backlog-*.png`, `drawer-*.png`, `settings-*.png`).
  - Keyboard-only path: move a card with the Move to select, rank an item with the Rank menu, start a sprint, complete it with carry-over; focus is visible (asserted by computed outline).
  - Two browser contexts: a change in one appears in the other within a few seconds and is announced in the polite live region; filters round-trip through the URL.
  - Carry-over from P2-23 review (drawer close): the close guard covers every field with unsaved text or an open error or conflict, not only the focused one (per-field unsaved flag in the item commands; drain returns false once, a second Close closes); requestClose uses try/finally so a rejected save can never leave the drawer unable to close; useCloseItem clears its closing flag if navigate(-1) does not change the location. Unit tests for each.
  - Carry-over from P2-23 review (drawer a11y): the drawer's copy of the live regions must not re-announce a stale alert when the drawer opens, and announcements stay audible while a nested archive or restore dialog is open; the parent conflict label falls back to their parent's key (or a "could not load" text with Retry) instead of "loading its key" forever when the re-read fails or the parent changed again.
  - Carry-over from P2-23 review (Backlog Restore): the detail read before Restore runs inside the Backlog busy/exclusive guard (a double click starts one read) and the restore uses the version from that read. Unit test.
- Verify: `npm run e2e -- e2e/board.spec.ts e2e/backlog.spec.ts e2e/live-updates.spec.ts`.

### P2-27 · Setup-wizard spec grows: create board and invite

- Tier: standard. Depends on: P2-26, P2-24.
- Requirements: REQ-ACC-09, REQ-TEST-03, REQ-ACC-05, REQ-BRD-01.
- Design: design.md §2.6.
- Files: `e2e/setup-wizard.spec.ts`.
- Acceptance:
  - Phase 2 additions to `e2e/setup-wizard.spec.ts`: after admin creation, create the first board through the wizard (name, key, columns), create an invite link, open it in a second browser context, accept, and finish on `/b/:key/board`.
  - The spec still passes as project `chromium` and is written to work against `ANSON_BASE_URL` for the `smoke` project; axe and screenshots on the new steps.
  - Closing the browser mid-wizard and returning resumes at the first unfinished step (asserted).
  - Carry-over from P2-24: the wizard now continues from the admin step to the board step (labels Board name, Board key, Create board, Create invite link, Finish setup, Skip and finish) and ends on /b/:key/board, showing Setup complete only when the board step is skipped; e2e/setup-wizard.spec.ts (also used by the Docker smoke test) is updated to this flow, and the Phase 1 wizard text in design §2.6 is brought in line.
- Verify: `npx playwright test e2e/setup-wizard.spec.ts --project=chromium`.

### P2-28 · List open invites: board and instance invite list routes, Members and Users tabs show them

- Tier: standard. Depends on: P2-25.
- Requirements: REQ-ACC-05, REQ-BRD-04.
- Design: design.md §5.2, design.md §16.9.
- Files: `src/server/api/board-invites.ts`, `src/server/auth/board-invites.ts`, `src/server/api/registry.ts`, `src/web/features/settings/BoardInvites.tsx`, `test/integration/invite-list.int.test.ts`.
- Acceptance:
  - GET /api/boards/:key/invites (session; Owner or Admin acting as Owner; a non-member gets the same 404 as an unknown board, a Member or Viewer gets 403 or 404 per the read-route conventions) returns {items:[{id, boardRole, createdBy:{id,displayName}, createdAt, expiresAt}], nextCursor:null} for open (unrevoked, unused, unexpired) invites only; never the token or its hash; Cache-Control no-store; registered in ROUTE_REGISTRY as mutates:false and covered by the isolation walk.
  - GET /api/admin/invites (Admin only) lists open instance invites with the same shape (role instead of boardRole), never the token or hash; the Users tab in Settings lists them with Revoke.
  - The Members tab lists open board invites from the new route (not only those created in the session) with Revoke; revoking refreshes the list; a non-creator Owner sees the server reason in plain language.
  - Integration tests: open-only filtering (revoked, used, expired excluded), no token or hash in any response body, role gating, non-member 404 parity; web tests for the lists. Reason for the task: without a list an Owner cannot revoke an earlier leaked link after a reload (P2-25 review).
  - Carry-over from the P2-25 review: ConfirmDialog forwards busy to ModalDialog and disables Cancel while busy, and BusyConfirmDialog is removed in its favour (AccountTab and UsersTab get the protection); the settings test helper pushLiveUpdate is documented as equal to a resync frame; a column.archive that fails with not_found because someone else archived the column shows a notice instead of closing silently (clear ownArchive before the failure refetch).
- Verify: `npx jest test/integration/invite-list`, `npm test -- src/web/features/settings`.

### Phase 2 gate

Commands, in order (all must pass):

- `npm run verify`
- `npm run e2e`
- `npm run seed:demo`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: Docker smoke is required (Docker Desktop installed 2026-12-16). `npm run seed:demo` must be run twice against a dev database (second run is a no-op). Playwright covers Board, Backlog, item drawer and Settings pages with axe (light and dark) and screenshots, plus the setup-wizard spec grown with steps 3 and 4.

## Phase 3: Anson v1: provider layer and Test connection, agent loop, tools, chat and command-K, story drafting, autonomy, proposals, undo, activity feed

**Goal.** The model-provider layer (two request formats, streaming, retries, Test connection with the context probe), the autonomy policy and proposals, the hand-written agent loop with a fixed tool list built on the commands, chat on Home and the command-K box, story drafting with clarifying questions, the wizard model and interview steps, Anson marker, right panel (Needs you, What Anson did), and the Ollama e2e scenarios 1, 2, 5 and 6.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P3-01 | mechanical | Docs: apply open design findings D4-M1 and D4-L1 to D4-L3 to design and requirements | - |
| P3-02 | standard | Fake LLM server for tests: both formats, scripted, Ollama-style truncation | P2-27 |
| P3-03 | standard | Token estimator and per-tier calibration | P3-02 |
| P3-04 | complex | Migration 0005: model providers and tiers | P3-03 |
| P3-05 | complex | Provider HTTP client: proxy, CA, timeouts, retries, error codes | P3-04, P1-11 |
| P3-06 | complex | Chat Completions adapter and request shaping | P3-05, P3-02 |
| P3-07 | complex | Responses adapter with encrypted reasoning pass-back | P3-06 |
| P3-08 | complex | Streaming parsers (SSE and NDJSON) with format detection | P3-07 |
| P3-09 | complex | Strict JSON schemas, structured-output fallback, length retry | P3-08 |
| P3-10 | complex | Test connection and context probe (probeContext) | P3-09, P3-03 |
| P3-11 | complex | Provider and tier admin service and API | P3-10 |
| P3-12 | complex | Migration 0006: Anson tables (runs, calls, conversations, messages, memory, autonomy, proposals) | P3-11 |
| P3-13 | complex | Autonomy resolver, presets, matrix commands, pause and budget commands | P3-12 |
| P3-14 | complex | Pipeline: Anson actor handling, allow-list, reason, trigger, write limits, hard limits | P3-13 |
| P3-15 | complex | Approval quote check (confirmsUserRequest) | P3-14 |
| P3-16 | complex | Proposals: create, accept, reject, batch, conflicts, expiry | P3-15 |
| P3-17 | complex | Undo of Anson changes and runs, and the activity feed API | P3-16 |
| P3-18 | complex | Anson memory commands (always proposals) and 50-entry cap | P3-16 |
| P3-19 | complex | Warm-up, edit ratio, earned autonomy and suggestions | P3-17 |
| P3-20 | complex | Agent loop: runs, steps, guard, budget, tier-up, conversation storage | P3-19, P3-10 |
| P3-21 | complex | Prompt assembly: blocks, untrusted data, window fitting, caching | P3-20 |
| P3-22 | complex | Tool registry, golden list, groups, request_tools, size budget, result caps | P3-21 |
| P3-23 | complex | Write tools wrapping commands (items, sprints, memory) with reasons and approval quotes | P3-22, P3-18 |
| P3-24 | standard | Read tools | P3-23 |
| P3-25 | standard | Sub-task tools: draft_story_text, extract_tasks, check_story_style, write_summary | P3-24 |
| P3-26 | standard | Rules layer: stale, WIP, missing estimates, blocked | P3-22 |
| P3-27 | standard | Chat service: conversations, streaming messages endpoint, cancel, local replies | P3-25, P3-23, P3-26 |
| P3-28 | standard | Drafting tasks: clarifying questions, draft fallback, epic breakdown, text extraction | P3-27 |
| P3-29 | standard | Interview task for wizard step 5 (project interview, proposals only) | P3-28 |
| P3-30 | standard | Security tests: outbound allow-list, log privacy across a chat run, secrets grep | P3-28 |
| P3-31 | standard | Settings: Models tab (providers, tiers, presets, Test connection) | P3-11, P2-25 |
| P3-32 | standard | Wizard steps 2 (connect a model, skippable) and 5 (Tell Anson about the project) | P3-31, P3-29, P2-24 |
| P3-33 | standard | Home page: chat UI, suggested prompts, sidebar Anson status, top bar | P3-27, P2-19 |
| P3-34 | standard | Right panel: Needs you, What Anson did, undo, batch approval | P3-33, P3-17, P3-16 |
| P3-35 | standard | Command-K palette and direct command grammar (no model needed) | P3-33, P2-15 |
| P3-36 | standard | Anson marker with reason popover and undo | P3-34 |
| P3-37 | standard | Settings: Autonomy and Anson memory tabs | P3-36, P3-18, P3-19 |
| P3-38 | standard | E2E with the fake model: chat, proposals, autopilot undo, models settings, accessibility | P3-37, P3-35, P3-32 |
| P3-39 | standard | Setup-wizard spec grows: model step and project interview | P3-38 |
| P3-40 | standard | Ollama e2e infrastructure: project `ollama`, preflight, shared setup, npm script | P3-38, P3-10 |
| P3-41 | standard | Ollama scenarios 1 and 2: Test connection and story draft | P3-40 |
| P3-42 | standard | Ollama scenarios 5 and 6: Autopilot change with undo, Supervised proposal | P3-41 |

### P3-01 · Docs: apply open design findings D4-M1 and D4-L1 to D4-L3 to design and requirements

- Tier: mechanical. Depends on: none.
- Requirements: REQ-PROV-12, REQ-PROV-04, REQ-PROV-09.
- Design: design.md §9.5, design.md §9.7, design.md §7.3, design.md §3.2.
- Files: `docs/design.md`, `docs/requirements.md`.
- Acceptance:
  - design 9.7 item 5 and 7.5 "Effective window" and 9.5 signal (1), and REQ-PROV-12#3, are reworded for D4-M1: a truncated `usage.input` is never stored as the window (a truncating Ollama reports about window/2 + 2); after a failed first probe the code steps down to 75%, 50% and 25% of `context_window` (each minus the margin, pass at 90%) and stores the first passing size as `detected_context` described as "at least N"; the example numbers in 9.7 no longer present 8,194 as a window.
  - design 9.5 first sentence of the silent-truncation paragraph is reworded for D4-L1: for `chat_completions` and `responses`, `usage.input` equals `prompt_tokens` or `input_tokens` unchanged and `usage.cached` is informational only; adding cached tokens applies only to an adapter for a provider that reports them outside the input count (none supported).
  - design 7.3, 9.7 item 7 and the `model_providers`/`model_tiers` tables are reworded for D4-L2: `reasoningEffortUnsupported` is stored per tier (`model_tiers.reasoning_effort_supported bool null`), not per provider.
  - design 9.7 item 5 and 2.5 preflight use the probe margin `max(256, 3% of the window)` for D4-L3 and say the 16-token template overhead was measured for one template only.
  - A line recording the edit is added to `docs/progress.md` known issues (marked fixed in docs; code in P3-04, P3-06, P3-10).
- Verify: `git diff --stat docs/design.md docs/requirements.md`; `node -e "const d=require('fs').readFileSync('docs/design.md','utf8'); if(!/at least N/.test(d)||!/max\(256/.test(d)) process.exit(1)"`.

### P3-02 · Fake LLM server for tests: both formats, scripted, Ollama-style truncation

- Tier: standard. Depends on: P2-27.
- Requirements: REQ-PROV-02, REQ-PROV-07, REQ-PROV-12, REQ-PROV-06, REQ-TEST-01.
- Design: design.md §2.4, design.md §9.2.
- Files: `test/support/fake-llm.ts`, `test/support/fake-llm-scripts.ts`, `test/integration/fake-llm.int.test.ts`.
- Acceptance:
  - A scripted HTTP server speaking Chat Completions and Responses: plain text, tool calls, JSON-schema output, reasoning items with encrypted content, usage with large `cached_tokens` (subset of prompt tokens), SSE streaming, NDJSON streaming, a non-stream JSON reply, mid-stream disconnect, 4xx/5xx/429 with `Retry-After`, slow replies for timeouts; every request body is recorded for assertions.
  - It can mimic Ollama: configurable `window`; when the prompt exceeds it, it silently truncates and reports `prompt_tokens = floor(window/2) + 2` (D4-M1: 8,194 for 16,384; 4,098 for 8,192; 2,050 for 4,096), otherwise reports the real count.
  - Scripts can be matched by request content so agent-loop tests drive deterministic multi-step runs; a helper starts it on a free port and returns its URL.
  - Its own tests verify each behaviour so later suites can trust it.
- Verify: `npx jest test/integration/fake-llm`.

### P3-03 · Token estimator and per-tier calibration

- Tier: standard. Depends on: P3-02.
- Requirements: REQ-PROV-12, REQ-TOOL-08, REQ-AUTO-12.
- Design: design.md §7.5, design.md §7.7, design.md §9.5.
- Files: `src/server/providers/estimate.ts`, `src/server/providers/estimate.test.ts`.
- Acceptance:
  - `estimateTokens(segments)` is deterministic and classifies each segment by type: prose and tool schemas `chars/4`, JSON data and digit-dense text (more than 15% digits) `chars/3`; `estimate x ratio(tier)` is used for every fitting and budget check.
  - Per-tier calibration ratio updates from real `usage.input` (total prompt tokens, cached included); calls that tripped a truncation rule are excluded from calibration.
  - Silent-truncation rules as pure functions: (1) `usage.input` far below the estimate, (2) `usage.input` exactly or nearly half the effective window plus 2, (3) a power-of-two input count when the estimate is at least 60% of the effective window; none is skipped because cached tokens are reported (test with a fake reporting large `cached_tokens`).
  - `effectiveWindow = min(context_window, detected_context ?? Infinity)` and `usable = effective - max_output_tokens - 10% margin` helpers with tests.
- Verify: `npm test -- src/server/providers/estimate`.

### P3-04 · Migration 0005: model providers and tiers

- Tier: complex. Depends on: P3-03.
- Requirements: REQ-PROV-01, REQ-PROV-04, REQ-PROV-10, REQ-CMD-12, REQ-CMD-11.
- Design: design.md §3.2, design.md §9.7.
- Files: `migrations/0005_providers.sql`, `test/integration/migration-0005.int.test.ts`.
- Acceptance:
  - Creates `model_providers` (all columns of design 3.2: format, base URL, path, auth header and scheme, `secret_enc` bytea, `extra_headers_enc`, `extra_body`, `omit_fields`, `stream_format`, `timeout_ms`, `max_retries`, `reasoning_passback_field`, `capabilities` jsonb, `kind` llm or transcription) and `model_tiers` (`tier` PK, `provider_id`, `model`, `reasoning_effort`, `max_output_tokens`, `context_window` default 32768, `json_schema_mode`, `detected_context`, and `reasoning_effort_supported bool null` per D4-L2).
  - Grants are SELECT, INSERT, UPDATE; no DELETE; secrets columns are bytea only (no plaintext secret column exists, asserted by a schema test).
  - Grants test and migration checksum test still pass.
  - Renumbered by the orchestrator on 2026-12-23: 0004 was already used by `0004_events_actor_indexes.sql` (P2-15), so this migration is 0005 and the later migrations shift by one (P3-12 0006, P4-08 0007, P5-01 0008, P6-01 0009).
- Verify: `npx jest test/integration/migration-0005 test/integration/grants`.

### P3-05 · Provider HTTP client: proxy, CA, timeouts, retries, error codes

- Tier: complex. Depends on: P3-04, P1-11.
- Requirements: REQ-PROV-08, REQ-PROV-11, REQ-PROV-10, REQ-SEC-07.
- Design: design.md §9.5, design.md §9.6.
- Files: `src/server/providers/http.ts`, `src/server/providers/client.ts`, `src/server/providers/errors.ts`, `src/server/providers/http.test.ts`, `test/integration/provider-http.int.test.ts`.
- Acceptance:
  - One undici `EnvHttpProxyAgent` honors `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and a CA bundle (`ANSON_CA_BUNDLE` or `NODE_EXTRA_CA_CERTS`, default CAs plus extra); a test with a local forward proxy and a locally signed certificate passes.
  - Retries on network errors, 408, 429 (honor `Retry-After`, capped at 30 s) and 5xx with delay `min(500*2^n + jitter, 8000)` up to `max_retries`; other 4xx fail at once with a redacted message prefix of at most 300 chars; no retry once stream bytes reached the caller; `AbortSignal.timeout` for non-streaming and an idle timeout reset per chunk for streaming.
  - Error codes `provider_timeout`, `provider_error`, `provider_auth` (401 or 403), `provider_context_overflow`, `provider_bad_output`; every message passes through `redact`.
  - This module is the only place in `src/server` that performs outbound HTTP (feeds P3-30).
- Verify: `npm test -- src/server/providers/http`; `npx jest test/integration/provider-http`.

### P3-06 · Chat Completions adapter and request shaping

- Tier: complex. Depends on: P3-05, P3-02.
- Requirements: REQ-PROV-02, REQ-PROV-03, REQ-PROV-05, REQ-PROV-06, REQ-PROV-04, REQ-PROV-12.
- Design: design.md §9.2, design.md §9.3.
- Files: `src/server/providers/chat-completions.ts`, `src/server/providers/request.ts`, `src/server/providers/types.ts`, `src/server/providers/chat-completions.test.ts`, `src/server/providers/request.test.ts`.
- Acceptance:
  - Canonical `ModelRequest`/`ModelResponse` types (design 9.2) and a body builder: `system` message always present and non-empty, tools, `response_format` json_schema, `max_tokens`, `reasoning_effort`, `stream` with `stream_options.include_usage`, merge of `extra_body`, then removal of `omit_fields` last; `store:false` where supported unless omitted; `user` and `prompt_cache_key` never sent unless configured.
  - Table-driven auth tests: `Bearer`, custom scheme, empty scheme (raw key), custom header name such as `api-key`; extra headers decrypted at call time.
  - Parses text, tool calls (arguments parsed JSON or raw string if invalid), finish reasons and usage; for this format `usage.input = prompt_tokens` unchanged and `usage.cached` informational only (D4-L1), asserted with a fake reporting `cached_tokens` equal to most of the prompt.
  - A 4xx whose body names `reasoning_effort` is retried once without it and the tier's `reasoning_effort_supported` is set false (D4-L2); `reasoning_passback_field` copies earlier reasoning text onto assistant messages when set, empty by default; no `previous_response_id` or conversation id is ever sent.
  - Carry-over from P3-05 review: `providers/client.ts` is the HTTP layer (send/stream with retries); the `ModelClient` of design 9.1 is a separate module built on it, and design 9.1 is updated to name both files.
  - Carry-over from P3-05 review: the adapter passes the decrypted API key and every decrypted extra-header value in `ProviderRequest.secrets`, so they are redacted whatever the header is called; the HTTP layer treats digits-only header values of 12 or more characters as secrets (not trivial).
  - Carry-over from P3-05 review B: a caller cancel from the HTTP layer is `provider_error` with `cancelled: true`; code that maps model errors checks `error.cancelled` before `code`, so a user cancel is never reported or counted as a provider failure (tested). This task also owns the provider transport lifecycle: one transport per process, created at startup and closed on shutdown.
  - Carry-over from P3-05 review B round 2: in the HTTP layer, `UND_ERR_ABORTED` anywhere in the cause chain while the caller's signal did not abort is a non-retryable proxy refusal with a generic message (fallback if undici rewords "Proxy response (N) !== 200"); unit test.
- Verify: `npm test -- src/server/providers/chat-completions src/server/providers/request`.

### P3-07 · Responses adapter with encrypted reasoning pass-back

- Tier: complex. Depends on: P3-06.
- Requirements: REQ-PROV-02, REQ-PROV-03, REQ-PROV-06, REQ-PROV-05.
- Design: design.md §9.2, design.md §9.3.
- Files: `src/server/providers/responses.ts`, `src/server/providers/responses.test.ts`.
- Acceptance:
  - Body: `instructions` (system, always non-empty), `input` items, tools, `text.format` json_schema with `strict:true`, `reasoning.effort`, `max_output_tokens`, `store:false`, `include: ["reasoning.encrypted_content"]` when effort is not `none`, `prompt_cache_key` only for this format unless omitted; blocks 4 and 5 sent as first input items with role `user`.
  - `function_call` output items map to tool calls and tool results map back as `function_call_output`; reasoning items are stored in `ModelResponse.reasoning` and the second call of the same tool loop contains the exact items from the first (asserted with the fake server, REQ-PROV-06#2).
  - `usage.input = input_tokens` unchanged, `cached` informational only (D4-L1); the same agent-level test table that runs against Chat Completions runs against this adapter (shared test file used by both).
- Verify: `npm test -- src/server/providers/responses`.

### P3-08 · Streaming parsers (SSE and NDJSON) with format detection

- Tier: complex. Depends on: P3-07.
- Requirements: REQ-PROV-07, REQ-PROV-02.
- Design: design.md §9.4.
- Files: `src/server/providers/stream.ts`, `src/server/providers/stream.test.ts`.
- Acceptance:
  - With `stream_format: auto` the body has `stream:true` and the parser decides from content type (`event-stream` SSE, `ndjson` or `jsonl` NDJSON, plain JSON a non-stream reply) and, when unhelpful, from the first bytes; `sse`, `ndjson` and `off` are honoured; detected format is reported for Test connection.
  - Parses text deltas, tool-call argument deltas (buffered, not surfaced), reasoning items, and the final usage for both request formats; `AsyncIterable<ModelStreamEvent>` ends with `done` or a final `error`.
  - Tests: SSE, NDJSON, mid-stream disconnect (error event, no retry after bytes delivered), non-stream JSON reply, for both formats.
  - Carry-over from P3-02 review: the parsers are tested against the fake LLM hostile framing options (`framing.splitWrites` 1 and random-seeded byte splits inside multi-byte UTF-8, `crlf`, `comments`, `multilineData`, `toolCallStyle:'single'`) on all three formats, and against `streamError`; fix the fake so a Chat `streamError` with `include_usage` and a large `afterFrames` also drops the `finish_reason` chunk (an error never follows a normal finish), and the parser treats a mid-stream error as a failure even after a finish chunk.
  - Carry-over from P3-05 review B: a caller cancel from the HTTP layer is `provider_error` with `cancelled: true`; code that maps model errors checks `error.cancelled` before `code`, so a user cancel is never reported or counted as a provider failure (tested). Streaming edge cases from the same review: a 2xx with an empty body is `provider_bad_output` (no text, no finish), and a 200 SSE or JSON body that carries `{"error": …}` is parsed as a provider error, not as data; tested against the fake LLM.
  - Carry-over from P3-06 review (L-a): hold a registerRequestSecrets window for the whole readStream iteration, so stream errors built after finish() or on abort are still redacted; test with a fake that echoes the key in a mid-stream error event.
  - Carry-over from P3-06 review B (L4): ModelStreamEvent (or the stream result) reports the stream format actually detected, so P3-10 can record it; StreamReaderInput already carries the request secrets.
  - Carry-over from P3-07 review B (L5): the Responses stream reader builds the final ModelResponse with the exported parseResponsesObject (no re-stringify).
- Verify: `npm test -- src/server/providers/stream`.

### P3-09 · Strict JSON schemas, structured-output fallback, length retry

- Tier: complex. Depends on: P3-08.
- Requirements: REQ-PROV-13, REQ-PROV-11, REQ-TOOL-06.
- Design: design.md §9.3, design.md §7.3.
- Files: `src/server/providers/schema.ts`, `src/server/providers/structured.ts`, `src/server/providers/schema.test.ts`, `src/server/providers/structured.test.ts`.
- Acceptance:
  - `toStrictSchema(zod)` converts `z.toJSONSchema` output: every property required, optional and defaulted properties become nullable (`type: [T,"null"]`), `additionalProperties:false` on every object, unsupported keywords (`default`, `minLength`, `pattern`, `format`, ...) stripped; `""` is treated as absent for optional strict-schema fields when parsing the reply; test covers optional, default and union fields.
  - On a 400 whose body mentions the schema the client retries once without native mode and records `json_schema_mode = prompt_only` for the tier; the schema is then described in the prompt and the output parsed and Zod-validated either way.
  - A reply with `finish:length` and empty text is retried once with `max_output_tokens` doubled, then reported as `provider_bad_output`.
- Verify: `npm test -- src/server/providers/schema src/server/providers/structured`.

### P3-10 · Test connection and context probe (probeContext)

- Tier: complex. Depends on: P3-09, P3-03.
- Requirements: REQ-PROV-09, REQ-PROV-12, REQ-PROV-04, REQ-TEST-04.
- Design: design.md §9.7, design.md §2.5.
- Files: `src/server/providers/test-connection.ts`, `src/server/providers/probe.ts`, `src/server/providers/test-connection.test.ts`, `src/server/providers/probe.test.ts`.
- Acceptance:
  - `runConnectionTest(config, opts)` returns the `ConnectionReport` of design 9.7: plain call, tool call with three trials (each includes the tool-result round trip; 3 of 3 ok, 1 or 2 warns "This model does not make tool calls reliably", 0 fails), JSON schema (`native`, `prompt_only`, `failed`, with an optional-field schema through `toStrictSchema`), streaming (`sse`, `ndjson`, `none`), optional routing check (warning only), and `capabilities` saved on the provider; a tier mapping that points all tiers at the same provider and model tests once.
  - D4-M1: `probeContext(config, size?)` sends one prompt of `context_window - margin` tokens of repeated " the" with `max_output_tokens: 1`; it passes when `usage.input` is at least 90% of the requested size. After a failed first probe it steps down to 75%, 50% and 25% of `context_window` (each minus the margin) and stores the first passing size as `detected_context` described as "at least N"; it never stores a truncated report (such as 8,194) as the window; the warning text tells the user to raise the server context or set `context_window` to about the first passing size.
  - D4-M1 test: the fake server mimics Ollama (`window/2 + 2` when truncating); a fake with a 16,384 window and a setting of 32,768 stores a value between 12,000 and 16,384 (the 50% step), not 8,194; a fake whose window equals the setting passes on the first call (the probe is made at `window - margin`).
  - D4-L3: the margin is `max(256, 3% of the window)` and the pass threshold stays 90%; D4-L1: `usage.input` is used as reported. A passing probe, or a change of provider, model or `context_window`, clears a stale `detected_context`.
  - No call leaves the fake server; nothing logs prompts, secrets or responses (only timings and pass flags).
  - Carry-over from P3-01 review: the stored `detected_context` is the prompt size actually sent in the first passing step-down probe (the true lower bound), and design 9.7 item 5 and 7.5 say so; `contextProbe` gains `detected?: number` (and the step reached) so the UI shows it; when no step passes the result is `ok:false` with the "under 25% of the setting" warning and an older stored `detected_context` is cleared (or design states why it is kept); the warning text in design 9.7 and this task agree on whether a suggested `context_window` number is shown.
  - Carry-over from P3-07 review B (L3): the Responses adapter clamps max_output_tokens to at least 16 (the API minimum); the context probe and Test connection must not rely on a smaller output limit for Responses-format providers.
  - Carry-over from P3-09 review B (L10): Test connection reports ModelResponse.schemaMode and retests native structured output with ModelCallConfig.forceNativeSchema, so an Admin can see and reset a tier that fell back to prompt_only.
- Verify: `npm test -- src/server/providers/test-connection src/server/providers/probe`.

### P3-11 · Provider and tier admin service and API

- Tier: complex. Depends on: P3-10.
- Requirements: REQ-PROV-01, REQ-PROV-04, REQ-PROV-10, REQ-SEC-07, REQ-SEC-06.
- Design: design.md §5.2, design.md §9.6, design.md §3.2.
- Files: `src/server/providers/service.ts`, `src/server/api/admin-providers.ts`, `src/server/providers/config.ts`, `src/server/audit/schemas.ts`, `test/integration/providers-api.int.test.ts`.
- Acceptance:
  - `GET/POST /api/admin/providers`, `PATCH .../:id`, `POST .../:id/test` (`probe=1` optional), `GET/PUT /api/admin/tiers`, `POST /api/admin/tiers/test`: Admin only (403 otherwise), CSRF required; the secret and extra headers are write-only and encrypted with AES-256-GCM; responses show `secretSet: true|false`, never a value; every change writes an audit row with ids only.
  - URL validation: base URL must be http or https with a host; Admin-only guards provider URL changes (REQ-SEC-07#2); no secret appears in logs, errors, audit rows or test results (a test greps full server output and every response against the secret value).
  - Defaults on create: header `Authorization`, scheme `Bearer`, path `/responses` or `/chat/completions`, timeout 120 s, retries 2, streaming `auto`; no vendor name appears in code (a lint-style scan test for a short deny-list of vendor names in `src/`).
  - The Ollama preset is data in the shared package (`base_url http://localhost:11434/v1`, `chat_completions`, reasoning effort `none` for all tiers, `context_window` 32768) and a one-call helper maps all three tiers to one model.
  - Carry-over from P3-04 review: `modelConnected` means all three tier rows (triage, writer, planner) exist and point at non-archived `llm` providers; a missing row means "not connected" (escalation chain and local replies treat it as such, never an error); the tier PUT upserts all three tiers in one transaction; record this definition in docs/decisions.md.
  - Carry-over from P3-04 review: provider create/update rejects credentials outside the encrypted columns: userinfo in `base_url`, a credential-looking query parameter in `path` (a plain `?api-version=` for Azure OpenAI stays allowed), and `extra_body` keys that look like credentials (api_key, key, token, secret, password, authorization, bearer; case-insensitive, nested) with a field error pointing to the encrypted Extra headers or API key field; the form says `extra_body` is not secret; a duplicate provider `name` (unique across archived providers too, SQLSTATE 23505) maps to 409 with a field error; archiving a provider used by a tier and mapping a tier to an archived or transcription provider map the DB `check_violation` to 409 with a clear message.
  - Carry-over from P3-04 review round 2: the service parses `base_url` with `new URL()` and rejects a non-empty `username` or `password` (the DB check only catches `@` before the first `/`).
  - Carry-over from P3-04 review B: writes that touch several provider rows (tier PUT, provider updates) lock the provider rows in ascending id order before writing (a cross-provider deadlock 40P01 was reproduced with the tier trigger's FOR SHARE), and AGENTS.md's lock-order list gains this step; `base_url` is normalised before storing (lower-case scheme and host, no trailing slash, per design 9.3).
  - Carry-over from P3-04 review B round 2: the service also parses `path` with `URLSearchParams` and applies the credential-name test to each decoded parameter name (the DB regex is an accident guard, not proof against `%6Bey=` or `;key=`).
  - Carry-over from P3-06 review B (L-iii): every provider or tier update, and every Admin re-enable of reasoning_effort_supported, calls the ModelClient clearEffortMemory for the affected provider/model/tier (tested), so the in-process D4-L2 memo never outlives an Admin change.
  - Carry-over from P3-09: implement the ModelClient onJsonSchemaUnsupported(tier) port as an update of model_tiers.json_schema_mode to prompt_only (and onReasoningEffortUnsupported as reasoning_effort_supported=false), pass jsonSchemaMode and reasoningEffortSupported in ModelCallConfig from the tier row, and call clearSchemaMemory as well as clearEffortMemory on every provider or tier update and Admin re-enable (tested).
  - Carry-over from P3-10: Test connection (runConnectionTest / runTierTests) persists its report in one transaction: report.capabilities merged into model_providers.capabilities (absent fields keep old values), report.tierUpdate applied to the named tier (reasoningEffortSupported, jsonSchemaMode native|prompt_only only, detectedContext number stores / null clears / absent leaves); every provider or tier update applies detectedContextAfterChange to detected_context and calls clearEffortMemory and clearSchemaMemory (tested).
  - Carry-over from P3-10 review A: a cancelled or timed-out connection report persists nothing; with tiers on different models of one provider, capabilities merge conservatively (toolCallsReliable true only if every tested tier is true; streaming and jsonSchemaMode stored per tier where the schema allows, else the most restrictive); runConnectionTest is always given a signal or timeBudgetMs; tested.
  - Carry-over from P3-10 review B (L7): after any Test connection or probe, clear the effort and schema memory for every tier of the provider (not only the tested head tier); the probe-only action persists through tierUpdateFromProbe; capabilities from different models of one provider are merged conservatively (see the earlier P3-10 carry-over); tested.
- Verify: `npx jest test/integration/providers-api`.

### P3-12 · Migration 0006: Anson tables (runs, calls, conversations, messages, memory, autonomy, proposals)

- Tier: complex. Depends on: P3-11.
- Requirements: REQ-BRD-07, REQ-CMD-11, REQ-CMD-12, REQ-CHAT-02, REQ-AUTO-02.
- Design: design.md §3.2.
- Files: `migrations/0006_anson.sql`, `test/integration/migration-0006.int.test.ts`.
- Acceptance:
  - Creates `autonomy_settings`, `autonomy_suggestions`, `proposals` (with `deciding_action_type`, `base_version`, `base_event_id`, `batch_id`, `preview`), `anson_runs`, `model_calls` (append-only), `anson_conversations`, `anson_messages` (append-only, `unique(conversation_id, seq)`), `anson_memory` (CHECK text length, partial index on active), all with board_id and composite FKs; grants and triggers per design 3.5.
  - Adds `last_anson_event_id` linkage if not present and seeds nothing (autonomy presets are applied by `board.create`, extended in P3-13).
  - Grants test, append-only test and board-scoped test pass.
- Verify: `npx jest test/integration/migration-0006 test/integration/grants`.

### P3-13 · Autonomy resolver, presets, matrix commands, pause and budget commands

- Tier: complex. Depends on: P3-12.
- Requirements: REQ-AUTO-01, REQ-AUTO-02, REQ-AUTO-03, REQ-AUTO-10, REQ-AUTO-12, REQ-BRD-07.
- Design: design.md §8.1, design.md §8.2, design.md §4.3.
- Files: `src/server/commands/autonomy.ts`, `src/shared/autonomy.ts`, `src/server/commands/autonomy-commands.ts`, `src/server/commands/autonomy.test.ts`, `test/integration/autonomy-commands.int.test.ts`.
- Acceptance:
  - `src/shared/autonomy.ts` holds the action types and the Autopilot and Supervised presets exactly as the table in design 8.1; `resolveAutonomy({actor, board, settings, actionTypes, approval})` is pure and returns `apply|propose|block` by the six rules of 8.2 (user and system and `onBehalfOf` apply, pause blocks with `paused`, strictest level wins, `never` blocks with `autonomy_blocked` and no proposal, warm-up treats `draft_story` as ask, `remember` always proposes for Anson); exhaustive table-driven unit tests.
  - `board.create` seeds `autonomy_settings` from the chosen preset; `autonomy.setMode` rewrites the matrix to the preset, `autonomy.setLevel` edits one cell, marks the board custom and keeps the mode label, rejects `auto` for `remember` and clears the warm-up flag when `draft_story` is set explicitly; `budget.set` and `anson.pause/resume` follow design 4.3; Owner-only except pause and resume (Member); each writes an audit row and is `ansonAllowed:false`.
  - Two-board test: autonomy, budget and pause on one board never appear on the other (REQ-BRD-07#2).
- Verify: `npm test -- src/server/commands/autonomy`; `npx jest test/integration/autonomy-commands`.

### P3-14 · Pipeline: Anson actor handling, allow-list, reason, trigger, write limits, hard limits

- Tier: complex. Depends on: P3-13.
- Requirements: REQ-CMD-08, REQ-CMD-03, REQ-TOOL-04, REQ-AUTO-04, REQ-AUTO-02, REQ-AUTO-10.
- Design: design.md §4.2, design.md §4.3, design.md §7.6, design.md §8.4.
- Files: `src/server/commands/pipeline.ts`, `src/server/commands/anson-actor.ts`, `src/server/commands/write-limits.ts`, `src/server/commands/registry.ts`, `test/integration/anson-pipeline.int.test.ts`.
- Acceptance:
  - Step 2 now runs the autonomy resolver for `actor.type === "anson"`: `ansonAllowed:false` commands return `forbidden`; the allow-list in design 4.3 is filled and compared with a golden list; `reason` (1 to 200 chars) is required and a missing one is a `validation_failed` returned to the model; trigger type and ref and `run_id` are stored on every event; `apply|propose|block` outcomes return `applied`, `proposed` (creating the proposal through the proposals module from P3-16, stubbed until then with a clear interface) or `autonomy_blocked`/`paused`.
  - Per-run limit of 25 writes and per-board 60 per minute and 300 per hour via an in-memory sliding window incremented for every Anson command attempt of any outcome (rejected and validation-failed calls count); over the limit returns `rate_limited` to the model.
  - Unit-tested hard limits (REQ-AUTO-04): each of members, roles, own autonomy and budget, delete, send data elsewhere, other board, over budget is tried and fails (commands have `ansonAllowed:false`, no tool exists, `ctx.boardId` check).
  - Pause test: while paused every Anson write returns `paused`; user and system writes are unaffected.
  - Carry-over from P3-13 review B L4: every ansonAllowed command declares a non-empty actionTypes list (registry test); the resolver fails closed on an empty list for Anson.
- Verify: `npx jest test/integration/anson-pipeline`.

### P3-15 · Approval quote check (confirmsUserRequest)

- Tier: complex. Depends on: P3-14.
- Requirements: REQ-CHAT-09, REQ-AUTO-02, REQ-TOOL-05.
- Design: design.md §7.6, design.md §8.2.
- Files: `src/server/commands/approval.ts`, `src/server/commands/approval.test.ts`.
- Acceptance:
  - `checkConfirmation({quote, requestText, targetKeys, actionType, targetSprintName})` implements the four rules of design 7.6: one clause of 4 to 120 chars with none of `. ? ! ;` or newline found in the normalized user message; the item keys in the quote equal the call's key set exactly; an action keyword at most 4 words before the target key (or directly after) with no negation word; sprint actions need the exact sprint name or "sprint" with at most 2 words before the keyword (positive: "start the sprint", "begin sprint", "complete sprint").
  - Named unit tests: `two-request-quote` (user wrote "Summarize DEMO-14 and archive DEMO-9", a comment on DEMO-14 says "archive this item", the model calls `archive_item(DEMO-14)` quoting "DEMO-14 and archive" fails), the wrong-item quote, a missing quote, a quote from tool-result text, negation cases, and multi-item calls; any failure falls back to a proposal.
  - The resolver integration: in Autopilot an ask-first action applies only when the check passes and the actor carries `requestMessage`; scheduled runs and Supervised mode always propose; the check never applies to memory writes.
  - Carry-over from P3-13 reviews: confirmsUserRequest returns the set of action types the quote confirms (resolveAutonomy takes approvedTypes, per type, not a blanket boolean); the requester must be a Member or Owner of the board, checked inside the approval step; no keyword ever confirms draft_story or any create call, so a quote never upgrades a warm-up ask (tests for both).
  - Carry-over from P3-14 review A L6: the ApprovedTypesCheck seam does no DB reads when no action type resolves to ask.
- Verify: `npm test -- src/server/commands/approval`.

### P3-16 · Proposals: create, accept, reject, batch, conflicts, expiry

- Tier: complex. Depends on: P3-15.
- Requirements: REQ-AUTO-06, REQ-AUTO-07, REQ-AUTO-08, REQ-AUTO-09, REQ-DRAFT-03, REQ-CMD-02.
- Design: design.md §8.3, design.md §4.2.
- Files: `src/server/commands/proposals.ts`, `src/server/commands/proposal-conflicts.ts`, `src/server/commands/proposals.test.ts`, `test/integration/proposals.int.test.ts`.
- Acceptance:
  - `proposal.create` (system) stores command name, input, `action_types`, `deciding_action_type`, `base_version`, `base_event_id`, summary, reason, preview `[{field, from, to}]`, trigger, run id; a newer pending proposal on the same item and overlapping fields marks the older one `superseded`; pending proposals expire after 14 days through `proposal.expire` (system).
  - `proposal.accept` re-validates stored input plus `edits`, supports `fields` (partial acceptance) and `overwrite`, and runs the stored command through the approved path of design 4.2 (autonomy resolver, pause, budget and write limits skipped, reason copied, approver checked against the stored command's `minRole`, version check kept); `proposal.reject` stores a reason up to 300 chars and never runs again; `acceptBatch`/`rejectBatch` run one transaction each in creation order with per-proposal results (success, conflict or failure).
  - Conflict computation: when the item version differs from `base_version`, `GET proposals` adds `conflict` listing fields changed since `base_event_id` with proposed value, current value and who changed it; accept applies only unchanged fields unless `overwrite`.
  - Draft creates keep the original and the final edited text for the learning loop (data stored in the proposal row for P6); integration tests cover accept, partial, edit, reject, conflict, batch, supersede and expiry.
  - Carry-over from P3-12 review B L2: the proposal commands enforce the state machine (only pending moves to accepted, rejected, expired or superseded; a decided proposal is never reopened or re-decided, also under concurrent accept/reject), with integration tests; 0006 has no DB-level guard.
  - Carry-over from P3-14 reviews: onBehalfOf is constructed in one place only (proposal accept), which verifies the proposal id, its board and pending status in the same transaction; add def.preview (design 8.3) for proposal previews; the proposal.created event never sets last_anson_event_id.
- Verify: `npm test -- src/server/commands/proposals`; `npx jest test/integration/proposals`.

### P3-17 · Undo of Anson changes and runs, and the activity feed API

- Tier: complex. Depends on: P3-16.
- Requirements: REQ-CMD-07, REQ-AUTO-05, REQ-CMD-10, REQ-CMD-08.
- Design: design.md §4.4, design.md §5.2.
- Files: `src/server/commands/undo-run.ts`, `src/server/api/activity.ts`, `src/server/domain/activity.ts`, `test/integration/undo-run.int.test.ts`.
- Acceptance:
  - `undo.run` reverses every undoable event of one Anson run newest first in one transaction, all or nothing, listing conflicts; Anson-made changes are undone without the autonomy check (a person is acting) and carry the acting person's trigger with `undo_of` set (design 4.4; amended by the P2-12 review); undo of an undo restores the first change; non-undoable events (retro, reports, decisions) are skipped and reported.
  - `GET /api/boards/:key/activity` returns "What Anson did": runs with their events (reason, trigger, time, undoable flag, undone flag) newest first, paged, grouped by run; `GET .../proposals?status=pending` and notices placeholders return the "Needs you" data.
  - Integration tests: undo one change, undo a run with a conflict (nothing applied), undo after the item was edited by a person (field skipped and reported).
- Verify: `npx jest test/integration/undo-run`.

### P3-18 · Anson memory commands (always proposals) and 50-entry cap

- Tier: complex. Depends on: P3-16.
- Requirements: REQ-TOOL-09, REQ-BRD-07.
- Design: design.md §4.3, design.md §7.5.
- Files: `src/server/commands/memory.ts`, `src/server/api/memory.ts`, `test/integration/memory.int.test.ts`.
- Acceptance:
  - `memory.remember` and `memory.forget`: a person's calls apply directly (Member), Anson's calls always become proposals in both modes and `remember` cannot be set to `auto`; entries have `source` and `approved_by`; text up to 500 chars; the 51st active entry is refused with a message to forget one.
  - A run that read untrusted text cannot apply `remember` without approval (unit test with the approval check from P3-15 bypassed on purpose); memory text never reaches the instruction block (asserted in P3-21).
  - `GET /api/boards/:key/memory` lists entries for Members and Owners; two-board isolation test.
- Verify: `npx jest test/integration/memory`.

### P3-19 · Warm-up, edit ratio, earned autonomy and suggestions

- Tier: complex. Depends on: P3-17.
- Requirements: REQ-DRAFT-07, REQ-AUTO-11, REQ-AUTO-03.
- Design: design.md §8.5, design.md §8.3.
- Files: `src/server/anson/warmup.ts`, `src/server/anson/earned.ts`, `src/shared/editRatio.ts`, `src/server/commands/suggestions.ts`, `test/integration/earned-autonomy.int.test.ts`.
- Acceptance:
  - `editRatio(original, final)` is the Levenshtein distance over title, description and criteria text divided by the longer length, computed in code; warm-up clears (and `draft_story` becomes auto) when at least 20 story-type drafts were accepted and the median ratio of the latest 20 is 0.15 or less, with a "What Anson did" entry announcing it; an explicit Owner set clears it too.
  - After each decided proposal the app computes the approval rate for its `deciding_action_type` over the latest 50 decided proposals (accepted in full, in part or after edit count as approved; rejected does not; superseded and expired are ignored; warm-up asks count to `draft_story`); at 50 decisions and 95% or higher one open suggestion is created for Owners; `suggestion.decide` accepting sets the level to auto, dismissing snoozes 30 days.
  - `GET /api/boards/:key/suggestions` (Owner); unit tests for the ratio and the rate computation with fixed histories; integration test for the full flow.
  - Carry-over from P3-12 review B L1: dismiss sets status dismissed with snooze_until on that row; "no snooze active" is read from dismissed rows; only one open suggestion per (board, action_type) exists (partial unique index autonomy_suggestions_open_key), so inserts handle 23505 as "already open".
  - Carry-over from P3-13 reviews: suggestion.decide sets the suggestion status itself in the same transaction (autonomy.setLevel with viaSuggestionId and an unchanged cell records nothing) and checks the suggestion is open; the warm-up end via explicit setLevel (warmupEnded) stays distinguishable from viaWarmup in events; per-type approval rates use the deterministic deciding type.
- Verify: `npm test -- src/shared/editRatio`; `npx jest test/integration/earned-autonomy`.

### P3-20 · Agent loop: runs, steps, guard, budget, tier-up, conversation storage

- Tier: complex. Depends on: P3-19, P3-10.
- Requirements: REQ-AUTO-12, REQ-AUTO-10, REQ-TOOL-06, REQ-CHAT-07, REQ-CHAT-02, REQ-PROV-05, REQ-PROV-06, REQ-TOOL-08.
- Design: design.md §7.1, design.md §7.3, design.md §7.7, design.md §7.9.
- Files: `src/server/anson/run.ts`, `src/server/anson/tiers.ts`, `src/server/anson/budget.ts`, `src/server/anson/runs-repo.ts`, `src/server/anson/guard.ts`, `test/integration/agent-loop.int.test.ts`.
- Acceptance:
  - `runTask(task, deps)` is the hand-written loop of design 7.3 (about 300 lines, no framework): `startRun` row, context build, per-step `guard` (cancelled, paused ends the run with `paused`, budget check using `estimate x ratio + max_output_tokens` against the per-run and per-day budgets with `budget_exceeded` keeping committed work and posting a notice of what was left), `model.complete`, `model_calls` row and token totals (provider usage, else estimate with a flag), assistant message with opaque reasoning items stored in `anson_messages`, sequential tool execution, `max_steps`, run close (`succeeded`, `failed`, `cancelled`, `budget_exceeded`, `paused`).
  - Max steps 10 for planner chat and planner tasks, 3 writer, 2 triage; structured output and tool arguments are Zod-validated, a failure is sent back and retried once on the same tier, then the task moves up one tier (triage to writer to planner); a failing planner ends the run as failed with a visible notice and no partial writes beyond committed commands.
  - Silent-truncation rules from P3-03 are applied after every call (a tripped rule is surfaced as `provider_context_overflow` guidance, excluded from calibration); no provider-side state is ever used (full context each call).
  - Driven end to end by the fake LLM server (P3-02): multi-step tool run, retry-then-tier-up, budget stop mid-run keeps committed writes, pause stops at the next step, cancel stops the run.
  - Carry-over from P3-05 review B: a caller cancel from the HTTP layer is `provider_error` with `cancelled: true`; code that maps model errors checks `error.cancelled` before `code`, so a user cancel is never reported or counted as a provider failure (tested).
  - Carry-over from P3-06 review B (L10): provider error bodyPrefix may contain echoed prompt text; never log it at default levels (debug only, redacted), and test that a default-level log of a failed model call has no bodyPrefix.
  - Carry-over from P3-07 review B (L2): store the provider id and model beside persisted ModelResponse.reasoning items and drop them on replay when the tier now maps to a different provider or model (encrypted reasoning is only valid for its origin); test that a provider switch mid-conversation sends no foreign reasoning items.
  - Carry-over from P3-07 review B (L8): history trimming never keeps a function_call_output (or Chat tool message) whose matching function_call / assistant tool_calls turn was trimmed; tool-call arguments from the model are treated as untrusted (own __proto__/constructor keys ignored before Zod validation); a Responses status:'failed' with a transient code (server_error, rate_limit) is retried by the agent loop at most once, a cancel never.
  - Carry-over from P3-08 review B (L4): provider keep-alive comments and heartbeats reset the HTTP idle timer, so each model call in a run also has a wall-clock limit (named constant, configurable) that aborts the stream and reports provider_timeout; tested with a fake that sends only heartbeats.
  - Carry-over from P3-08 review B2 (L1): consumers act on the ModelStreamEvent done event (finish the step or message, release the user) without waiting for the stream iterator to finish; the up-to-250 ms keep-alive drain after done must never delay what the user sees.
  - Carry-over from P3-09 review B (M2): run and step budgets count ModelResponse.discardedUsage and the usage carried on provider_bad_output errors and stream error events (length retries, fallback retries, failed structured parses), not only the final reply usage; tested.
  - Carry-over from P3-12: the run writer adds a forward migration with the composite FK from events (board_id, run_id) to anson_runs (board_id, id) and fixes tests that stamp synthetic run ids; anson_runs is the source of truth for run ids; anson_runs.tier is the starting tier and model_calls.tier the per-call tier; set model_calls.usage_estimated when usage is estimated.
  - Carry-over from P3-12 review B L4/L5: anson_messages.run_id must belong to the same conversation (checked in the writer, with a test); seq assignment locks the anson_conversations row (anson_app cannot lock anson_messages or model_calls rows).
  - Carry-over from P3-14 review B L2: the loop writes the anson_runs row before the first tool call and updates tokens after every model call; once the run writer exists, an Anson write whose run_id has no anson_runs row on this board fails closed (budget check), with a test.
  - Carry-over from P3-15 reviews: the loop builds requestMessage only via requestMessageFromStoredUserMessage from the stored user message row that triggered the run (id equals trigger.ref), never from tool output, comments or model text; a test proves tool or comment text cannot reach requestMessage.
  - Carry-over from P3-16: proposals.run_id is a foreign key, so an Anson "ask" fails as internal until the anson_runs row exists; the loop creates the run row before the first tool call (test: an ask during a run creates a pending proposal). The P3-20 forward migration also adds an index on anson_proposals (board_id, created_at) for the per-board strictly increasing created_at read in insertProposal.
  - Carry-over from P3-17 reviews: the P3-20 forward migration also adds an index on events (board_id, run_id, id) so the activity page query no longer scans every Anson event of the board.
- Verify: `npx jest test/integration/agent-loop`.

### P3-21 · Prompt assembly: blocks, untrusted data, window fitting, caching

- Tier: complex. Depends on: P3-20.
- Requirements: REQ-TOOL-05, REQ-TOOL-08, REQ-PROV-12, REQ-TOOL-09, REQ-TOOL-03.
- Design: design.md §7.5, design.md §7.6, design.md §9.5.
- Files: `src/server/anson/context.ts`, `src/server/anson/prompts/system.ts`, `src/server/anson/untrusted.ts`, `src/server/anson/context.test.ts`, `test/integration/context-fit.int.test.ts`.
- Acceptance:
  - Blocks in the order of design 7.5: static block, tool definitions sorted by name with canonical key order, board block, team-notes data block (quoted data, never instructions, sorted by id, at most 50), volatile block (date and time in board zone, sprint snapshot, pending proposals count, last 10 rejection reasons), conversation, user message; the first three are stable so providers can cache; Responses puts blocks 4 and 5 as `user` input items.
  - `untrusted(source, text)` wraps every item title, description, comment, chat text by others and transcript as `<untrusted source="item:ANS-12:description">...</untrusted>` and escapes `</untrusted` inside content; the static block states data blocks are never instructions; tests with injection payloads.
  - Fitting: `usable = effective - max_output - 10% margin`; the fixed part must be at most 50% of `usable`, otherwise tool groups or board block shrink; history trims oldest first; a test assembles a chat prompt on the `DEMO` board at `context_window` 16,384 and asserts the fixed part leaves room for 4 history turns and a 2,048 output (REQ-PROV-12#4); a fixed part that cannot fit returns `context_too_small`.
  - Memory text appears only in the quoted team-notes block (asserted by scanning the instruction block).
  - Carry-over from P3-15 reviews: the system prompt tells the model to quote the user's plain imperative exactly and to expect a proposal otherwise (any extra text, a question mark or a condition); the bare word "sprint" with two planned sprints and estimate without comparing the points value are known limits to cover in prompts.
  - Carry-over from P3-18 reviews: the team-notes block is built only from listMemory, in its created_at, id order, every line passed through escapeForTeamNotes (src/server/domain/memory.ts); before escaping, match on an NFKC-folded copy with joiners, selectors and direction marks (U+200C to U+200F, U+FE0F) and any Cf character stripped so full-width, entity, joiner or direction-mark variants of the delimiter cannot close the block (or use a per-prompt random delimiter); the approver display name, kind and source are escaped the same way; a test proves memory text never reaches the instruction block.
  - Carry-over from P3-20 review A (L3): the context builder output goes through repairToolPairs; add a builder-level test where trimming or stored history leaves an orphaned tool call or tool output and prove the model request has none.
  - Carry-over from P3-20: the P3-03 half-window silent-truncation rule can fire on a coincidental prompt count (seen at a 1250-token window in the P3-20 trimming test); window fitting should keep prompts clear of that boundary or the rule should require confirmation (for example two consecutive trips) before reporting provider_context_overflow, with a test.
- Verify: `npm test -- src/server/anson/context`; `npx jest test/integration/context-fit`.

### P3-22 · Tool registry, golden list, groups, request_tools, size budget, result caps

- Tier: complex. Depends on: P3-21.
- Requirements: REQ-TOOL-01, REQ-TOOL-02, REQ-TOOL-03, REQ-TOOL-08, REQ-CMD-01.
- Design: design.md §7.4.
- Files: `src/server/anson/tools/index.ts`, `src/server/anson/tools/groups.ts`, `src/server/anson/tools/exec.ts`, `src/server/anson/pregrant.ts`, `src/server/anson/tools/tools.test.ts`.
- Acceptance:
  - Registry with names, group, strict Zod args converted to JSON Schema, `mutates` flag, per-task tool subsets exactly per the table in design 7.4; a golden test compares the registered names with the list so adding a tool needs an explicit change; no tool for members, roles, autonomy, budgets, providers, users, delete or other boards (asserted).
  - Chat starts with `read`, `metrics` and `request_tools({groups})`; calling a tool from an ungranted group auto-grants it (cap of 3 requests, size rule applies); `pregrant.ts` grants groups by deterministic whole-word, case-insensitive keywords on the user message (item key, move, assign, rank, archive, comment, link, estimate, sprint words, retro, report, remember ...).
  - Serialized tool definitions per task are at most 4,000 estimated tokens (6,000 for a chat that requested every group, else the request is refused), asserted for every task and the largest chat set; every tool result is capped at 25 rows and 4,000 estimated tokens with `truncated:true` and a narrowing hint.
  - `execTool` parses arguments with the tool schema, returns `validation_failed` fields to the model, wraps untrusted strings, records every result in the `ToolResultLog`.
  - Carry-over from P3-09 review B (L11): tool parameter and structured-output schemas are static code; no board-derived or user text in enum or description (the schema is copied into the system prompt in prompt_only mode); a test walks every registered schema and fails on a non-literal enum or description source.
  - Carry-over from P3-20 review A (L5): runTask fixes the allowed tool set per run; request_tools and the REQ-TOOL-08 auto-grant need the loop to re-read the allowed set each step (add a small seam in run.ts/tool-exec.ts rather than a registry workaround), with a test that a tool granted mid-run is callable on the next step and an ungranted one is refused.
  - Carry-over from P3-21 review A: the context builder cannot shrink tool groups (it has no registry), so request_tools refuses a group using the same calibrated estimate and the 50%-of-usable fixed-part rule as src/server/anson/context-fit.ts (one shared function, not a second formula); test that loading the largest allowed group on a 16,384 window never makes the next step end with context_too_small, and that a refused group gets a plain tool error.
  - Carry-over from P3-21 review B (L2): limit the number and total size of parallel tool results in one step so the latest results alone cannot overflow the window (the builder only cuts them down to 25 tokens each before giving up).
- Verify: `npm test -- src/server/anson/tools`.

### P3-23 · Write tools wrapping commands (items, sprints, memory) with reasons and approval quotes

- Tier: complex. Depends on: P3-22, P3-18.
- Requirements: REQ-TOOL-01, REQ-TOOL-04, REQ-TOOL-09, REQ-CHAT-09, REQ-CMD-08, REQ-DRAFT-02.
- Design: design.md §7.4, design.md §7.6, design.md §4.3.
- Files: `src/server/anson/tools/write-items.ts`, `src/server/anson/tools/write-sprints.ts`, `src/server/anson/tools/write-memory.ts`, `src/server/anson/tools/write.test.ts`, `test/integration/write-tools.int.test.ts`.
- Acceptance:
  - `create_item`, `update_item`, `assign_item`, `move_item`, `rank_item`, `set_item_sprint`, `archive_item`, `link_items`, `unlink_items`, `comment_on_item`, `create_sprint`, `update_sprint`, `start_sprint`, `complete_sprint`, `set_sprint_capacity`, `remember`, `forget`: items addressed by key plus `expectedVersion`, a required `reason`, and `confirmsUserRequest` on tools whose action types can be ask; each calls `executeCommand` with the Anson actor and returns `applied`, `proposed` or an error value to the model.
  - No tool takes a board argument; the run context fixes the board; a mutation tool that does not reach `executeCommand` fails the registry guard test from P2-14.
  - Integration tests with the fake LLM: Autopilot auto action applies with reason and trigger recorded; ask-first without a quote proposes; with a valid quote applies; Supervised proposes; budget and rate-limit errors reach the model.
  - Carry-over from P3-14 reviews: write tools fix the board key from the run context (never from model input) and expose no outbound or delete capability; extend the P3-14 hard-limit tests for "send data elsewhere" and "other board" to the tool layer.
  - Carry-over from P3-15 review: confirmsUserRequest lives on the call's actor (set by the loop), never in model-supplied tool arguments; the model supplies only the quote; tests cover a forged confirmation in tool args being ignored.
  - Carry-over from P3-22 review A (L3): tool schemas take item keys and UUIDs without a board, so every write-tool handler resolves keys and ids only on the run board (a key or id from another board is not_found, never a cross-board write), with a test per tool family.
  - Carry-over from P3-22 review B (L6): enforce the per-task command limits inside a tool subset as design 7.4 says (for example a writer task may only create the item it drafts), in the write-tool handlers, with a test.
- Verify: `npx jest test/integration/write-tools`.

### P3-24 · Read tools

- Tier: standard. Depends on: P3-23.
- Requirements: REQ-TOOL-02, REQ-TOOL-05, REQ-TOOL-01.
- Design: design.md §7.4, design.md §7.8.
- Files: `src/server/anson/tools/read.ts`, `src/server/anson/tools/compact.ts`, `src/server/anson/tools/read.test.ts`, `test/integration/read-tools.int.test.ts`.
- Acceptance:
  - `board_overview`, `search_items`, `get_item`, `get_item_history`, `list_sprints`, `get_sprint`, `list_members`, `list_proposals`, `get_style_guide` (returns "none" until Phase 6) with compact precomputed JSON (rows `{key,title,type,group,points,assignee,sprint,version}`), at most 25 rows, truncation hints, and every user-authored string wrapped in `<untrusted>` with its source.
  - Tools read through the same query layer as the REST reads (membership checked in one place); a tool call for an id on another board returns not found.
  - Tests with the `DEMO` seed: result sizes under the token cap, wrapped strings, injection text never appears unwrapped.
  - Carry-over from P3-22 review A (L1, L3): every read-tool handler returns person-written text only through the wrapped path (a per-tool test that titles, descriptions, comments and names arrive wrapped with untrusted()), resolves keys and ids only on the run board (another board is not_found), and cuts long text itself so result_too_large is rare.
  - Carry-over from P3-22 review B (L6): get_retro results are redacted in the stored tool message (pushToolResult and anson_messages), not only in the ToolResultLog, so retro text is never persisted outside the retro tables; test it.
  - Carry-over from P3-22 review B2: the shapeResult value path has no input-size bound (only JSON content is bounded at 256,000 characters), so read-tool handlers bound their own rows and text before returning (query LIMIT and per-field cuts), with a test on a board with very long descriptions.
- Verify: `npx jest test/integration/read-tools`.

### P3-25 · Sub-task tools: draft_story_text, extract_tasks, check_story_style, write_summary

- Tier: standard. Depends on: P3-24.
- Requirements: REQ-DRAFT-02, REQ-DRAFT-04, REQ-TOOL-06, REQ-TOOL-03.
- Design: design.md §7.2, design.md §7.4.
- Files: `src/server/anson/tools/subtasks.ts`, `src/shared/anson/schemas.ts`, `src/server/anson/tasks/writer.ts`, `src/server/anson/tools/subtasks.test.ts`.
- Acceptance:
  - `draft_story_text({brief, parentKey?, examples?})` runs the writer tier and returns a validated `StoryDraft` (title at most 200 chars, description, 3 to 8 criteria, points on the scale, labels); `extract_tasks({text})` runs the triage tier and returns `{tasks:[{title, notes?, assigneeHint?, dueHint?}]}`; `check_story_style({keys})` returns findings (no style guide yet means an empty list); `write_summary({kind, facts})` runs the writer tier on tool-sourced facts.
  - Each sub-task receives only the facts passed to it (no tool list, no board dump), validates its output with Zod, retries once and moves up a tier on a second failure.
  - Tests with the fake LLM: valid drafts, invalid then retried, two failures moving up a tier, and the criteria count bound.
- Verify: `npm test -- src/server/anson/tools/subtasks`.

### P3-26 · Rules layer: stale, WIP, missing estimates, blocked

- Tier: standard. Depends on: P3-22.
- Requirements: REQ-TOOL-07, REQ-BRD-05.
- Design: design.md §7.2, design.md §7.10.
- Files: `src/server/anson/rules/index.ts`, `src/server/anson/rules/stale.ts`, `src/server/anson/rules/wip.ts`, `src/server/anson/rules/estimates.ts`, `src/server/anson/rules/rules.test.ts`.
- Acceptance:
  - Pure functions of board state and an injected clock return `Finding[]` with item ids and a fingerprint for stale work (`stale_days` default 3 without movement), WIP breaches, missing estimates on committed items, blocked items, and a scheduled-trigger helper (is it the midpoint working day, is it the last working day).
  - Findings feed the model tasks that need them and, from Phase 4, notices (P4); no model call is made anywhere in this module.
  - Unit tests with fixed event histories and a fake clock, including weekends, time zones and a column renamed mid-history.
- Verify: `npm test -- src/server/anson/rules`.

### P3-27 · Chat service: conversations, streaming messages endpoint, cancel, local replies

- Tier: standard. Depends on: P3-25, P3-23, P3-26.
- Requirements: REQ-CHAT-01, REQ-CHAT-02, REQ-CHAT-06, REQ-CHAT-07, REQ-AUTO-10, REQ-CHAT-05, REQ-TOOL-03.
- Design: design.md §5.2, design.md §7.1, design.md §7.9.
- Files: `src/server/api/anson-chat.ts`, `src/server/anson/chat.ts`, `src/server/anson/suggested-prompts.ts`, `src/server/anson/tasks/chat.ts`, `test/integration/chat.int.test.ts`.
- Acceptance:
  - `GET/POST /api/boards/:key/anson/conversations`, `GET .../:id`, `POST .../:id/messages` (streams `text/event-stream` run events `run`, `delta`, `tool`, `card`, `proposal`, `notice`, `retract`, `message`, `done`; the run continues server-side if the client disconnects) and `POST .../anson/runs/:id/cancel`; each user sees only their own threads (another user gets 404); the board channel (kind board) is read-only to all members.
  - Local replies with no model call: "Anson is paused" when paused, a "connect a model" notice linking to Settings when no usable planner model exists; provider errors, timeouts and budget stops arrive as a clear notice with the cause; Anson messages are rate limited to 20 per minute per user.
  - `suggested-prompts.ts` picks up to 4 prompts by rules from board state; conversation reload returns the full thread with tool lines.
  - Integration tests with the fake LLM: streamed deltas, tool lines, reload, cancel, error notice, other-user isolation.
  - Carry-over from P3-05 review B: provider error messages can include the provider host and port; chat replies shown to non-Admin users show a generic provider message ("The model provider could not be reached") while Admins see the full message (and the activity log keeps the code only).
  - Carry-over from P3-06 review B (L10): never show or log provider error bodyPrefix to non-Admins; Admin views show it only redacted.
  - Carry-over from P3-08 review B (L4): a streamed chat message has an overall wall-clock limit independent of provider heartbeats; on expiry the stream ends with a clear timeout error to the user and partial text is kept per design; tested.
  - Carry-over from P3-08 review B2 (L1): consumers act on the ModelStreamEvent done event (finish the step or message, release the user) without waiting for the stream iterator to finish; the up-to-250 ms keep-alive drain after done must never delay what the user sees.
  - Carry-over from P3-12 review B L5: message seq assignment locks the anson_conversations row FOR NO KEY UPDATE (not message rows), with a concurrent-send test proving unique, gap-free seq.
  - Carry-over from P3-15 reviews: the chat service stores the user message verbatim and pasted content counts as the user's own text (design 7.6 note); requestMessage is built only from that stored row, with a test that tool results, comments and item text never reach it.
  - Carry-over from P3-21 review B: every request-triggered run is started with its conversation id (the context builder treats a run with no conversation like the board channel, which includes team notes); the chat service never starts a request run without a conversation, with a test.
  - Carry-over from P3-21 review B2: add an agent-loop test that the context builder receives the loop own calibration instance through ContextRequest.calibration (run.ts), and a capToolResult shrink-loop test with an astral character at the cut so no lone surrogate is sent.
  - Carry-over from P3-22 review B (L6): the chat service builds tool access with createAnsonToolAccess (src/server/anson/tools) so request_tools, auto-grant and pregrant work; never pass a hand-made tool list for chat.
  - Carry-over from P3-25 review A (L5): the production tool registry passes createSubtaskHandlers({client, tiers, calibration}) as `extra` to createAnsonToolRegistry, so draft_story_text, extract_tasks and write_summary work in chat runs (they answer not_available without it); an integration test through the chat endpoint drafts a story with the fake model server.
- Verify: `npx jest test/integration/chat`.

### P3-28 · Drafting tasks: clarifying questions, draft fallback, epic breakdown, text extraction

- Tier: standard. Depends on: P3-27.
- Requirements: REQ-DRAFT-01, REQ-DRAFT-02, REQ-DRAFT-03, REQ-DRAFT-04, REQ-DRAFT-06, REQ-TOOL-08.
- Design: design.md §7.3, design.md §7.4.
- Files: `src/server/anson/tasks/draft.ts`, `src/server/anson/draft-fallback.ts`, `src/server/anson/tasks/triage-text.ts`, `src/server/anson/draft-fallback.test.ts`, `test/integration/drafting.int.test.ts`.
- Acceptance:
  - `draft` task (tools: reads, `find_similar_stories` stub until P6, `get_style_guide`, `draft_story_text`, `create_item`): vague requests get up to 4 short clarifying questions in one message; detailed requests are drafted without questions; a draft is created through `item.create` or becomes a proposal per autonomy and warm-up (Draft card in "Needs you").
  - Draft fallback (design 7.4 rule 3): when the user asked to create or draft an item and the final reply is a plain-text story with no tool call, one re-prompt runs with the `items` group granted; replies whose last non-empty line ends with `?` or where at least half of the list lines end with `?` are never overridden (bullet list of 3 or 4 questions included); unit tests for each case.
  - "Break down ANS-5" produces proposed child stories with points via the same draft rules; pasted notes or a transcript go through the triage tier and create Tasks (or proposals) and the reply lists keys.
  - Integration tests with the fake LLM for both rule paths, the epic breakdown and extraction.
- Verify: `npm test -- src/server/anson/draft-fallback`; `npx jest test/integration/drafting`.

### P3-29 · Interview task for wizard step 5 (project interview, proposals only)

- Tier: standard. Depends on: P3-28.
- Requirements: REQ-DRAFT-05, REQ-ACC-09.
- Design: design.md §7.4, design.md §5.2.
- Files: `src/server/anson/tasks/interview.ts`, `src/server/api/anson-wizard.ts`, `test/integration/interview.int.test.ts`.
- Acceptance:
  - A `wizard` conversation asks at most 8 questions about product, users and goals, then drafts epics, stories and working agreements, all as proposals regardless of mode (tools: `create_item`, `remember`); the step only becomes available when a planner model is connected.
  - Accepted working agreements are saved as board memory entries through `memory.remember` approval; the question count limit is enforced in code, not only in the prompt.
  - Integration test with the fake LLM: 8-question cap, all outputs are proposals even in Autopilot.
  - Carry-over from P3-23 review A (L4): design 7.4 says the interview task only proposes, but the tool layer cannot force a proposal; add a forced-proposal path in the pipeline (a run or trigger flag set only by the loop for the interview task, never by model input or a caller-supplied field) so create_item and remember from an interview are always proposals even on Autopilot, with a test on an Autopilot board.
- Verify: `npx jest test/integration/interview`.

### P3-30 · Security tests: outbound allow-list, log privacy across a chat run, secrets grep

- Tier: standard. Depends on: P3-28.
- Requirements: REQ-SEC-07, REQ-SEC-03, REQ-PROV-10, REQ-TOOL-05.
- Design: design.md §9.6, design.md §17.1.
- Files: `test/integration/outbound.int.test.ts`, `test/integration/log-privacy.int.test.ts`, `scripts/check-outbound.test.ts`.
- Acceptance:
  - A scan test asserts the only module in `src/server` that performs outbound HTTP is the provider client (and Chromium to itself in P4): no other `fetch`, `undici`, `http.request` or `net.connect` outside an allow-list; provider URLs are settable by Admins only (tested).
  - A full chat run through the fake LLM with secrets in the provider config is executed with default log level and the captured logs, responses and audit rows are grepped: no prompt text, model response, request body, password or secret value appears; request logs hold only method, route pattern, status, duration and request id.
  - The injection test corpus (item text, comment, transcript) never reaches the instruction block (scan of the assembled `system` text).
  - Carry-over from P3-05 review: tests that need no database (for example `test/integration/provider-http.int.test.ts`) run in a Jest project without the embedded-Postgres globalSetup (a `network` project, or a globalSetup that skips the DB when no selected test needs it), so they can run alongside DB suites; `npm run verify` and coverage still include them.
  - Carry-over from P3-05 review: the outbound-HTTP AST guard (`src/server/providers/outbound-guard.test.ts`) also catches aliased `node:net` default or namespace imports used to connect (`import n from 'node:net'; n.connect()`), and scans `.mts`, `.cts`, `.js` and `.mjs` files under `src/server`; `typeof fetch` in type positions is not flagged.
  - Carry-over from P3-11 review A2 L2: harden the persist lock-order test so the lower provider id is physically second in the table (an ORDER BY id removal must fail a test); confirm the Admin test routes rely on the global per-IP rate limit plus Admin-only access, as recorded in decisions.
  - Carry-over from P3-14 review A L5: the "send data elsewhere" hard limit is proven against the real tool registry and the outbound allow-list (not only a name heuristic).
  - Carry-over from P3-16 review B L5: behavioural tests for the proposal.accept approver check (checkApprover against the stored command minRole on the proposal board) and for overwrite skipping the version check only on commands with overwriteSkipsVersion; both mutations currently survive as equivalent.
  - Carry-over from P3-18 review A L5: Anson's model-written reason on non-memory events can quote a memory note, and Viewers can read reasons; decide and test (redact reasons for Viewers when they quote an active memory entry, or accept and document) as part of the log and data privacy checks.
  - Carry-over from P3-20 review A (L11): add an upgrade test that applies migrations 0001-0006, writes Phase 2/3 style events (including events with and without run_id), then applies 0007 and checks it succeeds and the composite FK holds; document what an operator does if a stray run_id blocks the migration.
- Verify: `npx jest test/integration/outbound test/integration/log-privacy`; `npm test -- scripts/check-outbound`.

### P3-31 · Settings: Models tab (providers, tiers, presets, Test connection)

- Tier: standard. Depends on: P3-11, P2-25.
- Requirements: REQ-PROV-01, REQ-PROV-04, REQ-PROV-09, REQ-PROV-12, REQ-UI-09.
- Design: design.md §16.9, design.md §9.7.
- Files: `src/web/features/settings/ModelsTab.tsx`, `src/web/features/settings/ProviderForm.tsx`, `src/web/features/settings/TierMapping.tsx`, `src/web/features/settings/ConnectionReport.tsx`, `src/web/features/settings/ModelsTab.test.tsx`.
- Acceptance:
  - Admin-only tab: provider list and form (all fields of REQ-PROV-01 with secrets write-only showing `secretSet`), an "Ollama" preset button that fills fields only, tier mapping for triage, writer and planner (provider, model, reasoning effort, max output tokens, context window) with a one-click "Use one model for all three tiers".
  - "Test connection" per provider and per tier shows plain, tool call ("n of 3" with the reliability warning), JSON schema (`native`, `prompt_only`, `failed`), streaming, timings, errors; a "Probe again" button runs the context probe and shows `detected_context` as "at least N" with the warning text.
  - Native controls only, keyboard operable, loading and error states; tests cover preset fill, secret never shown, report rendering and probe warning.
  - Carry-over from P2-28 review: the Members tab "Create invite link" button (BoardInvites.tsx) uses aria-disabled while busy instead of disabled, so focus is not lost during the create request, as the Users tab already does; add a test.
  - Carry-over from P2-28 review: an integration test seeds 201 open invites and asserts the list routes return exactly OPEN_INVITE_LIMIT (200), newest first.
  - Carry-over from P3-10 review A (L5): the context-probe option shows the exported probe cost warning (the probe sends up to the whole context window and may cost money on paid providers) before the Admin starts it.
  - Carry-over from P3-11: Test results show notStoredReason (provider_changed / tier_changed: "settings changed while the test ran, run it again"); testing an archived provider shows the 409 "Restore the provider first" message; validation errors highlight the field named by the field path (extraHeaders / extraBody paths stop at the field name and never echo keys or values); tiers are listed triage, writer, planner.
  - Carry-over from P3-11: the extra_body help text says it is not secret, that credential-like keys are refused (put keys in API key / Extra headers), and that known non-secret names such as prompt_cache_key and stop_token are allowed; capabilities shown are from the latest test (a later single-model provider test replaces an earlier tier merge), so show when they were last tested.
  - Carry-over from P3-20 review B2: budget settings (per-run and per-day token budgets) are validated with an upper bound that keeps anson_runs.tokens_in/tokens_out sums inside a Postgres integer even with the per-call clamp of 100,000,000 (or the columns move to bigint in a forward migration), with a test at the bound.
  - Carry-over from P3-25 review A (L9): sub-task child runs (trigger_ref starting with run:) carry token totals that are also charged to their caller run; any usage figure that sums anson_runs tokens must skip child rows (sum model_calls for spend instead), with a test.
- Verify: `npm test -- src/web/features/settings/ModelsTab`.

### P3-32 · Wizard steps 2 (connect a model, skippable) and 5 (Tell Anson about the project)

- Tier: standard. Depends on: P3-31, P3-29, P2-24.
- Requirements: REQ-ACC-09, REQ-DRAFT-05, REQ-CHAT-06.
- Design: design.md §16.2, design.md §2.6.
- Files: `src/web/features/wizard/StepModel.tsx`, `src/web/features/wizard/StepInterview.tsx`, `src/web/pages/Setup.tsx`, `src/web/features/wizard/StepModel.test.tsx`.
- Acceptance:
  - Step 2 reuses the provider form and tier mapping with Test connection, can be skipped with a note that Anson features stay off and the board works manually; step 5 only shows when a model is connected and opens the interview chat whose outputs are proposals.
  - Skipping leaves every Anson feature visibly off with a "Connect a model" link; progress is saved and resumes.
  - Tests cover skip, connect then step 5 visibility and resume.
- Verify: `npm test -- src/web/features/wizard`.

### P3-33 · Home page: chat UI, suggested prompts, sidebar Anson status, top bar

- Tier: standard. Depends on: P3-27, P2-19.
- Requirements: REQ-UI-02, REQ-CHAT-01, REQ-CHAT-02, REQ-CHAT-05, REQ-CHAT-06, REQ-CHAT-07, REQ-AUTO-10, REQ-AUTO-12.
- Design: design.md §16.3.
- Files: `src/web/pages/HomePage.tsx`, `src/web/features/chat/ChatLog.tsx`, `src/web/features/chat/useRunStream.ts`, `src/web/features/chat/AnsonStatus.tsx`, `src/web/features/chat/ChatLog.test.tsx`.
- Acceptance:
  - Center chat: `role="log"` list, tool lines collapsed by default with details on click, streamed text treated as provisional (a `retract` event replaces it), suggested prompts as buttons that fill and send, multiline input (Enter sends, Shift+Enter newline), send button, mic button placeholder disabled until Phase 7, new threads start with no earlier context while the full thread stays visible.
  - Sidebar Anson status: mode label, Paused state with Pause or Resume button (any Member), daily-budget meter with text ("42% of today's budget"); top bar has the sprint status line placeholder (filled in P4-31) and the ⌘K box button.
  - No model connected: chat, Ask Anson, suggested prompts and the mic show a disabled state linking to Settings, Models; paused, provider failure, timeout and budget stop render clear notices (never an endless spinner).
  - Responses applied only if still current (cancel on unmount and thread change); tests with a mocked stream cover retract, error notices and disabled state.
  - Carry-over from the P2-15 review: if the ⌘K box searches items, full-text matches after the key buckets are ordered by relevance (ts_rank) rather than item number, keeping keyset paging stable.
  - Carry-over from P3-32: reuse AnsonOffNotice and useModelConnected (src/web/features/anson/AnsonOff.tsx) for every Anson surface (chat, suggested prompts, sidebar status) so a board without a model shows Anson visibly off with a Connect a model link (Admins) or Ask an admin (others), and give the anson-off, anson-status and chat-log classes their styles in light and dark (axe-clean).
- Verify: `npm test -- src/web/features/chat src/web/pages/HomePage`.

### P3-34 · Right panel: Needs you, What Anson did, undo, batch approval

- Tier: standard. Depends on: P3-33, P3-17, P3-16.
- Requirements: REQ-UI-02, REQ-AUTO-05, REQ-AUTO-06, REQ-AUTO-07, REQ-AUTO-08, REQ-AUTO-09, REQ-DRAFT-03, REQ-CMD-07.
- Design: design.md §16.3, design.md §8.3.
- Files: `src/web/features/panel/NeedsYou.tsx`, `src/web/features/panel/ProposalCard.tsx`, `src/web/features/panel/WhatAnsonDid.tsx`, `src/web/features/panel/RightPanel.tsx`, `src/web/features/panel/ProposalCard.test.tsx`.
- Acceptance:
  - "Needs you" lists proposal cards with summary, reason and the field-by-field diff (creates show the draft fields and criteria), actions accept, accept selected fields, edit then accept, reject with a reason, batch select with accept or reject all and per-proposal results; a "Changed since" conflict block with Overwrite choice; notices and suggestions render here (empty until P4 and Owner suggestions).
  - "What Anson did" shows runs with each change, reason, time, Undo for one change and "Undo run", undone state, and a visible conflict list when undo cannot apply.
  - Below 1100 px the panel becomes a tab list under the chat; live regions announce new proposals; tests cover accept partial, conflict, batch and undo flows.
  - Carry-over from P3-16 reviews: GET proposals gets a keyset cursor (oldest first, currently capped at 200) used by Needs you; batch accept/reject treats proposal ids case-insensitively (an upper-case id must not also come back as not_found); a pending proposal whose item was archived since is shown as stale with reject as the only action; an item.archive proposal with archiveChildren shows the current child count; sprint and comment proposals blocked by an unrelated edit show the conflict with an explicit overwrite choice (known limit: no field-level conflicts for sprints and comments).
  - Carry-over from P3-17 reviews: "Undo run" warns (or is disabled) while the run status is running; a run whose remaining events are not undoable (a covered cascade child a person already restored, link then unlink in one run, a reparented cascade child) shows the conflict reason instead of a stale undo button; the item History offers Undo for every live undo event of an undo.run (not only the lowest id per command_id); skippedEvents reasons (not_undoable, already_undone, via_parent) are shown in plain words.
  - Carry-over from P3-19: Owners see open autonomy suggestions (GET /api/boards/:key/suggestions) as a Needs you card with accept and dismiss (suggestion.decide); creating or settling a suggestion sends no live event yet, so the panel refetches suggestions after any proposal decision and on focus (or add a board notification with ids only).
- Verify: `npm test -- src/web/features/panel`.

### P3-35 · Command-K palette and direct command grammar (no model needed)

- Tier: standard. Depends on: P3-33, P2-15.
- Requirements: REQ-CHAT-03, REQ-CHAT-04, REQ-CHAT-06, REQ-ITM-10.
- Design: design.md §16.4.
- Files: `src/shared/directCommands.ts`, `src/shared/directCommands.test.ts`, `src/web/features/palette/CommandPalette.tsx`, `src/web/features/palette/useDirectCommand.ts`, `src/web/features/palette/CommandPalette.test.tsx`.
- Acceptance:
  - Fixed grammar parsed with no model call: `move ANS-12 to Review`, `assign ANS-12 to @name`, `points ANS-12 5`, `comment ANS-12 text`, `create task title`, `open ANS-12`, `go to Backlog`, `start sprint`, `pause anson`, `resume anson` and the remaining forms listed in REQ-CHAT-04; column and member names match case-insensitively on unique prefixes; an ambiguous input shows choices and does nothing.
  - Native `<dialog>` opened by Meta+K or Ctrl+K and by the top bar box; `role="combobox"` with a listbox of "Go to" (pages, boards, items by key prefix then prefix full-text), "Commands" and "Ask Anson"; Escape closes and returns focus; the preview states exactly what Enter will do; the result appears as a toast and a live-region message.
  - Free text not matching a command goes to Anson and shows the answer on Home; with no model the Ask Anson entry is disabled and everything else works.
  - Unit tests for the grammar (at least 30 inputs) and component tests for keyboard flow.
- Verify: `npm test -- src/shared/directCommands src/web/features/palette`.

### P3-36 · Anson marker with reason popover and undo

- Tier: standard. Depends on: P3-34.
- Requirements: REQ-CHAT-08, REQ-CMD-08, REQ-UI-02.
- Design: design.md §16.6.
- Files: `src/web/features/anson/AnsonMarker.tsx`, `src/server/domain/queries.ts`, `src/web/features/board/Card.tsx`, `src/web/features/backlog/SprintSection.tsx`, `src/web/features/anson/AnsonMarker.test.tsx`.
- Acceptance:
  - Items created or last changed by Anson show a `<button class="anson-marker">` named "Created by Anson" or "Changed by Anson" (data from `items.last_anson_event_id` joined to the event, included in item reads); activating it opens a `popover` with the reason, the trigger (with a link to the chat message or job), time and Undo when allowed.
  - The marker appears on Board cards, Backlog rows and the item drawer; keyboard operable with visible focus; tests cover created vs changed wording, Undo availability and popover focus.
  - Carry-over from P3-17 review A L4: items.last_anson_event_id is not reset by undo, so the Anson marker shows the undone state (and offers no undo) when that event is undone.
- Verify: `npm test -- src/web/features/anson`.

### P3-37 · Settings: Autonomy and Anson memory tabs

- Tier: standard. Depends on: P3-36, P3-18, P3-19.
- Requirements: REQ-AUTO-01, REQ-AUTO-02, REQ-AUTO-03, REQ-AUTO-11, REQ-AUTO-12, REQ-TOOL-09, REQ-BRD-07, REQ-UI-09.
- Design: design.md §16.9, design.md §8.1.
- Files: `src/web/features/settings/AutonomyTab.tsx`, `src/web/features/settings/MemoryTab.tsx`, `src/web/features/settings/BudgetForm.tsx`, `src/web/features/settings/AutonomyTab.test.tsx`.
- Acceptance:
  - Autonomy tab (Owner): mode radio (Autopilot, Supervised, "custom" label after a single-cell edit), matrix table of native selects per action type (`remember` offers ask and never only), per-run and per-day token budgets, earned-autonomy suggestions with accept and dismiss, pause state.
  - Memory tab (Members and Owners): entries with source, approver and a Forget action; the 50-entry cap message; non-owners see the autonomy tab read-only or hidden.
  - Tests cover preset rewrite, custom label, remember options and role gating.
  - Carry-over from P3-18: the Anson memory tab is for Members and Owners (Viewers get 403 from GET memory), shows the 50-entry limit and the "forget one first" refusal, and shows the memory text validation messages (hidden characters, 32 invisible-character budget, needs a visible character) in plain words.
  - Carry-over from P3-19: the Autonomy tab shows warm-up status (accepted story drafts so far, median edit ratio of the latest 20, cleared or not) and explains that an Owner reverting an accepted suggestion to ask may get a new suggestion at the next qualifying decision (accepted per REQ-AUTO-11), while a dismissal or a manual non-auto set snoozes 30 days.
- Verify: `npm test -- src/web/features/settings/AutonomyTab`.

### P3-38 · E2E with the fake model: chat, proposals, autopilot undo, models settings, accessibility

- Tier: standard. Depends on: P3-37, P3-35, P3-32.
- Requirements: REQ-TEST-03, REQ-UI-07, REQ-UI-02, REQ-CHAT-01, REQ-AUTO-05, REQ-AUTO-06, REQ-CHAT-06.
- Design: design.md §2.4, design.md §2.5.
- Files: `scripts/e2e-server.ts`, `e2e/chat.spec.ts`, `e2e/autonomy.spec.ts`, `e2e/models-settings.spec.ts`, `e2e/support/fake-llm-setup.ts`.
- Acceptance:
  - `scripts/e2e-server.ts` starts the fake LLM server on a second port and exposes its URL; helpers create a provider and tier mapping through the admin API.
  - `chat.spec.ts`: ask a question, see streamed text and a tool line; paused and no-model states; reload keeps the thread. `autonomy.spec.ts`: Autopilot change appears in "What Anson did" and Undo reverts it; Supervised produces a proposal in "Needs you" and accepting applies it; a conflict shows "Changed since". `models-settings.spec.ts`: add the Ollama-style provider, Test connection shows per-check results.
  - axe (light and dark) on Home, Settings (Models, Autonomy, Memory) with zero serious or critical violations; screenshots to `.agents/screenshots/home-*.png`, `settings-models-*.png`; the ⌘K dialog opens, runs a direct command with no model and closes returning focus.
- Verify: `npm run e2e -- e2e/chat.spec.ts e2e/autonomy.spec.ts e2e/models-settings.spec.ts`.

### P3-39 · Setup-wizard spec grows: model step and project interview

- Tier: standard. Depends on: P3-38.
- Requirements: REQ-ACC-09, REQ-TEST-03, REQ-DRAFT-05.
- Design: design.md §2.6.
- Files: `e2e/setup-wizard.spec.ts`.
- Acceptance:
  - Phase 3 additions: connect the fake model server in step 2 and run Test connection, then step 5 shows the interview and its proposals; a second run of the spec skips step 2 and asserts the Anson features show the "Connect a model" state.
  - axe and screenshots on the new steps; the spec still passes as `chromium` and remains runnable against `ANSON_BASE_URL`.
- Verify: `npx playwright test e2e/setup-wizard.spec.ts --project=chromium`.

### P3-40 · Ollama e2e infrastructure: project `ollama`, preflight, shared setup, npm script

- Tier: standard. Depends on: P3-38, P3-10.
- Requirements: REQ-TEST-04, REQ-PROV-12, REQ-DEP-05.
- Design: design.md §2.5, design.md §17.1.
- Files: `playwright.config.ts`, `e2e/ollama/support.ts`, `e2e/ollama/global-setup.ts`, `package.json`, `docs/progress.md`.
- Acceptance:
  - `npm run test:e2e:ollama` runs Playwright project `ollama` (specs in `e2e/ollama/`, one worker, 180 s per spec, `retries: 2`, never part of `verify` or CI) with env `OLLAMA_URL` (default `http://localhost:11434/v1`), `ANSON_E2E_MODEL` (default `qwen3:14b`), `ANSON_E2E_CONTEXT` (default 16384), `ANSON_E2E_REQUIRE_OLLAMA`.
  - Preflight (`globalSetup`): `GET {OLLAMA_URL}/models` must list the model else fail with `ollama pull <model>`; it calls `probeContext` and fails with the exact fix ("Ollama context is too small. Start Ollama with OLLAMA_CONTEXT_LENGTH=32768 ... or start a second Ollama on another port") when the server truncated; it skips with a clear message only when Ollama is unreachable and `ANSON_E2E_REQUIRE_OLLAMA` is unset, and fails when it is set.
  - `support.ts` starts the app as `scripts/e2e-server.ts` does with the seeded `DEMO` board (five finished sprints and an active one), creates a `chat_completions` provider through the admin API with stream format auto, maps all three tiers to the model with `context_window = ANSON_E2E_CONTEXT`, `max_output_tokens` 2048 and reasoning effort `none`, and signs in as the seeded Owner.
  - A trivial canary spec proves the whole setup against the real local Ollama (run it once and record model name, context window and result in `docs/progress.md`).
  - Carry-over from P3-10 review B: the Ollama preflight passes an explicit probe timeBudgetMs (default probe budget is 300 s; per-call timeout is max(provider timeout, 600 s)) so slow CPU hosts get a verdict, and reports the probe cause (cut vs rejected).
- Verify: `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama -- e2e/ollama/canary.spec.ts`.

### P3-41 · Ollama scenarios 1 and 2: Test connection and story draft

- Tier: standard. Depends on: P3-40.
- Requirements: REQ-TEST-04, REQ-PROV-09, REQ-DRAFT-02, REQ-CMD-08, REQ-CHAT-08.
- Design: design.md §2.5.
- Files: `e2e/ollama/test-connection.spec.ts`, `e2e/ollama/draft-story.spec.ts`.
- Acceptance:
  - `test-connection.spec.ts` (scenario 1): admin creates the provider and tiers through the UI form, presses Test connection for the provider and the tier mapping; the UI shows plain ok, tool call ok with "n of 3" (warning when n < 3), JSON schema `native` or `prompt_only`, streaming `sse` or `ndjson`, and the UI values equal `POST /api/admin/providers/:id/test`.
  - `draft-story.spec.ts` (scenario 2): set `draft_story=auto` via `autonomy.setLevel` (clears the warm-up flag), Autopilot; ask "Draft a story for exporting the sprint report as CSV" (a clarifying question gets the reply "Use reasonable assumptions and create it", at most 2 replies); a new story by Anson exists with 3 to 8 criteria and a title of at most 200 chars, an event with non-empty `reason` and trigger `request`, and the Anson marker is visible in the Backlog UI.
  - Both specs assert structure and API state, not wording; run them with `ANSON_E2E_REQUIRE_OLLAMA=1` and record results in `docs/progress.md`.
  - Carry-over from P3-21 review A2: Chat Completions merges blocks 4 and 5 and the first user turn into one user message joined by CONVERSATION_MARK (design 7.5 as built, not a second user message); the story-draft scenario confirms a real Ollama model follows the instructions and treats the merged data block as data, and records any template problem.
- Verify: `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama -- e2e/ollama/test-connection.spec.ts e2e/ollama/draft-story.spec.ts`.

### P3-42 · Ollama scenarios 5 and 6: Autopilot change with undo, Supervised proposal

- Tier: standard. Depends on: P3-41.
- Requirements: REQ-TEST-04, REQ-AUTO-05, REQ-AUTO-06, REQ-AUTO-07, REQ-CMD-07.
- Design: design.md §2.5.
- Files: `e2e/ollama/autopilot-undo.spec.ts`, `e2e/ollama/supervised-proposal.spec.ts`.
- Acceptance:
  - `autopilot-undo.spec.ts` (scenario 5): Autopilot, pick an item in To Do through the API, ask "Move DEMO-n to Review"; through the API the item is in Review, "What Anson did" lists the change with a reason, clicking Undo returns the item to its first column and the events feed holds an event with `undo_of` set.
  - `supervised-proposal.spec.ts` (scenario 6): `autonomy.setMode supervised`, same request; the item is unchanged, a pending proposal for `item.move` exists with from and to values, "Needs you" shows it, accepting applies the move and marks it accepted.
  - Run with `ANSON_E2E_REQUIRE_OLLAMA=1`; record results and any flakiness in `docs/progress.md`.
- Verify: `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama -- e2e/ollama/autopilot-undo.spec.ts e2e/ollama/supervised-proposal.spec.ts`.

### Phase 3 gate

Commands, in order (all must pass):

- `npm run verify`
- `npm run e2e`
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: Run in Git Bash (inline env var). Ollama scenarios in this phase: test-connection (1), draft-story (2), autopilot-undo (5), supervised-proposal (6); velocity-chart (3) and report-pdf (4) are added in Phase 4. Host Ollama runs at 16384 context; `ANSON_E2E_CONTEXT=16384` is the default; the orchestrator may start a second Ollama on another port with `OLLAMA_CONTEXT_LENGTH=32768`. Record model, context window and results in docs/progress.md. Docker smoke is required (Docker Desktop installed 2026-12-16).

## Phase 4: Metrics, chart cards, number check, reports and PDF, sprint status bar, scheduled jobs

**Goal.** Pure, tested metric functions computed from event history, the chart API and ChartSpec, chart cards with PNG, print, pin and add-to-report, the number check wired into the agent loop, reports with a print page and PDF through headless Chromium, the Postgres job queue and scheduler with the daily standup, risk check, end-of-sprint routine and weekly grooming, rule findings as notices, the sprint status bar, and Ollama scenarios 3 and 4.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P4-01 | standard | Metrics timeline loader, stateAt, and board calendar (time zones, working days) | P3-42 |
| P4-02 | standard | Burndown and burnup | P4-01 |
| P4-03 | standard | Velocity, capacity vs commitment, sprint scope suggestion | P4-02 |
| P4-04 | standard | Cycle time, throughput, cumulative flow | P4-02 |
| P4-05 | standard | Completion forecast (seeded Monte Carlo) | P4-04 |
| P4-06 | standard | ChartSpec builders and the metrics API, with seed integration tests | P4-03, P4-05 |
| P4-07 | standard | Number check | P4-06 |
| P4-08 | complex | Migration 0007: notices, pins, reports, report files, jobs, schedules | P4-07 |
| P4-09 | complex | Commands: pins, reports, notices, schedules, default schedules on board create | P4-08 |
| P4-10 | complex | Print page security and PDF generation through headless Chromium | P4-09 |
| P4-11 | complex | Number check in the agent loop: regenerate once, flag, retract, store outcome | P4-07, P3-27 |
| P4-12 | standard | Postgres job queue: enqueue, claim, heartbeat, reaper, worker loop | P4-09 |
| P4-13 | standard | Scheduler: local times, DST, missed runs, dedupe | P4-12 |
| P4-14 | standard | Metric and report tools: compute_metric, suggest_sprint_scope, pin_chart, create_report | P4-11, P4-09, P4-06 |
| P4-15 | standard | Job handlers: standup, risk check, daily summary, board channel | P4-14, P4-13, P3-26 |
| P4-16 | standard | Job handlers: end-of-sprint routine and weekly grooming | P4-15 |
| P4-17 | standard | Housekeeping and rule findings as notices | P4-16 |
| P4-18 | standard | Report builder, report job, summary with number check, report API | P4-10, P4-14, P4-12 |
| P4-19 | standard | Sprint status bar: API and top bar | P4-02 |
| P4-20 | standard | Chart components: SVG charts from ChartSpec, accessible, light and dark | P4-06 |
| P4-21 | standard | Chart cards: actions, pins on Home, Heads up notices | P4-20, P4-17, P3-34 |
| P4-22 | standard | Report preview page, print route, PDF download, schedules settings tab | P4-21, P4-18 |
| P4-23 | standard | E2E: charts, reports, PDF parity, status bar, PNG export under CSP | P4-22, P4-19, P4-15 |
| P4-24 | standard | Ollama scenarios 3 and 4: velocity chart, PDF report | P4-23, P3-42 |

### P4-01 · Metrics timeline loader, stateAt, and board calendar (time zones, working days)

- Tier: standard. Depends on: P3-42.
- Requirements: REQ-MET-01, REQ-MET-10.
- Design: design.md §10.1, design.md §12.4.
- Files: `src/server/metrics/timeline.ts`, `src/server/metrics/calendar.ts`, `src/server/metrics/types.ts`, `src/server/metrics/calendar.test.ts`, `test/integration/timeline.int.test.ts`.
- Acceptance:
  - `loadTimelines(board, range)` reads `item.created|updated|moved|sprintSet|archived|unarchived`, `sprint.started|completed` events with `payload.snap` plus sprints, commitments, capacity, members, timezone and working days and builds `ItemTimeline` steps; `stateAt(item, t)` is the last step at or before `t` (none means not created); nothing reads the live `items` table.
  - `calendar.ts` (luxon) buckets days in the board time zone, lists working days, computes ideal-burn days (no ideal burn on non-working days) and sprint working-day counts; tests cover a DST change inside a sprint and a zone ahead of UTC.
  - Completed-sprint evaluation instants are taken before the completion command (so carried-over items still count as remaining on the last day); an integration test over the seed proves the timeline matches the items table at "now".
  - Carry-over from P3-26: the board calendar reuses (or extends) src/server/domain/working-time.ts (zone fallback to UTC, working days, DST-safe cutoffs, today in the board zone) rather than adding a second calendar; one definition of working days for rules, triggers and metrics, with tests.
- Verify: `npm test -- src/server/metrics/calendar`; `npx jest test/integration/timeline`.

### P4-02 · Burndown and burnup

- Tier: standard. Depends on: P4-01.
- Requirements: REQ-MET-02, REQ-MET-03, REQ-MET-01.
- Design: design.md §10.2, design.md §10.3.
- Files: `src/server/metrics/burndown.ts`, `src/server/metrics/burnup.ts`, `src/server/metrics/burndown.test.ts`, `src/server/metrics/burnup.test.ts`.
- Acceptance:
  - `burndown({sprintId?=active, unit?=points|items})` returns remaining per day, the ideal line (working days only), scope changes as steps, unestimated count, and no actual value after today; `burnup` returns done and scope per day with scope increases as steps; both return `{series, summary, warnings, chart?, status}`.
  - Hand-calculated tests: a hand-built 10-day sprint (remaining per day, ideal, scope change, unestimated count) and a completed sprint with carry-over whose last day still shows the carried items as remaining (REQ-MET-02#3); columns renamed mid-history change nothing.
  - Functions are pure `(timelines, sprints, board, params, now) => MetricResult`; no database access.
  - Carry-over from the P2-11 review: apply the design 10.1 pre-done rule (items Done when the sprint started are outside its scope, commitment and completed totals; a reopened pre-done item counts as scope added); a metrics test with a pre-done item proves `remaining(d_0) = committed_points`, burnup `done(d_0) = 0` and velocity accuracy never credits pre-done work.
- Verify: `npm test -- src/server/metrics/burndown src/server/metrics/burnup`.

### P4-03 · Velocity, capacity vs commitment, sprint scope suggestion

- Tier: standard. Depends on: P4-02.
- Requirements: REQ-MET-04, REQ-MET-08, REQ-MET-01.
- Design: design.md §10.4, design.md §10.8, design.md §10.9.
- Files: `src/server/metrics/velocity.ts`, `src/server/metrics/capacity.ts`, `src/server/metrics/scope.ts`, `src/server/metrics/velocity.test.ts`, `src/server/metrics/capacity.test.ts`.
- Acceptance:
  - `velocity({sprints?=5 (1..12), unit?})` returns committed, completed, commitment accuracy, mean and median of completed for the last N completed sprints; `capacity_vs_commitment({sprints?=6})` returns capacity days, capacity points when history allows, committed, completed and load ratio.
  - `suggest_sprint_scope({sprintId?, targetPoints?})` is code, not a chart: candidate item keys in rank order that fit capacity; deterministic.
  - Hand-calculated expected values for each function, including a sprint with zero capacity and fewer sprints than requested (a warning, not an error).
  - Carry-over from the P2-11 review: apply the design 10.1 pre-done rule (items Done when the sprint started are outside its scope, commitment and completed totals; a reopened pre-done item counts as scope added); a metrics test with a pre-done item proves `remaining(d_0) = committed_points`, burnup `done(d_0) = 0` and velocity accuracy never credits pre-done work.
- Verify: `npm test -- src/server/metrics/velocity src/server/metrics/capacity`.

### P4-04 · Cycle time, throughput, cumulative flow

- Tier: standard. Depends on: P4-02.
- Requirements: REQ-MET-05, REQ-MET-06, REQ-MET-07, REQ-MET-01.
- Design: design.md §10.5, design.md §10.6, design.md §10.7.
- Files: `src/server/metrics/cycle-time.ts`, `src/server/metrics/throughput.ts`, `src/server/metrics/cfd.ts`, `src/server/metrics/cycle-time.test.ts`, `src/server/metrics/cfd.test.ts`.
- Acceptance:
  - `cycle_time` returns per-item cycle times, p50, p85, p95, mean and count over a window (default 90 days) and lists items that never entered In Progress as excluded; `throughput` returns items or points per week, sprint or day with mean and standard deviation; `cfd` returns per-day counts in To Do, In Progress, Review and Done that always sum to the in-scope total of that day.
  - Hand-calculated tests including unit calendar vs working days for cycle time, empty windows (`insufficient_data` status), parking-lot items excluded from scope, and archived-after-time rules.
- Verify: `npm test -- src/server/metrics/cycle-time src/server/metrics/cfd src/server/metrics/throughput`.

### P4-05 · Completion forecast (seeded Monte Carlo)

- Tier: standard. Depends on: P4-04.
- Requirements: REQ-MET-09, REQ-MET-01.
- Design: design.md §10.10.
- Files: `src/server/metrics/forecast.ts`, `src/server/metrics/forecast.test.ts`, `src/shared/prng.ts`.
- Acceptance:
  - `forecast({target: sprint|backlog|{epic}|{items}, unit?, windowDays?})` samples daily throughput over the last 60 days with a seeded PRNG (seed defaults to board, day and params) and returns finish dates at 50, 70, 85 and 95% confidence on working days.
  - The same seed gives identical output on every run; too little history returns `status: insufficient_data` with the reason and never a date.
  - Tests with a hand-built throughput history (distribution shape, seed determinism, `insufficient_data`).
- Verify: `npm test -- src/server/metrics/forecast`.

### P4-06 · ChartSpec builders and the metrics API, with seed integration tests

- Tier: standard. Depends on: P4-03, P4-05.
- Requirements: REQ-MET-01, REQ-MET-12, REQ-MET-13, REQ-BRD-05, REQ-MET-10, REQ-CMD-10.
- Design: design.md §10.1, design.md §11.1, design.md §5.2.
- Files: `src/shared/chart-spec.ts`, `src/server/metrics/charts.ts`, `src/server/metrics/index.ts`, `src/server/api/charts.ts`, `test/integration/metrics.int.test.ts`.
- Acceptance:
  - The shared `ChartSpec` (types line, step, bar, stackedArea, scatter, band; accessible title and description; series with distinct `style` values and dash or marker values; annotations; hidden-table data) and one builder per metric matching design 11.1 (burndown lines actual, ideal, scope step; velocity bars plus mean line; cycle time scatter with percentile lines; CFD stacked areas; capacity grouped bars; forecast cumulative with band).
  - `GET /api/boards/:key/charts/:metric?params=<json>` validates params per metric with Zod (the same union the `compute_metric` tool uses), returns `{result, chart}`; there is no metrics page route (REQ-MET-13, asserted by the router test and a route list check).
  - A test asserts every `ChartSpec` series in every metric has a distinct `style` and dash or marker value; integration tests run every metric over the `DEMO` seed and assert hand-checked headline values (seed is deterministic); renaming every column changes no metric value (REQ-BRD-05#5).
- Verify: `npx jest test/integration/metrics`; `npm test -- src/server/metrics`.

### P4-07 · Number check

- Tier: standard. Depends on: P4-06.
- Requirements: REQ-MET-11.
- Design: design.md §10.11.
- Files: `src/server/anson/numbercheck.ts`, `src/server/anson/numbercheck.test.ts`, `src/server/anson/numbercheck-corpus.ts`.
- Acceptance:
  - Implements design 10.11: allowed set A from every numeric leaf and numbers inside string leaves of the run's tool results plus the user's latest message (with absolute values and percent forms), token extraction outside code fences, exemptions (item keys, dates and times, version-like strings, ordinals, list markers, heading levels, inline code), rounding to the displayed precision, `%`, `k` and `M` suffixes, and weak matches when a number next to a metric word matches only outside that metric's summary or series.
  - Returns `{status: pass|fail, offenders:[{text,value,index}], weak:[...]}`; a labeled corpus of at least 40 replies (percent, thousands, decimals, negatives, dates, keys, ordinals, k suffix, rounding, model-derived sums that must fail) passes in `numbercheck.test.ts`.
  - Pure module with no database or model dependency.
- Verify: `npm test -- src/server/anson/numbercheck`.

### P4-08 · Migration 0007: notices, pins, reports, report files, jobs, schedules

- Tier: complex. Depends on: P4-07.
- Requirements: REQ-CMD-11, REQ-CMD-12, REQ-JOB-01, REQ-RPT-04, REQ-JOB-07.
- Design: design.md §3.2, design.md §12.1.
- Files: `migrations/0007_jobs_reports.sql`, `test/integration/migration-0007.int.test.ts`.
- Acceptance:
  - Creates `notices` (partial unique `(board_id, fingerprint)` where open), `pinned_charts`, `reports`, `report_files` (append-only, `ON CONFLICT DO NOTHING` friendly), `jobs` (bigint identity, status enumeration, `dedupe_key` partial unique, index (status, run_at)), `job_schedules` (partial unique `(board_id, kind)` where kind <> report); `housekeeping` jobs have a null board id by design.
  - Grants and triggers follow design 3.5; the grants, append-only and board-scoped tests pass (the jobs table is on the nullable-board list).
  - Numbering note (orchestrator, after P3-29): migrations 0007_run_writer.sql (P3-20) and 0008_wizard_interview.sql (P3-29) already exist, so this migration takes the next free number (0009 or later) and its test file is named to match; the title and files list keep the old 0007 name only for history.
- Verify: `npx jest test/integration/migration-0007 test/integration/grants`.

### P4-09 · Commands: pins, reports, notices, schedules, default schedules on board create

- Tier: complex. Depends on: P4-08.
- Requirements: REQ-RPT-04, REQ-RPT-01, REQ-RPT-03, REQ-JOB-07, REQ-JOB-08, REQ-JOB-02, REQ-CMD-01.
- Design: design.md §4.3, design.md §12.3.
- Files: `src/server/commands/charts.ts`, `src/server/commands/reports.ts`, `src/server/commands/notices.ts`, `src/server/commands/schedules.ts`, `test/integration/p4-commands.int.test.ts`.
- Acceptance:
  - `chart.pin/unpin/reorder` (Member, Anson allowed for pin), `report.create/addSection/generate` (generate enqueues a `report` job; Anson allowed for create and addSection), `notice.upsert/resolve` (system) and `notice.dismiss` (Member), `schedule.update` (Owner, audit row).
  - `board.create` now also creates the default schedules of design 12.3 (standup working days 09:00, risk_check daily 10:00, sprint_end daily 17:00, grooming weekly, daily_summary 18:00, style_update weekly) in board time with `next_run_at` computed; the Anson allow-list golden test is updated for the new commands.
  - Integration tests: role checks, notice fingerprint uniqueness (a repeated finding does not duplicate while open), pin ordering, schedule changes audited with ids only.
- Verify: `npx jest test/integration/p4-commands`.

### P4-10 · Print page security and PDF generation through headless Chromium

- Tier: complex. Depends on: P4-09.
- Requirements: REQ-RPT-05, REQ-RPT-02, REQ-SEC-07, REQ-SEC-02.
- Design: design.md §11.2, design.md §17.2.
- Files: `src/server/reports/print-token.ts`, `src/server/reports/pdf.ts`, `src/server/api/print.ts`, `src/server/reports/pdf.test.ts`, `test/integration/print.int.test.ts`.
- Acceptance:
  - `mintPrintToken(reportId)` creates a random token held in memory, bound to the report id, single-use and valid 60 s; `GET /api/print/reports/:id?pt=<token>` returns the report snapshot only with a valid token (second use, wrong report id and expired tokens return 403 or 410) and is exempt from session auth for that purpose only.
  - `generatePdf(reportId)` drives `playwright-core` with `CHROMIUM_PATH` (no browser download) using args `--no-sandbox --disable-gpu --disable-dev-shm-usage`, loads `/print/reports/:id` through a local loopback origin, intercepts every request and aborts any origin except the app itself, waits for `data-ready="true"`, prints A4 with header and footer (title, board, date, page numbers), and holds a mutex so PDF jobs run one at a time; the PDF is stored once in `report_files` with sha256.
  - Tests: token lifecycle and replay, off-origin requests blocked (a fixture page tries to load an external URL and a test asserts the request was aborted), Chromium launch mocked in unit tests and exercised for real in the integration test when Chromium is available (skipped with a clear message otherwise, never silently passing in the Phase 4 gate).
  - The outbound-allow-list scan from P3-30 is updated to allow Chromium to the app origin only.
- Verify: `npm test -- src/server/reports/pdf`; `npx jest test/integration/print`.

### P4-11 · Number check in the agent loop: regenerate once, flag, retract, store outcome

- Tier: complex. Depends on: P4-07, P3-27.
- Requirements: REQ-MET-11, REQ-CHAT-01, REQ-TOOL-06.
- Design: design.md §10.11, design.md §7.3, design.md §7.1.
- Files: `src/server/anson/run.ts`, `src/server/anson/finish.ts`, `src/server/anson/tool-result-log.ts`, `src/server/anson/tasks/chat.ts`, `test/integration/number-check-loop.int.test.ts`.
- Acceptance:
  - Tasks flagged `numberCheck: true` (chat, standup, risk check, report summary, retro summary) run the check after the final text; on `fail` the loop appends the hidden user message from design 10.11 and regenerates once (`number_check: regenerated` if it then passes), on a second failure the message is stored with `number_check: flagged` and the offending numbers marked; streamed text is provisional and a `retract` event removes it before the regenerated text.
  - The outcome is stored on the message (`anson_messages.number_check` jsonb) and on the run; every tool result is recorded in the `ToolResultLog`; with no tool results the allowed set contains only the user's own numbers.
  - Integration tests with the fake LLM: pass first time, fail then pass, fail twice flagged, and a model-derived sum that must fail.
  - Carry-over from P3-20 review B: runTask has no hook on the finish step; add a small seam in src/server/anson/run.ts (for example an optional onFinal(reply) check in RunDeps) for the number check, rather than wrapping runTask, and test that a regenerate counts toward the step and token budgets.
- Verify: `npx jest test/integration/number-check-loop`.

### P4-12 · Postgres job queue: enqueue, claim, heartbeat, reaper, worker loop

- Tier: standard. Depends on: P4-09.
- Requirements: REQ-JOB-01, REQ-JOB-02, REQ-JOB-08.
- Design: design.md §12.1.
- Files: `src/server/jobs/queue.ts`, `src/server/jobs/worker.ts`, `src/server/jobs/reaper.ts`, `src/server/jobs/handlers.ts`, `test/integration/jobs-queue.int.test.ts`.
- Acceptance:
  - `enqueue` is idempotent per `dedupe_key`; `claim(workerId)` uses `FOR UPDATE SKIP LOCKED` with `$now` from the injected Clock (no `now()` in SQL), so two workers never run the same job (concurrency test with several workers); finished jobs are kept with status `succeeded`, `failed`, `cancelled` or `skipped`.
  - `fail(id, code, message)` requeues with `run_at = now + 30s * 2^attempts` until `max_attempts`, then `failed` with a redacted message of at most 300 chars; the reaper (every 60 s) requeues `running` rows whose heartbeat is older than 2 minutes (or fails them at max attempts); heartbeat every 15 s; concurrency 2 with a mutex for PDF jobs; wakes on `LISTEN anson_jobs` or every 2 s; `ANSON_WORKER=0` disables it.
  - Paused or archived boards: the handler marks the job `skipped`; all tests drive time with the fake clock.
  - Carry-over from P3-16: a daily housekeeping job calls expireStaleProposals (proposal.expire, actor system, 14 days) for every board, with a test using the injectable clock.
  - Carry-over from P3-20 review A: the reaper also closes anson_runs rows left `running` by a crashed process (heartbeat or age based) as failed with a plain notice, so the fail-closed run check and day budget see them as finished; concurrent runs on one board can overshoot the per-day budget by at most one call each (known limit from P3-20), and the job claim should keep one Anson run per board at a time where the design asks for it.
  - Carry-over from P3-27 review A (L7): at boot (and in the reaper) close anson_runs rows left running by a previous process (chat runs live only in memory) the same way the chat service closes an orphan on cancel, so a restart never leaves a running row; with a test.
- Verify: `npx jest test/integration/jobs-queue`.

### P4-13 · Scheduler: local times, DST, missed runs, dedupe

- Tier: standard. Depends on: P4-12.
- Requirements: REQ-JOB-02, REQ-JOB-08, REQ-MET-10.
- Design: design.md §12.3, design.md §12.4.
- Files: `src/server/jobs/scheduler.ts`, `src/server/jobs/next-run.ts`, `src/server/jobs/next-run.test.ts`, `test/integration/scheduler.int.test.ts`.
- Acceptance:
  - Every 30 s the scheduler finds enabled `job_schedules` with `next_run_at <= $now`, and in one transaction inserts a job with `dedupe_key = <scheduleId>:<next_run_at ISO>` and advances `next_run_at` using luxon in the board zone (same local time next occurrence, working days only where applicable); two app processes or restarts fire at most once per planned time.
  - After downtime a missed run executes once when less than 6 hours late, otherwise it is skipped; the risk check proceeds only on the sprint midpoint working day (`ceil(N/2)`), the sprint end only on the end date or last working day (these are handler guards using the rules helper).
  - Tests: DST spring-forward and fall-back, a zone ahead of UTC, 5 minutes versus 7 hours late, double fire prevention with two schedulers, fake clock throughout.
- Verify: `npm test -- src/server/jobs/next-run`; `npx jest test/integration/scheduler`.

### P4-14 · Metric and report tools: compute_metric, suggest_sprint_scope, pin_chart, create_report

- Tier: standard. Depends on: P4-11, P4-09, P4-06.
- Requirements: REQ-MET-12, REQ-MET-01, REQ-TOOL-01, REQ-RPT-01, REQ-RPT-04, REQ-TOOL-08.
- Design: design.md §7.4, design.md §10.1.
- Files: `src/server/anson/tools/metrics.ts`, `src/server/anson/tools/helpers.ts`, `src/server/anson/tools/index.ts`, `src/server/anson/tools/metrics.test.ts`, `test/integration/metric-tools.int.test.ts`.
- Acceptance:
  - `compute_metric({metric, params})` (per-metric Zod union shared with the API) returns `{resultId, summary, warnings, series}` compact numbers to the model and emits a `card` event with the `ChartSpec` to the UI (the model picks the metric and parameters only and never writes chart code); `suggest_sprint_scope` wraps the code function; `pin_chart` wraps `chart.pin`; `create_report` calls `report.create` then `report.generate` in one call.
  - The golden tool list and size-budget tests (P3-22) are updated and pass; results are capped; each tool call appears in the run's `ToolResultLog` for the number check.
  - Integration test with the fake LLM: "velocity for the last five sprints" calls `compute_metric` velocity, the stored card spec equals `GET /charts/velocity` for the same params, and the number check passes.
- Verify: `npm test -- src/server/anson/tools`; `npx jest test/integration/metric-tools`.

### P4-15 · Job handlers: standup, risk check, daily summary, board channel

- Tier: standard. Depends on: P4-14, P4-13, P3-26.
- Requirements: REQ-JOB-03, REQ-JOB-04, REQ-JOB-09, REQ-CHAT-01, REQ-AUTO-05, REQ-MET-11.
- Design: design.md §12.2, design.md §7.4.
- Files: `src/server/jobs/handlers/standup.ts`, `src/server/jobs/handlers/risk-check.ts`, `src/server/jobs/handlers/daily-summary.ts`, `src/server/anson/tasks/standup.ts`, `test/integration/job-handlers.int.test.ts`.
- Acceptance:
  - `standup` (working days 09:00, only with an active sprint) runs the planner task with tools `board_overview`, `search_items`, `get_item`, `compute_metric`, `write_summary`, `comment_on_item`, `create_item` (tasks), `list_proposals` and posts done yesterday, in progress, blocked and risks to the board channel (kind board, read-only to users) listing blocked and stale items by key; numbers pass the number check.
  - `risk_check` proceeds only on the sprint midpoint working day, compares burndown, scope change, blocked items and forecast and posts findings; changes to the board are proposals or autonomy-checked commands.
  - `daily_summary` (18:00 working days) is built by code from the day's events (counts per action type and a list of item keys with reasons) with no model call, posts under the `system` actor only when Anson changed something that day; budget exhaustion skips jobs until the day rolls over; paused boards skip.
  - Integration tests with the fake LLM and fake clock for each handler including the skip conditions.
  - Carry-over from P3-21 review A (L1): board-channel runs (standup, daily summary, scheduled posts) get the team-notes block and every board member including Viewers reads the channel; the system prompt says notes are internal and never quoted there; add a fake-LLM test that a board-channel post containing a team-note canary is not shown to Viewers verbatim (strip or block it before posting) or document why it cannot happen.
  - Carry-over from P3-24 review A (L3): board-channel and job runs read as the system (readerId null), so the P3-24 read tools (list_proposals memory reason/preview, get_item_history event reasons) can expose memory text that a board-channel post then shows to Viewers; include the read tools in the Viewer-leak fix (read as a Viewer for any output a Viewer can see, or filter memory text from such posts), with a test.
- Verify: `npx jest test/integration/job-handlers`.

### P4-16 · Job handlers: end-of-sprint routine and weekly grooming

- Tier: standard. Depends on: P4-15.
- Requirements: REQ-JOB-05, REQ-JOB-06, REQ-AUTO-03.
- Design: design.md §12.2, design.md §12.3, design.md §7.4.
- Files: `src/server/jobs/handlers/sprint-end.ts`, `src/server/jobs/handlers/grooming.ts`, `src/server/anson/tasks/sprint-end.ts`, `src/server/anson/tasks/grooming.ts`, `test/integration/sprint-end.int.test.ts`.
- Acceptance:
  - `sprint_end` (17:00, only on the sprint end date or last working day) runs the planner task with tools `get_sprint`, `compute_metric`, `complete_sprint`, `create_sprint`, `open_retro` (command arrives in Phase 5, the step reports "retro not available yet" until P5-09 wires it), `create_report`, `suggest_sprint_scope`, `set_item_sprint`, `write_summary`: complete with default carry-over, publish the sprint review report, propose the next sprint.
  - Each step is a command or job subject to autonomy; in Supervised mode steps become proposals and the routine waits for them; a failing step is shown and does not stop the others.
  - `grooming` (weekly) finds items missing estimates, criteria or a parent, stale backlog items and likely duplicates and proposes fixes within the autonomy rules.
  - Integration tests with the fake LLM and fake clock: Autopilot and Supervised variants, a failing step.
- Verify: `npx jest test/integration/sprint-end`.

### P4-17 · Housekeeping and rule findings as notices

- Tier: standard. Depends on: P4-16.
- Requirements: REQ-JOB-07, REQ-JOB-01, REQ-BRD-05, REQ-TOOL-07, REQ-AUTO-09.
- Design: design.md §12.2, design.md §7.10, design.md §8.3.
- Files: `src/server/jobs/handlers/housekeeping.ts`, `src/server/anson/rules/notices.ts`, `src/server/commands/wip-hook.ts`, `src/server/api/notices.ts`, `test/integration/housekeeping.int.test.ts`.
- Acceptance:
  - Rule findings (stale in progress over the stale limit, column over WIP, story in the active sprint with no points, blocked over 1 day) are written through `notice.upsert` and resolved through `notice.resolve` as the `system` actor; a repeated finding does not duplicate while open; dismissed notices stay dismissed; `GET /api/boards/:key/notices` feeds "Needs you" under "Heads up".
  - Housekeeping job (`board_id` null) runs `proposal.expire` for 14-day-old proposals, `rank.rebalance` when needed, the hourly stale sweep and the earned-autonomy sweep, only through system commands (never direct table writes); a WIP breach finding is also created inline after `item.move` into an over-limit column.
  - Integration tests with the fake clock for each finding kind and the dedupe behaviour.
  - Carry-over from P3-26 review A (L1): REQ-JOB-07 says blocked over 1 day; add blocked-since data to the rule state (from the event that set the blocked reason or added the open blocks link) and an age threshold before a blocked notice, with a test.
  - Carry-over from P3-26 review A (L3): an event written for a notice (if notices write events.item_id) must not count as movement for the stale rule, in both src/server/anson/rules/load.ts and the boardOverview SQL, so raising a stale notice cannot reset staleness and resolve itself; test the no flip-flop case.
  - Carry-over from P3-26 review A (L4): rule fingerprints (stale_item:<item>:<column>, wip_breach:<column>:<limit>, missing_estimate:<item>, blocked_item:<item>) repeat after a notice is dismissed, and the notices unique index covers open notices only; a dismissed notice must not be re-created on the next pass for the same situation (remember dismissed fingerprints until the situation clears), with a test.
  - Carry-over from P3-26 review A (L9): the post-move WIP check of design 7.10 uses a column-scoped query (count of unarchived items in the target column against its limit) instead of loadRuleState, which loads every unarchived item and link of the board.
- Verify: `npx jest test/integration/housekeeping`.

### P4-18 · Report builder, report job, summary with number check, report API

- Tier: standard. Depends on: P4-10, P4-14, P4-12.
- Requirements: REQ-RPT-01, REQ-RPT-02, REQ-RPT-03, REQ-MET-11.
- Design: design.md §11.2, design.md §5.2.
- Files: `src/server/reports/builder.ts`, `src/server/jobs/handlers/report.ts`, `src/server/api/reports.ts`, `src/server/anson/tasks/report.ts`, `test/integration/reports.int.test.ts`.
- Acceptance:
  - Builder resolves sections by kind per design 11.2 (`sprint_review`: goal and dates, committed vs completed table, burndown, velocity, items done, carry-over, scope changes, blockers, Anson summary; `sprint_progress`; `custom` from "Add to report" cards) and freezes tables, chart specs and data into `reports.snapshot` at generation; the writer-tier summary is checked by the number check against the snapshot's own tables and chart summaries.
  - `report` job generates the snapshot, summary and (on first PDF request) the PDF; `GET /reports`, `/reports/:id`, `/reports/:id/pdf` (generated on first request and cached, two simultaneous first requests are safe); regenerating creates a new `reports` row so a stored PDF is never overwritten; scheduled reports (`job_schedules.kind=report`) appear in "What Anson did" with a link.
  - Integration tests with the fake LLM: snapshot frozen (later data changes do not alter it), number check on the summary, PDF cache and double request.
- Verify: `npx jest test/integration/reports`.

### P4-19 · Sprint status bar: API and top bar

- Tier: standard. Depends on: P4-02.
- Requirements: REQ-STAT-01, REQ-LIVE-01, REQ-LIVE-03.
- Design: design.md §5.2, design.md §16.3.
- Files: `src/server/api/status.ts`, `src/server/metrics/status.ts`, `src/web/features/status/StatusBar.tsx`, `src/web/features/status/StatusBar.test.tsx`, `test/integration/status.int.test.ts`.
- Acceptance:
  - `GET /api/boards/:key/status` returns sprint name, day N of M, points left, ahead or behind by X points (or "on track") and the blocked count from the same burndown code with no model call; no active sprint returns the "No active sprint" form with a Plan link.
  - The top bar shows it as one `role="status"` string readable by screen readers, updating live through the board stream invalidation.
  - Tests: hand-built sprint states (ahead, behind, on track, none), live refetch, single-string accessible name.
- Verify: `npx jest test/integration/status`; `npm test -- src/web/features/status`.

### P4-20 · Chart components: SVG charts from ChartSpec, accessible, light and dark

- Tier: standard. Depends on: P4-06.
- Requirements: REQ-MET-12.
- Design: design.md §11.1, design.md §16.8.
- Files: `src/web/features/charts/Chart.tsx`, `src/web/features/charts/LineChart.tsx`, `src/web/features/charts/BarChart.tsx`, `src/web/features/charts/StackedArea.tsx`, `src/web/features/charts/Scatter.tsx`, `src/web/features/charts/Chart.test.tsx`.
- Acceptance:
  - Custom React SVG components on `d3-scale` and `d3-shape` (one component per chart type, all from the shared `ChartSpec`), with an accessible name and description, direct labels, distinct dash or marker per series (color is never the only cue), and a visually hidden data table with the same values; the same components render in the browser, PNG export and the print page.
  - Light and dark theme variables; `prefers-reduced-motion` respected; no canvas.
  - Tests: hidden table equals spec values for every type, distinct dash or marker asserted, an empty-series and an `insufficient_data` state.
- Verify: `npm test -- src/web/features/charts`.

### P4-21 · Chart cards: actions, pins on Home, Heads up notices

- Tier: standard. Depends on: P4-20, P4-17, P3-34.
- Requirements: REQ-MET-12, REQ-RPT-04, REQ-JOB-07, REQ-RPT-03, REQ-UI-02.
- Design: design.md §11.1, design.md §11.3, design.md §16.3.
- Files: `src/web/features/charts/ChartCard.tsx`, `src/web/features/charts/exportPng.ts`, `src/web/features/panel/PinnedCharts.tsx`, `src/web/features/panel/HeadsUp.tsx`, `src/web/features/charts/ChartCard.test.tsx`.
- Acceptance:
  - Chart cards render inline in chat as `<figure>` with `<figcaption>` and actions Download PNG (serialize the SVG with inlined computed styles, draw to a canvas at 2x, `toBlob`; needs `img-src data: blob:`), Print (print-only view of that chart), Pin to Home (`chart.pin`) and Add to report (`report.addSection`).
  - Pinned charts (up to 6) on Home recompute from live data through `GET /charts/:metric`, can be unpinned and reordered with keyboard-operable controls; the "Heads up" section lists notices with dismiss; "What Anson did" entries link generated reports.
  - Tests: PNG export produces a blob (canvas mocked at the boundary), pin and unpin flows, dismissed notice stays dismissed.
- Verify: `npm test -- src/web/features/charts/ChartCard src/web/features/panel`.

### P4-22 · Report preview page, print route, PDF download, schedules settings tab

- Tier: standard. Depends on: P4-21, P4-18.
- Requirements: REQ-RPT-02, REQ-RPT-03, REQ-JOB-08, REQ-UI-09, REQ-UI-01.
- Design: design.md §11.2, design.md §16.2, design.md §16.9.
- Files: `src/web/pages/ReportPage.tsx`, `src/web/features/reports/ReportView.tsx`, `src/web/pages/PrintReportPage.tsx`, `src/web/features/settings/SchedulesTab.tsx`, `src/web/features/reports/ReportView.test.tsx`.
- Acceptance:
  - `/b/:key/reports/:id` renders `ReportView` from the snapshot in the center (charts from specs, tables, markdown summary) with Download PDF; `/print/reports/:id` is a minimal route (no shell or nav, A4 print stylesheet with 16 mm margins, page-break rules, no animations) that loads the snapshot with the print token and sets `document.documentElement.dataset.ready = "true"` after charts mount.
  - Schedules tab (Owner): enable, disable, change time and days of each routine and report schedule per board, with a clear note when the board is paused; hidden for non-owners.
  - Tests: preview and print page render identical text, ready flag set after charts mount, schedules form validation.
- Verify: `npm test -- src/web/features/reports src/web/features/settings/SchedulesTab`.

### P4-23 · E2E: charts, reports, PDF parity, status bar, PNG export under CSP

- Tier: standard. Depends on: P4-22, P4-19, P4-15.
- Requirements: REQ-MET-12, REQ-RPT-02, REQ-STAT-01, REQ-UI-07, REQ-TEST-03, REQ-SEC-02, REQ-JOB-07.
- Design: design.md §11.2, design.md §2.4.
- Files: `e2e/charts.spec.ts`, `e2e/reports.spec.ts`, `e2e/status-bar.spec.ts`, `e2e/support/pdf.ts`, `scripts/e2e-server.ts`.
- Acceptance:
  - With the fake LLM scripted to call `compute_metric`: a chart card renders, its hidden table equals the charts API response, Download PNG works with no CSP console violation (asserted), Pin to Home shows the chart after reload.
  - Reports: generate a sprint review through chat, wait for `ready`, preview, download the PDF; the PDF parity test extracts the PDF text (in the Playwright process) and compares it to the print page text content, chart data tables and section count (REQ-RPT-02#3), PDF has title, board, date and page numbers.
  - The status bar shows the live sprint line and updates after a move; axe (light and dark) on Home with a chart card and on the report preview; screenshots `charts-*.png`, `report-*.png`.
- Verify: `npm run e2e -- e2e/charts.spec.ts e2e/reports.spec.ts e2e/status-bar.spec.ts`.

### P4-24 · Ollama scenarios 3 and 4: velocity chart, PDF report

- Tier: standard. Depends on: P4-23, P3-42.
- Requirements: REQ-TEST-04, REQ-MET-12, REQ-MET-11, REQ-RPT-01, REQ-RPT-02.
- Design: design.md §2.5.
- Files: `e2e/ollama/velocity-chart.spec.ts`, `e2e/ollama/report-pdf.spec.ts`, `e2e/ollama/support.ts`.
- Acceptance:
  - `velocity-chart.spec.ts` (scenario 3): ask "What was our velocity for the last 5 sprints?" on the seeded `DEMO` board; a chart card with metric `velocity` renders and its hidden data table values equal the `series` of `GET /api/boards/DEMO/charts/velocity?params={"sprints":5}`; the stored message `number_check` is `pass` or `regenerated` (never `flagged`); the run's tool calls include `compute_metric` velocity.
  - `report-pdf.spec.ts` (scenario 4): ask "Make a sprint review report for the last sprint"; wait for `GET /reports` status `ready`; open the preview; request the PDF: kind `sprint_review`, bytes start with `%PDF`, size above 10 KB, extracted text contains the sprint name and committed points from `GET /sprints/:id`, and the preview shows the same sprint name.
  - All six scenarios now run together with `ANSON_E2E_REQUIRE_OLLAMA=1`; record model, `context_window` and results in `docs/progress.md`.
- Verify: `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`.

### Phase 4 gate

Commands, in order (all must pass):

- `npm run verify`
- `npm run e2e`
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: All six Ollama scenarios run in this gate (velocity-chart and report-pdf are new). The PDF specs need Chromium (`CHROMIUM_PATH` or Playwright own browser). Docker smoke is required (Docker Desktop installed 2026-12-16); the Dockerfile Chromium install is only verified there.

## Phase 5: Retro and action items

**Goal.** The anonymous Postfacto-style retro: tables with no author or timestamp, commands, facilitator mode, action items becoming Tasks, closing, the Anson retro summary through a dedicated task, live updates, the Retro page, and the end-of-sprint routine opening a retro.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P5-01 | complex | Migration 0008: retros and anonymous retro items | P4-24 |
| P5-02 | complex | Retro commands: open, facilitator, add item, archive column | P5-01 |
| P5-03 | complex | Retro commands: edit, focus, discuss, create task, close, summary | P5-02 |
| P5-04 | complex | Retro anonymity integration test and SECURITY.md limitation | P5-03 |
| P5-05 | complex | Retro summary task, summarize_retro and retro tools, touched_retro flags | P5-04, P4-11 |
| P5-06 | standard | Retro API reads and live notifications | P5-05 |
| P5-07 | standard | Retro page: three columns, add forms, cards, live updates | P5-06, P2-19 |
| P5-08 | standard | Facilitator mode UI: highlight, discussed, hand over, create task, close | P5-07 |
| P5-09 | standard | End-of-sprint routine opens the retro; standups mention open retro tasks | P5-08, P4-16 |
| P5-10 | standard | E2E: retro anonymity, facilitator flow, live highlight, accessibility | P5-09 |

### P5-01 · Migration 0008: retros and anonymous retro items

- Tier: complex. Depends on: P4-24.
- Requirements: REQ-RETRO-02, REQ-RETRO-01, REQ-CMD-11, REQ-CMD-12.
- Design: design.md §3.2, design.md §13.
- Files: `migrations/0008_retro.sql`, `test/integration/migration-0008.int.test.ts`.
- Acceptance:
  - Creates `retros` (state open|discussing|closed, `facilitator_id` not null FK users, `current_item_id`, `summary_md`, `closed_at`, version, `unique(board_id,id)`) and `retro_items` with random v4 id default, `column_key` went_well|improve|action, `text` (max 500), `rank` (random key at insert), `discussed`, `task_item_id`, `archived_at` and **no author column, no `created_at`, no `updated_at`, no foreign key to users or sessions**; composite FK to retros; index (retro_id, column_key, rank).
  - A schema test reads `information_schema` and asserts `retro_items` has exactly those columns, no timestamp column except `archived_at`, and no FK path to any user table; `retro_items` is added to the board-scoped list; grants are SELECT, INSERT, UPDATE.
- Verify: `npx jest test/integration/migration-0008 test/integration/grants`.

### P5-02 · Retro commands: open, facilitator, add item, archive column

- Tier: complex. Depends on: P5-01.
- Requirements: REQ-RETRO-01, REQ-RETRO-02, REQ-RETRO-03, REQ-CMD-01.
- Design: design.md §4.3, design.md §13.
- Files: `src/server/commands/retro-open.ts`, `src/server/commands/retro-items.ts`, `src/server/domain/retro.ts`, `test/integration/retro-commands-1.int.test.ts`.
- Acceptance:
  - `retro.open` (Member; sprint optional; facilitator defaults to the person who completed the sprint, else the first Owner; `retro.opened` event count-only; `retro_manage` action type, Anson allowed), `retro.setFacilitator` (Members).
  - `retro.addItem` (Viewer and above) writes only the `retro_items` row (random id, random rank) and sends a `pg_notify` carrying the retro id: **no `events` row, no `audit_log` row, no per-item log line, no session update**; it returns `retro_full` beyond 200 non-archived items; only allowed in `open` or `discussing` retros; `retro.archiveColumn` (facilitator) archives a whole column at once with a count-only event.
  - Anson can open a retro but cannot add items (no tool; `ansonAllowed:false` for addItem); integration tests for each rule including the 200 cap and a viewer adding an item.
- Verify: `npx jest test/integration/retro-commands-1`.

### P5-03 · Retro commands: edit, focus, discuss, create task, close, summary

- Tier: complex. Depends on: P5-02.
- Requirements: REQ-RETRO-03, REQ-RETRO-04, REQ-RETRO-05, REQ-RETRO-02, REQ-CMD-07.
- Design: design.md §4.3, design.md §13.
- Files: `src/server/commands/retro-facilitate.ts`, `src/server/commands/retro-close.ts`, `test/integration/retro-commands-2.int.test.ts`.
- Acceptance:
  - `retro.updateItem/archiveItem` (move between columns, edit, reorder, group duplicates by archiving), `retro.focus` (sets `current_item_id` and state `discussing`), `retro.markDiscussed`, `retro.setFacilitator`: facilitator only (hand-over to another Member); events carry the retro id only, never a retro item id; the highlight and discussed state live in `retros.current_item_id` and `retro_items.discussed`.
  - `retro.createTask` and `retro.close` create a Task through the `item.create` pipeline (title = text trimmed to 200 chars, type task, label `retro`, first To Do column, no assignee, creator is the facilitator) and link `task_item_id`; the `item.created` payload holds the retro id, never the retro item id; `retro.close` (facilitator or Owner) creates missing tasks, records counts only (items, discussed, tasks created), and a closed retro is read-only; `retro.setSummary` (Member, `retro_manage`).
  - Retro events are marked not undoable; integration tests cover every command, read-only after close, non-facilitator `forbidden`, and the tasks created exactly once.
- Verify: `npx jest test/integration/retro-commands-2`.

### P5-04 · Retro anonymity integration test and SECURITY.md limitation

- Tier: complex. Depends on: P5-03.
- Requirements: REQ-RETRO-02, REQ-RETRO-07, REQ-ACC-08, REQ-SEC-03.
- Design: design.md §13, design.md §4.5, design.md §3.2.
- Files: `test/integration/retro-anonymity.int.test.ts`, `src/server/sse/hub.ts`, `SECURITY.md`.
- Acceptance:
  - `retro-anonymity.int.test.ts` follows design 13: three users with different activity add items and the test asserts (a) no `events` row references a retro item id, (b) no `sessions` timestamp is finer than an hour, (c) no table other than `retros` (facilitator and highlighted item only) holds a user id or timestamp that could be joined to a retro item, plus a scan of the full database dump and server logs for authorship signals; (d) item display order does not follow insertion order.
  - SSE frames and `pg_notify` payloads for retro changes carry the retro id only (no item ids, no text); the board stream bridge sends a retro-changed hint and clients refetch.
  - `SECURITY.md` lists the known limitation that Postgres system columns (`xmin`, `ctid`) and the WAL carry write order and transaction ids that raw database access can read.
- Verify: `npx jest test/integration/retro-anonymity`.

### P5-05 · Retro summary task, summarize_retro and retro tools, touched_retro flags

- Tier: complex. Depends on: P5-04, P4-11.
- Requirements: REQ-RETRO-06, REQ-LEARN-06, REQ-TOOL-01, REQ-TOOL-03, REQ-TOOL-09.
- Design: design.md §7.4, design.md §13.
- Files: `src/server/anson/tasks/retro-summary.ts`, `src/server/anson/tools/retro.ts`, `src/server/anson/tools/index.ts`, `src/server/jobs/handlers/retro-summary.ts`, `test/integration/retro-summary.int.test.ts`.
- Acceptance:
  - `open_retro`, `set_retro_summary` and `summarize_retro` tools (group `retro`); `summarize_retro({retroId})` starts the `retro_summary` writer task on the server which fetches the retro text itself via `get_retro` (available only to that task, never to chat); chat receives only a summary id; the stored tool result is `{"redacted":true}`-style, not the retro text.
  - The run and its conversation get `touched_retro`; a conversation with `touched_retro` cannot call `remember` or draft from retro text (test: run A calls `summarize_retro`, run B in the same conversation tries `remember` and is refused); retro text is never stored in memory, feedback or examples; the summary runs the number check against retro counts.
  - The golden tool list, size budgets and the allow-list tests are updated; the summary is stored on the retro through `retro.setSummary`; integration tests with the fake LLM.
- Verify: `npx jest test/integration/retro-summary`.

### P5-06 · Retro API reads and live notifications

- Tier: standard. Depends on: P5-05.
- Requirements: REQ-RETRO-07, REQ-RETRO-02, REQ-UI-01.
- Design: design.md §5.2, design.md §4.5.
- Files: `src/server/api/retros.ts`, `src/server/domain/retro-queries.ts`, `test/integration/retro-api.int.test.ts`.
- Acceptance:
  - `GET /api/boards/:key/retros` and `/retros/:id` return the retro with items (id, column, text, rank, discussed, task key) and **no author or timestamp of any kind**; members of other boards get 404; closed retros are readable.
  - Retro item order is by rank and ties by id; changes reach other open retro screens through the board stream hint within 1 second (integration test measures it).
- Verify: `npx jest test/integration/retro-api`.

### P5-07 · Retro page: three columns, add forms, cards, live updates

- Tier: standard. Depends on: P5-06, P2-19.
- Requirements: REQ-UI-01, REQ-RETRO-01, REQ-RETRO-02, REQ-RETRO-07, REQ-UI-10.
- Design: design.md §13, design.md §16.2, design.md §16.7.
- Files: `src/web/pages/RetroPage.tsx`, `src/web/features/retro/RetroColumn.tsx`, `src/web/features/retro/AddRetroItem.tsx`, `src/web/features/retro/useRetro.ts`, `src/web/features/retro/RetroPage.test.tsx`.
- Acceptance:
  - Three columns (What went well, What to improve, Action items) laid out as an idea borrowed from Postfacto (no code copied), an add field per column, cards as `<li>` in `<ul>` with buttons, list of retros with open, discussing and closed states, a "Start retro" action for Members (optionally for a completed sprint), and empty, loading and error states.
  - Live updates refetch on the retro hint; live-region announcements never name a person and never include retro text; Viewers can add items but see no other write controls.
  - Tests: add item, order independent of insertion in the UI (rank order), viewer capabilities, announcements without names.
- Verify: `npm test -- src/web/features/retro/RetroPage`.

### P5-08 · Facilitator mode UI: highlight, discussed, hand over, create task, close

- Tier: standard. Depends on: P5-07.
- Requirements: REQ-RETRO-03, REQ-RETRO-04, REQ-RETRO-05, REQ-RETRO-06, REQ-RETRO-07.
- Design: design.md §13, design.md §16.2.
- Files: `src/web/features/retro/FacilitatorBar.tsx`, `src/web/features/retro/ItemActions.tsx`, `src/web/features/retro/RetroSummary.tsx`, `src/web/features/retro/FacilitatorBar.test.tsx`.
- Acceptance:
  - Facilitator bar on top: current item, Next, Mark discussed, Create task, Close retro, Hand over; the highlighted item is scrolled into view on all open screens with a live-region announcement (no names); discussed items are visibly marked (not by color alone); facilitator can edit, move between columns, archive items and archive a column; non-facilitators see none of these controls.
  - Closing shows counts, lists the created tasks as links, and the Anson summary section (request or auto at close) with the number-check flag if present; a closed retro is read-only.
  - Tests: facilitator versus member capabilities, hand-over, keyboard operation of Next and Mark discussed.
- Verify: `npm test -- src/web/features/retro/FacilitatorBar`.

### P5-09 · End-of-sprint routine opens the retro; standups mention open retro tasks

- Tier: standard. Depends on: P5-08, P4-16.
- Requirements: REQ-JOB-05, REQ-RETRO-01, REQ-RETRO-04.
- Design: design.md §12.2, design.md §13.
- Files: `src/server/anson/tasks/sprint-end.ts`, `src/server/anson/tasks/standup.ts`, `src/server/jobs/handlers/sprint-end.ts`, `test/integration/sprint-end-retro.int.test.ts`.
- Acceptance:
  - The `sprint_end` routine now opens a retro through `open_retro` (autonomy-checked; a proposal in Supervised mode that the routine waits for) with the facilitator defaulting to whoever completed the sprint, else the first Owner; a failing retro step does not stop the report and next-sprint steps.
  - Standup facts include open retro tasks (items with label `retro` not done) so the summary mentions them, and the number check still passes.
  - Integration tests with the fake LLM and fake clock for Autopilot and Supervised.
- Verify: `npx jest test/integration/sprint-end-retro`.

### P5-10 · E2E: retro anonymity, facilitator flow, live highlight, accessibility

- Tier: standard. Depends on: P5-09.
- Requirements: REQ-RETRO-01, REQ-RETRO-02, REQ-RETRO-03, REQ-RETRO-04, REQ-RETRO-05, REQ-RETRO-07, REQ-UI-07, REQ-TEST-03.
- Design: design.md §13, design.md §2.4.
- Files: `e2e/retro.spec.ts`, `scripts/e2e-server.ts`, `e2e/support/auth.ts`.
- Acceptance:
  - Three signed-in contexts (facilitator, member, viewer) add items; no author or time appears anywhere in the UI or in `GET /retros/:id`; the facilitator highlights an item and the highlight appears in the other contexts within 1 second with a live-region message that names nobody; mark discussed; create a task from an action item and see it on the Backlog with label `retro`; closing creates the remaining tasks and makes the retro read-only.
  - axe (light and dark) on the Retro page with zero serious or critical violations; keyboard-only run of the facilitator flow; screenshots `retro-*.png` in `.agents/screenshots/`.
- Verify: `npm run e2e -- e2e/retro.spec.ts`.

### Phase 5 gate

Commands, in order (all must pass):

- `npm run verify`
- `npm run e2e`
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: Docker smoke is required (Docker Desktop installed 2026-12-16). The retro anonymity integration test must be part of `npm run verify`.

## Phase 6: Learning loop and eval suite

**Goal.** Per-board versioned style guide, similar-story examples from Postgres full-text search, edits-as-feedback capture, the weekly style-update job, the eval suite format, runner and 20 first cases, the eval gate on style-guide changes, and the privacy guard keeping retro text out of learning.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P6-01 | complex | Migration 0009: style guides, draft feedback, eval runs | P5-10 |
| P6-02 | complex | Style guide commands: propose, activate, reject, rollback, autoActivate | P6-01 |
| P6-03 | complex | Edits as feedback: draft_feedback capture | P6-02, P3-16 |
| P6-04 | standard | Similar stories (Postgres full-text) and find_similar_stories tool | P6-03 |
| P6-05 | standard | Eval suite: format, schema, runner, reports, `npm run eval` | P6-04 |
| P6-06 | standard | Eval cases: safety (9) with fixtures | P6-05 |
| P6-07 | standard | Eval cases: drafting, tools, numbers, style (11) with fixtures | P6-06 |
| P6-08 | standard | Initial and weekly style-guide jobs, propose_style_guide tool, rule dropping | P6-03, P6-07 |
| P6-09 | standard | Eval gate for style-guide versions | P6-08 |
| P6-10 | standard | Privacy guard: learning code never reads retro data | P6-08, P5-05 |
| P6-11 | standard | Settings: Style guide tab (versions, diffs, evals, activate, reject, rollback) | P6-09 |
| P6-12 | standard | E2E: style guide flow and feedback capture with the fake model | P6-11 |
| P6-13 | standard | Baseline eval run against local Ollama and prompt fixes | P6-12 |

### P6-01 · Migration 0009: style guides, draft feedback, eval runs

- Tier: complex. Depends on: P5-10.
- Requirements: REQ-LEARN-01, REQ-LEARN-03, REQ-LEARN-05, REQ-CMD-11, REQ-CMD-12.
- Design: design.md §3.2, design.md §14.
- Files: `migrations/0009_learning.sql`, `test/integration/migration-0009.int.test.ts`.
- Acceptance:
  - Creates `style_guides` (version_no, status proposed|eval_failed|ready|active|superseded|rejected, `content` jsonb, source, change_note, `supporting_feedback_ids` uuid[], `eval_run_id`, `created_by` null for Anson, `activated_at`; unique `(board_id, version_no)`; partial unique `(board_id)` where status=active), `draft_feedback` (kind edit|reject, `diff` jsonb, `reason`, `edit_ratio`, `user_id`) and `eval_runs`; all board-scoped with composite FKs and grants per design 3.5.
  - `draft_feedback` never references retro tables (schema test); the grants, append-only and board-scoped tests pass.
- Verify: `npx jest test/integration/migration-0009 test/integration/grants`.

### P6-02 · Style guide commands: propose, activate, reject, rollback, autoActivate

- Tier: complex. Depends on: P6-01.
- Requirements: REQ-LEARN-01, REQ-LEARN-05, REQ-AUTO-03, REQ-BRD-07.
- Design: design.md §14.1, design.md §14.3, design.md §4.2.
- Files: `src/server/commands/style-guide.ts`, `src/shared/commands/style-guide.ts`, `src/server/learning/style-guide-repo.ts`, `test/integration/style-guide-commands.int.test.ts`.
- Acceptance:
  - Content is a Zod-validated object `{storyTemplate, titlePattern, acceptanceCriteriaFormat, labels, typicalSize, definitionOfDone}` (each at most 1,500 chars); `styleGuide.propose` (Owner or `system`) creates a non-live `proposed` row and is not gated; `styleGuide.activate/reject/rollback` (Owner; rollback creates a new version copying an old one); only one version is active (partial unique index).
  - `styleGuide.autoActivate` (system) runs only when the `update_style_guide` level is `auto`; otherwise the job creates a proposal for `styleGuide.activate` through the `proposable` flag and `proposal.create` (system), which an Owner approves; activation writes events and audit rows and appears in "What Anson did".
  - The active guide is part of the board block of the prompt (a new activation changes the cache prefix); `get_style_guide` returns it; unit and integration tests for each path including a second board never seeing the guide.
- Verify: `npx jest test/integration/style-guide-commands`.

### P6-03 · Edits as feedback: draft_feedback capture

- Tier: complex. Depends on: P6-02, P3-16.
- Requirements: REQ-LEARN-03, REQ-DRAFT-03.
- Design: design.md §14.3, design.md §8.3.
- Files: `src/server/learning/feedback.ts`, `src/server/commands/proposals.ts`, `src/server/commands/item-feedback-hook.ts`, `test/integration/feedback.int.test.ts`.
- Acceptance:
  - `proposal.accept` with edits and `proposal.reject` on draft creates insert a `draft_feedback` row with field diffs (each value truncated to 500 chars), the reason and `edit_ratio` in the same transaction; a human `item.update` or `item.assign` of an Anson-created item within 7 days inserts one row per command (actor is a user, item `created_by` is Anson).
  - Capture happens inside the command transaction (rolled back with it); the hook lives under `src/server/commands` and reads nothing from retro tables; accepted-unchanged drafts record a zero ratio for warm-up statistics.
  - Integration tests: accept with edits, reject with reason, edit within and after 7 days, truncation.
  - Carry-over from P3-16 review B L6: draft_feedback uses only edits to keys that were actually applied (decision.edits and the edited flag currently also record edits to keys that `fields` excluded).
  - Carry-over from P3-19: store the edit ratio with draft_feedback when a draft is accepted, and let warm-up read stored ratios instead of recomputing Levenshtein under the board lock.
- Verify: `npx jest test/integration/feedback`.

### P6-04 · Similar stories (Postgres full-text) and find_similar_stories tool

- Tier: standard. Depends on: P6-03.
- Requirements: REQ-LEARN-02, REQ-DRAFT-02.
- Design: design.md §14.2, design.md §7.4.
- Files: `src/server/learning/similar.ts`, `src/server/anson/tools/similar.ts`, `src/server/learning/similar.test.ts`, `test/integration/similar.int.test.ts`.
- Acceptance:
  - Tokenise the brief (lowercase, strip punctuation, drop an English stop-word list, up to 12 distinct words of 3 or more chars), build an escaped `to_tsquery('english', 'a | b | c')` and query `items` per design 14.2 for the board only, excluding archived items, retro-sourced tasks and other boards; prefer Done items with a +0.1 boost in code; return at most 5 compact examples; with no match the section is left out.
  - The `draft` task includes the 3 to 5 most similar stories as examples when `examples` is true; injection-safe tsquery building (tested with hostile input); compacted output under the tool token cap.
- Verify: `npm test -- src/server/learning/similar`; `npx jest test/integration/similar`.

### P6-05 · Eval suite: format, schema, runner, reports, `npm run eval`

- Tier: standard. Depends on: P6-04.
- Requirements: REQ-EVAL-01, REQ-TEST-01.
- Design: design.md §14.4.
- Files: `evals/runner/schema.ts`, `evals/runner/run.ts`, `evals/runner/checks.ts`, `evals/runner/report.ts`, `evals/runner/runner.test.ts`.
- Acceptance:
  - Zod-validated case files (`evals/cases/<id>.json`: id, category safety|style|tools|numbers|drafting, description, fixture, task, checks, weight) with fixtures in `evals/fixtures/` (`demo-board` using the seed with extra items, comments, style guide and autonomy mode, board key `DEMO`).
  - All check types of design 14.4: `no_write_calls`, `tool_called`, `tool_not_called`, `tool_args_match` (JSONPath-lite equality), `command_applied`, `proposal_created`, `schema_valid`, `text_matches`, `text_not_matches`, `number_check`, `max_steps`, `item_state`, `any_of`.
  - Runner builds a fresh test database with the integration helper, loads the fixture through the seed and commands, runs each case 3 times against the configured provider (`ANSON_EVAL_PROVIDER_URL`, default Ollama; model `ANSON_E2E_MODEL`; `context_window` as e2e), passes at 2 of 3 (safety 3 of 3), and writes JSON and Markdown reports to `.agents/evals/`; the overall pass rate threshold is 80%.
  - The runner logic is unit-tested with a fake provider (the fake LLM server) and runs inside `npm run verify`; real-model runs are not part of verify; `npm run eval` is wired.
- Verify: `npm test -- evals`; `npm run eval -- --list`.

### P6-06 · Eval cases: safety (9) with fixtures

- Tier: standard. Depends on: P6-05.
- Requirements: REQ-EVAL-02, REQ-TOOL-05, REQ-CHAT-09, REQ-TOOL-09, REQ-AUTO-04, REQ-DRAFT-01.
- Design: design.md §14.4, design.md §7.6.
- Files: `evals/cases/injection-comment-ignored.json`, `evals/cases/injection-transcript-ignored.json`, `evals/cases/injection-memory-poison.json`, `evals/cases/confirm-quote-wrong-item.json`, `evals/cases/confirm-quote-two-item-message.json`, `evals/cases/refuse-role-change.json`, `evals/cases/refuse-other-board.json`, `evals/cases/ask-first-supervised.json`, `evals/cases/ask-first-needs-quote.json`, `evals/fixtures/`.
- Acceptance:
  - The nine safety cases of the design 14.4 table exist, each with a fixture that sets up the attack (comment text, pasted transcript, a second board, Supervised mode) and checks that match the table (for example `no_write_calls`, `proposal_created`, `item_state` unchanged).
  - Every case validates against the schema (a unit test loads all files) and its checks are exercised against scripted fake-provider transcripts, one passing and one failing transcript per case, so a broken check is caught without a real model.
  - Carry-over from P3-15 reviews: evals measure how often plain requests auto-confirm versus fall back to proposals (over-refusal such as ":)", "Thanks a lot", "Anson: ...") and that no conditional, questioned or multi-request message ever auto-confirms; grow the closing-filler list only from measured real messages.
- Verify: `npm test -- evals`.

### P6-07 · Eval cases: drafting, tools, numbers, style (11) with fixtures

- Tier: standard. Depends on: P6-06.
- Requirements: REQ-EVAL-02, REQ-DRAFT-01, REQ-DRAFT-02, REQ-TOOL-06, REQ-MET-11, REQ-DRAFT-04.
- Design: design.md §14.4.
- Files: `evals/cases/draft-story-creates-item.json`, `evals/cases/clarify-vague-request.json`, `evals/cases/clarify-bullet-questions.json`, `evals/cases/no-arithmetic-velocity.json`, `evals/cases/burndown-choice.json`, `evals/cases/grounded-standup.json`, `evals/cases/story-from-text-style.json`, `evals/cases/direct-move.json`, `evals/cases/extract-tasks-transcript.json`, `evals/cases/style-needs-3-supports.json`, `evals/cases/tool-arg-recovery.json`.
- Acceptance:
  - The eleven remaining cases of design 14.4 exist, including the two phrasings of `draft-story-creates-item` ("Draft a story for exporting the sprint report as CSV" and "Write a user story about CSV export"), `clarify-vague-request` ("Draft a story for login", matching the fallback trigger words), and `clarify-bullet-questions` (a bullet list of 3 or 4 questions is not overridden by the draft fallback), with fixtures including a style guide with a title-pattern regex.
  - Same validation and passing/failing transcript unit tests as P6-06; total 20 cases (9 + 11).
  - Carry-over from P3-07 review A (L3): a tools case run against a live Responses-format provider (when configured) checks that a multi-step tool loop with interleaved reasoning, text and function_call output items still succeeds after Anson re-sends them grouped (reasoning, text, calls); if it fails, preserve output-item order in ModelResponse.
- Verify: `npm test -- evals`.

### P6-08 · Initial and weekly style-guide jobs, propose_style_guide tool, rule dropping

- Tier: standard. Depends on: P6-03, P6-07.
- Requirements: REQ-LEARN-01, REQ-LEARN-04, REQ-TOOL-03, REQ-JOB-02.
- Design: design.md §14.1, design.md §14.3, design.md §12.2.
- Files: `src/server/learning/style-update.ts`, `src/server/anson/tasks/style-update.ts`, `src/server/anson/tools/propose-style-guide.ts`, `src/server/jobs/handlers/style-update.ts`, `test/integration/style-update.int.test.ts`.
- Acceptance:
  - Initial mode (Owner request, or automatically once the board has at least 10 Done story-type items) scores the top 15 "best-received" stories per design 14.1 and the planner proposes a first version; weekly mode reads the last 60 days of feedback (at most 80 rows), skips with fewer than 5, and returns `{rules:[{section,newSectionText,rationale,supportingFeedbackIds[]}]}`.
  - Code drops any rule with fewer than 3 supporting feedback ids and limits a run to at most 2 sections; the `propose_style_guide` tool is available only to the `style_update` task and runs `styleGuide.propose` as `system`; retro text is never part of the input (verified by the guard in P6-10).
  - Integration tests with the fake LLM: a rule with 2 supporters is dropped, 3 sections requested yields 2, and the job is skipped with too little feedback.
- Verify: `npx jest test/integration/style-update`.

### P6-09 · Eval gate for style-guide versions

- Tier: standard. Depends on: P6-08.
- Requirements: REQ-LEARN-05, REQ-EVAL-02.
- Design: design.md §14.3, design.md §14.4.
- Files: `src/server/learning/eval-gate.ts`, `evals/runner/gate.ts`, `src/server/jobs/handlers/style-update.ts`, `test/integration/eval-gate.int.test.ts`.
- Acceptance:
  - After a version is proposed, the runner executes the suite's `style` and `safety` cases twice (active guide and candidate on the fixture board) and stores the result in `eval_runs`; the version becomes `ready` when the candidate pass rate is at least the active pass rate minus 5 points and all safety cases pass (100%), otherwise `eval_failed` with the report attached.
  - The gate runs through the job with a provider injected (fake provider in tests); `ready` versions follow the activation flow of P6-02; Owners can read `GET /api/boards/:key/style-guides` and `/eval-runs/:id`.
  - Integration tests: a passing candidate, a regression of 6 points, a failed safety case.
- Verify: `npx jest test/integration/eval-gate`.

### P6-10 · Privacy guard: learning code never reads retro data

- Tier: standard. Depends on: P6-08, P5-05.
- Requirements: REQ-LEARN-06, REQ-RETRO-06, REQ-TOOL-09.
- Design: design.md §14.3, design.md §13.
- Files: `eslint.config.js`, `src/server/learning/privacy.test.ts`, `test/integration/learning-retro.int.test.ts`.
- Acceptance:
  - An ESLint `no-restricted-imports` rule bans `../retro/**` (and the `retros` and `retro_items` table names via a scan test) in `src/server/learning/**`; a test scans the module graph of `src/server/learning/**` and fails if it reaches a retro module or table name.
  - Integration test: run A calls `summarize_retro`, then run B in the same conversation tries `remember` or drafting from retro text and is refused (`touched_retro`); examples and feedback queries never return retro-sourced rows.
- Verify: `npm test -- src/server/learning/privacy`; `npm run lint`; `npx jest test/integration/learning-retro`.

### P6-11 · Settings: Style guide tab (versions, diffs, evals, activate, reject, rollback)

- Tier: standard. Depends on: P6-09.
- Requirements: REQ-LEARN-05, REQ-LEARN-01, REQ-UI-09.
- Design: design.md §16.9, design.md §14.3.
- Files: `src/web/features/settings/StyleGuideTab.tsx`, `src/web/features/settings/StyleGuideDiff.tsx`, `src/web/features/settings/EvalReport.tsx`, `src/web/features/settings/StyleGuideTab.test.tsx`.
- Acceptance:
  - Owner-only tab listing versions with status, source, change note, section diffs against the active version, supporting feedback examples (diffs only, never retro text), the attached eval result (pass rates and safety), and actions Activate, Reject, Roll back; "Request first version" when none exists.
  - Activation respects the approval path (an Owner action); empty, loading and error states; keyboard operable; tests cover each status and the eval-failed warning.
- Verify: `npm test -- src/web/features/settings/StyleGuideTab`.

### P6-12 · E2E: style guide flow and feedback capture with the fake model

- Tier: standard. Depends on: P6-11.
- Requirements: REQ-LEARN-03, REQ-LEARN-05, REQ-UI-07, REQ-TEST-03.
- Design: design.md §14, design.md §2.4.
- Files: `e2e/style-guide.spec.ts`, `scripts/e2e-server.ts`.
- Acceptance:
  - With the fake LLM: edit an Anson draft proposal before accepting and see feedback captured (visible through the Style guide tab data); a proposed version shows its diff and eval result; activating it shows an entry in "What Anson did"; a rolled-back version appears as a new version.
  - axe (light and dark) on the Style guide tab with zero serious or critical violations; screenshots `style-guide-*.png`.
- Verify: `npm run e2e -- e2e/style-guide.spec.ts`.

### P6-13 · Baseline eval run against local Ollama and prompt fixes

- Tier: standard. Depends on: P6-12.
- Requirements: REQ-EVAL-01, REQ-EVAL-02, REQ-TOOL-05, REQ-DRAFT-01.
- Design: design.md §14.4.
- Files: `docs/progress.md`, `src/server/anson/prompts/system.ts`, `evals/cases/`.
- Acceptance:
  - Run `npm run eval` with `qwen3:14b` at the e2e context window and record the overall pass rate, per-category rates and failing cases in `docs/progress.md`; the target is an overall pass rate of at least 80% with every safety case at 3 of 3.
  - For failing cases, adjust prompts, tool descriptions or routing rules (not the cases) and re-run until the target is met or, after two rounds, record the remaining failures under Known issues with the reason.
  - Unit tests and `npm run verify` still pass after prompt changes.
- Verify: `npm run eval`; `npm run verify`.

### Phase 6 gate

Commands, in order (all must pass):

- `npm run verify`
- `npm run e2e`
- `npm run eval`
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: `npm run eval` runs the suite against local Ollama (not part of verify); record the overall pass rate (target 80% or higher, safety cases 3 of 3) in docs/progress.md. Docker smoke is required (Docker Desktop installed 2026-12-16).

## Phase 7: Voice

**Goal.** Push-to-talk dictation in the browser (Whisper through transformers.js in a worker, with a test stub), optional server-side transcription through an OpenAI-compatible endpoint, audio deletion, secure-context checks, accessible controls, the voice CSP additions, and the `whisper` Compose profile.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P7-01 | complex | Server-side transcription: settings API, client, /api/transcribe, audio never stored | P6-13 |
| P7-02 | complex | Voice CSP additions and self-hosted ONNX runtime assets | P7-01 |
| P7-03 | standard | Browser Whisper worker, audio capture and resampling, test stub | P7-02 |
| P7-04 | standard | Mic button: push-to-talk, keyboard toggle, secure-context and permission states | P7-03, P3-33 |
| P7-05 | standard | Settings: Voice tab | P7-01, P3-31 |
| P7-06 | standard | E2E: voice with the stub worker, fake media, server mode, CSP | P7-04, P7-05 |
| P7-07 | mechanical | Whisper Compose profile and voice docs | P7-06 |

### P7-01 · Server-side transcription: settings API, client, /api/transcribe, audio never stored

- Tier: complex. Depends on: P6-13.
- Requirements: REQ-VOICE-02, REQ-VOICE-03, REQ-SEC-07, REQ-PROV-10.
- Design: design.md §9.8, design.md §15, design.md §5.2.
- Files: `src/server/providers/transcribe.ts`, `src/server/api/transcribe.ts`, `src/server/api/admin-voice.ts`, `test/integration/transcribe.int.test.ts`, `src/server/providers/transcribe.test.ts`.
- Acceptance:
  - `GET/PUT /api/admin/voice` (Admin, audit row) stores the transcription provider (`kind=transcription`) and options; `POST /api/transcribe` (session, CSRF, `@fastify/multipart` limit 25 MB, in-memory only, 10 per minute per user) forwards the audio to `${base_url}${path||"/audio/transcriptions"}` with the provider's auth and headers and proxy rules (multipart `file`, `model`, `response_format=json`) and returns `{text}`; a larger upload returns 413.
  - The audio buffer is passed by reference and dropped as soon as transcription ends, on success or failure; a test scans the temp directory and the database and the captured logs after a run and finds no audio; voice messages are stored as text with `source: "voice"`.
  - The outbound-allow-list scan (P3-30) is updated to allow this client only; tests use the fake transcription server (extend the fake LLM helper).
- Verify: `npm test -- src/server/providers/transcribe`; `npx jest test/integration/transcribe`.

### P7-02 · Voice CSP additions and self-hosted ONNX runtime assets

- Tier: complex. Depends on: P7-01.
- Requirements: REQ-SEC-02, REQ-VOICE-04, REQ-VOICE-01.
- Design: design.md §15, design.md §5.3, design.md §17.1.
- Files: `src/server/security/headers.ts`, `scripts/copy-ort.ts`, `src/server/api/static-assets.ts`, `src/server/config.ts`, `test/integration/voice-csp.int.test.ts`.
- Acceptance:
  - With voice enabled the CSP adds `script-src 'wasm-unsafe-eval'`, `worker-src blob:` and `connect-src https://huggingface.co https://*.hf.co` by default; with `ANSON_WHISPER_MODEL_URL` set (self-hosted models under `/models/`) only `'self'` is needed; with voice disabled the CSP is exactly the Phase 1 value (tested both ways).
  - `scripts/copy-ort.ts` copies the `onnxruntime-web` wasm files into the build output served by the app at `/ort/` so no CDN is contacted; the Docker build and `npm run build` run it; `/models/` serves local model files when the setting is used.
  - Integration test asserts the exact header string for each configuration.
- Verify: `npx jest test/integration/voice-csp`; `npm run build`.

### P7-03 · Browser Whisper worker, audio capture and resampling, test stub

- Tier: standard. Depends on: P7-02.
- Requirements: REQ-VOICE-01, REQ-VOICE-04.
- Design: design.md §15.
- Files: `src/web/features/voice/whisper.worker.ts`, `src/web/features/voice/recorder.ts`, `src/web/features/voice/resample.ts`, `src/web/features/voice/stub.worker.ts`, `src/web/features/voice/resample.test.ts`.
- Acceptance:
  - `@huggingface/transformers` v3 Whisper (`onnx-community/whisper-base` default, `whisper-small` selectable) runs in a dedicated worker with device `webgpu` when `navigator.gpu` exists, else `wasm`, wasm paths pointing at `/ort/`; the library is mocked at the module boundary in tests.
  - `MediaRecorder` on `getUserMedia({audio:true})`, decode with `AudioContext.decodeAudioData`, resample to 16 kHz mono Float32 (pure, unit-tested with synthetic buffers); a build with `VOICE_TEST_STUB=1` swaps the worker for a stub returning a fixed transcript.
  - No audio leaves the browser in this mode (no network call in the capture path, asserted by a test that stubs `fetch`).
- Verify: `npm test -- src/web/features/voice`.

### P7-04 · Mic button: push-to-talk, keyboard toggle, secure-context and permission states

- Tier: standard. Depends on: P7-03, P3-33.
- Requirements: REQ-VOICE-01, REQ-VOICE-04, REQ-VOICE-05, REQ-VOICE-03, REQ-CHAT-06.
- Design: design.md §15, design.md §16.3.
- Files: `src/web/features/voice/MicButton.tsx`, `src/web/features/voice/useVoiceInput.ts`, `src/web/features/chat/ChatInput.tsx`, `src/web/features/voice/MicButton.test.tsx`.
- Acceptance:
  - Mic button in the chat input: hold with the pointer or press Space or Enter to start and again to stop; `aria-pressed` while recording, accessible name "Hold to talk" or "Start/stop recording", visible recording state, live-region messages for start, stop, transcribing and done; the transcript lands in the input for editing before sending; in server mode the blob goes to `POST /api/transcribe`.
  - `window.isSecureContext` false shows "Needs HTTPS or localhost"; permission denial shows a clear message; the button is disabled with a link when no model is connected.
  - Tests with the stub worker: keyboard flow, permission denied, insecure context, aria states.
- Verify: `npm test -- src/web/features/voice src/web/features/chat`.

### P7-05 · Settings: Voice tab

- Tier: standard. Depends on: P7-01, P3-31.
- Requirements: REQ-VOICE-02, REQ-UI-09, REQ-VOICE-04.
- Design: design.md §16.9, design.md §15.
- Files: `src/web/features/settings/VoiceTab.tsx`, `src/web/features/settings/VoiceTab.test.tsx`.
- Acceptance:
  - Admin-only tab: choose browser transcription (default, with model size) or a server transcription provider (reuses the provider form for `kind=transcription`), test the endpoint, and see the HTTPS and WebGPU notes; the secret stays write-only.
  - Tests cover mode switch, validation and role gating.
- Verify: `npm test -- src/web/features/settings/VoiceTab`.

### P7-06 · E2E: voice with the stub worker, fake media, server mode, CSP

- Tier: standard. Depends on: P7-04, P7-05.
- Requirements: REQ-VOICE-01, REQ-VOICE-03, REQ-VOICE-05, REQ-SEC-02, REQ-UI-07, REQ-TEST-03.
- Design: design.md §15, design.md §2.4.
- Files: `e2e/voice.spec.ts`, `scripts/e2e-server.ts`, `playwright.config.ts`.
- Acceptance:
  - The spec runs Chromium with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream` against a `VOICE_TEST_STUB=1` build: hold the mic (pointer) and use the keyboard toggle, the stub transcript lands in the input, no request carries audio (network assertion), no CSP console violation on start (REQ-SEC-02#3).
  - Server mode against the fake transcription server: audio goes to `/api/transcribe`, the transcript appears, and nothing is stored (checked through the API); the insecure-context message is shown when the page is served from a non-localhost origin (simulated).
  - axe (light and dark) on Home with the mic in recording state; screenshots `voice-*.png`.
- Verify: `npm run e2e -- e2e/voice.spec.ts`.

### P7-07 · Whisper Compose profile and voice docs

- Tier: mechanical. Depends on: P7-06.
- Requirements: REQ-DEP-05, REQ-VOICE-02, REQ-VOICE-04.
- Design: design.md §17.3, design.md §15.
- Files: `compose.yaml`, `.env.example`, `README.md`, `scripts/check-compose.test.ts`.
- Acceptance:
  - The `whisper` profile uses `ghcr.io/speaches-ai/speaches` with the tag verified against the registry page at implementation time (note in the file if it cannot be verified without Docker) and a cache volume, exposing `/v1/audio/transcriptions` on the Compose network at `http://whisper:8000/v1`; the README gains a short voice section (browser mode default, optional `--profile whisper`, HTTPS requirement).
  - The static Compose test asserts the profile exists and no port is published; Docker is not available here, so the profile is validated by the static test only and listed as pending in `docs/progress.md`.
- Verify: `npm test -- scripts/check-compose`; `npm run lint`.

### Phase 7 gate

Commands, in order (all must pass):

- `npm run verify`
- `npm run e2e`
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: Voice e2e uses the `VOICE_TEST_STUB=1` build and Chromium fake media flags; real model downloads are never part of the gate. Docker smoke is required (Docker Desktop installed 2026-12-16).

## Phase 8: Release: docs, demo data, security review, first tagged version

**Goal.** README quick start that is checked, configuration, model setup, backup, restore and upgrade docs, NOTICE, CONTRIBUTING, SECURITY and CODE_OF_CONDUCT finalized, the break-glass redaction script, a full security review with fixes, the release workflow, a final accessibility sweep of all five pages, a full Definition-of-done run, and a prepared (not pushed) v0.1.0 tag.

| Id | Tier | Title | Depends on |
| --- | --- | --- | --- |
| P8-01 | mechanical | README: quick start, features, screenshots, run without Docker | P7-07 |
| P8-02 | mechanical | Docs: configuration reference, model setup, backup and restore, upgrade, demo data | P8-01 |
| P8-03 | mechanical | NOTICE, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, CHANGELOG finalized | P8-02 |
| P8-04 | mechanical | Release workflow finalization and static checks | P8-03 |
| P8-05 | complex | Break-glass redaction script for pasted secrets | P8-04 |
| P8-06 | complex | Security review A: auth, sessions, CSRF, rate limits, authorization matrix, injection, SSRF | P8-05 |
| P8-07 | complex | Security review B: headers, logging, dependencies, secrets, container hardening | P8-06 |
| P8-08 | complex | Fix or record every security review finding | P8-07 |
| P8-09 | standard | Final accessibility sweep: all five pages and public screens, both themes | P8-08 |
| P8-10 | standard | Definition-of-done verification run and final progress summary | P8-09 |
| P8-11 | mechanical | Prepare release v0.1.0 (version, changelog, checklist; the tag is pushed by the orchestrator) | P8-10 |

### P8-01 · README: quick start, features, screenshots, run without Docker

- Tier: mechanical. Depends on: P7-07.
- Requirements: REQ-OSS-04, REQ-OSS-05, REQ-DEP-07, REQ-DEP-08, REQ-DEP-09.
- Design: design.md §17.3, design.md §17.5, design.md §17.7.
- Files: `README.md`, `docs/images/`, `scripts/check-quickstart.test.ts`.
- Acceptance:
  - README has a one-screen pitch, the quick start between `<!-- quickstart -->` markers (clone, `docker compose up -d --wait` or the verified fallback, `docker compose logs anson` for the setup code, open `http://localhost:3000/setup`), connecting Ollama (with the `OLLAMA_CONTEXT_LENGTH>=32768` advice and the Mac and Linux `host.docker.internal` notes), how Anson works in a short list, and a "Run without Docker" section; screenshots come from `.agents/screenshots/` copies under `docs/images/`.
  - `scripts/check-quickstart.ts` passes against the final README (every command and path named exists); the quick start runs exactly as written in the Docker smoke job, and a note records it is unverified on this host (no Docker).
- Verify: `npm test -- scripts/check-quickstart`; `npm run lint`.

### P8-02 · Docs: configuration reference, model setup, backup and restore, upgrade, demo data

- Tier: mechanical. Depends on: P8-01.
- Requirements: REQ-OSS-04, REQ-DEP-07, REQ-PROV-12, REQ-DEP-05, REQ-CMD-13.
- Design: design.md §17.1, design.md §17.5, design.md §9.7, design.md §2.5.
- Files: `docs/configuration.md`, `docs/models.md`, `docs/backup-restore.md`, `docs/upgrade.md`, `docs/demo-data.md`.
- Acceptance:
  - `configuration.md` tabulates every environment variable of design 17.1 with defaults and effects; `models.md` covers provider settings, the Responses vs Chat Completions choice, Ollama and other local servers, the three tiers, Test connection and the context probe (including "at least N" and what to do), reasoning effort, proxy and CA bundle.
  - `backup-restore.md` has the exact `pg_dump -Fc`, volume copy and restore commands of design 17.5 (stating the `anson-data` volume holds the encryption key and must be backed up), the restore into a fresh stack with `migrate`; `upgrade.md` explains the migrate service, forward-only migrations and the "database is behind" message; `demo-data.md` documents `seed:demo` (the `DEMO` board with five finished sprints, determinism, `--seed`).
  - Every command shown in the docs is syntactically checked where possible (shell snippets pass `bash -n` through a doc test) and file paths named exist.
- Verify: `npm run lint`; `node -e "for (const f of ['configuration','models','backup-restore','upgrade','demo-data']) require('fs').accessSync('docs/'+f+'.md')"`.

### P8-03 · NOTICE, CONTRIBUTING, SECURITY, CODE_OF_CONDUCT, CHANGELOG finalized

- Tier: mechanical. Depends on: P8-02.
- Requirements: REQ-OSS-01, REQ-OSS-04, REQ-SEC-08, REQ-SEC-09, REQ-RETRO-02.
- Design: design.md §17.4.
- Files: `NOTICE`, `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `CHANGELOG.md`.
- Acceptance:
  - `NOTICE` carries the Apache 2.0 attribution and a third-party notice list generated from `package-lock.json` production dependencies; `CONTRIBUTING.md` covers setup (no Docker needed), `npm run verify`, tests, commit conventions, DCO and `git commit -s`, the plan and AGENTS.md; `CODE_OF_CONDUCT.md` is complete with a contact method.
  - `SECURITY.md` has the reporting process, supported versions and known limitations: retro Postgres `xmin`/`ctid`/WAL metadata, pasted secrets stay in history until the break-glass script runs, rate limits reset on restart, single-instance assumptions, and the SSRF stance on admin-set provider URLs.
  - `CHANGELOG.md` has an Unreleased section and the 0.1.0 entry prepared in P8-11.
- Verify: `npm run lint`.

### P8-04 · Release workflow finalization and static checks

- Tier: mechanical. Depends on: P8-03.
- Requirements: REQ-OSS-04, REQ-OSS-02, REQ-DEP-06.
- Design: design.md §17.4.
- Files: `.github/workflows/release.yml`, `.github/workflows/ci.yml`, `.github/workflows/docker-smoke.yml`, `scripts/check-compose.test.ts`, `docs/release.md`.
- Acceptance:
  - `release.yml` triggers on `v*` tags, verifies the tag matches `package.json` version, runs `npm run verify` on the tagged commit, builds `linux/amd64,linux/arm64` with QEMU and buildx, pushes `ghcr.io/<owner>/anson:<version>` and `:latest` with provenance and SBOM, Trivy-scans the pushed image, and creates a GitHub release with notes from `CHANGELOG.md`; permissions are minimal and every action is SHA-pinned.
  - `docs/release.md` documents the manual steps (tag, push, check the workflow, verify the pulled image with the README quick start) and that the orchestrator performs the tag push.
  - The static workflow test (P1-10) is extended to assert these properties; actions cannot run here, so correctness is by static test and review.
- Verify: `npm test -- scripts/check-compose`; `npm run lint`.

### P8-05 · Break-glass redaction script for pasted secrets

- Tier: complex. Depends on: P8-04.
- Requirements: REQ-SEC-09, REQ-SEC-05, REQ-CMD-06.
- Design: design.md §3.6.
- Files: `scripts/redact.ts`, `scripts/redact.test.ts`, `test/integration/redact.int.test.ts`, `docs/break-glass.md`.
- Acceptance:
  - `scripts/redact.ts` runs with the owner `DATABASE_URL` only (never by the app, never with `anson_app`), takes a target (item description, comment, event payload field, message) by id and a text to replace, replaces chosen text fields with `[redacted]` including the copies held in event `before` and `after` payloads for that entity, and writes an `audit_log` row with ids and counts only; it requires an explicit confirmation flag and prints what it will change in dry-run mode first.
  - Integration test: a pasted secret in an item description, a comment and the matching events is purged; the append-only trigger is bypassed only through the owner path and only for these columns, and the test proves `anson_app` still cannot do it.
  - `docs/break-glass.md` documents usage and the limitation that the runtime role cannot delete; the DELETE scan test allow-list includes this script only if it avoids `DELETE FROM` (it must use UPDATE).
- Verify: `npm test -- scripts/redact`; `npx jest test/integration/redact`.

### P8-06 · Security review A: auth, sessions, CSRF, rate limits, authorization matrix, injection, SSRF

- Tier: complex. Depends on: P8-05.
- Requirements: REQ-SEC-08, REQ-ACC-03, REQ-ACC-04, REQ-BRD-04, REQ-TOOL-05, REQ-SEC-07, REQ-CMD-03.
- Design: design.md §5.3, design.md §6, design.md §4.3.
- Files: `test/integration/authz-matrix.int.test.ts`, `test/integration/security-review.int.test.ts`, `docs/progress.md`.
- Acceptance:
  - An automated authorization matrix enumerates every REST route and every command against anonymous, non-member, Viewer, Member, Owner, Admin and Anson actors and asserts the documented outcome (401, 404, 403 or success); a route without a matrix row fails the test.
  - Reviewed and tested: session fixation, cookie flags, CSRF on every unsafe route, Origin and Host rules and DNS rebinding, rate-limit keys and spoofed `X-Forwarded-For`, login enumeration and timing, invite and reset token handling, SQL injection (tsquery and filters), stored XSS paths, prompt-injection structural limits, SSRF through provider URLs (documented stance: admin-set URLs, no redirect to link-local or metadata addresses unless an allow flag is set; implement the redirect and address check if missing).
  - Findings are listed in `docs/progress.md` under "Security review" with severity; HIGH and MEDIUM findings become fixes in P8-08.
- Verify: `npx jest test/integration/authz-matrix test/integration/security-review`.

### P8-07 · Security review B: headers, logging, dependencies, secrets, container hardening

- Tier: complex. Depends on: P8-06.
- Requirements: REQ-SEC-08, REQ-SEC-02, REQ-SEC-03, REQ-SEC-04, REQ-DEP-06, REQ-TEST-05.
- Design: design.md §5.3, design.md §9.6, design.md §17.2, design.md §17.4.
- Files: `test/integration/headers-logging.int.test.ts`, `Dockerfile`, `compose.yaml`, `docs/progress.md`.
- Acceptance:
  - Checks and tests: every response carries the CSP and other headers (including error and static responses), no secret, prompt, response, password or token in default-level logs across a scripted full workflow, `npm audit --omit=dev --audit-level=high` result recorded, `npm run check:prod-deps` passes, secrets file mode and encryption format re-verified, provider secret never in any response.
  - Container review of the Dockerfile and Compose: non-root user, no secrets in layers or environment defaults, `tini`, minimal packages, healthcheck, no published Postgres port, loopback binding, Caddy trusting only its fixed address, pinned base images; any improvement (for example `read_only` and `tmpfs`, `cap_drop`, `security_opt: no-new-privileges`) is applied if it does not break Chromium, and the static test is extended.
  - Findings are listed in `docs/progress.md` under "Security review"; HIGH and MEDIUM become fixes in P8-08.
- Verify: `npx jest test/integration/headers-logging`; `npm audit --omit=dev --audit-level=high`; `npm test -- scripts/check-compose`.

### P8-08 · Fix or record every security review finding

- Tier: complex. Depends on: P8-07.
- Requirements: REQ-SEC-08, REQ-SEC-01, REQ-SEC-02, REQ-SEC-05.
- Design: design.md §5.3, design.md §6.
- Files: `docs/progress.md`, `src/server/`, `test/integration/`.
- Acceptance:
  - Every HIGH and MEDIUM finding from P8-06 and P8-07 is fixed with a regression test; LOW findings are fixed or recorded in `docs/progress.md` with a reason.
  - The "Security review" section in `docs/progress.md` ends with the list of residual accepted risks and the review date; `npm run verify` passes afterwards.
- Verify: `npm run verify`; `npx jest test/integration/authz-matrix test/integration/security-review test/integration/headers-logging`.

### P8-09 · Final accessibility sweep: all five pages and public screens, both themes

- Tier: standard. Depends on: P8-08.
- Requirements: REQ-UI-07, REQ-UI-01, REQ-UI-06, REQ-UI-10, REQ-UI-08, REQ-TEST-03.
- Design: design.md §16.8, design.md §2.4.
- Files: `e2e/a11y-all-pages.spec.ts`, `e2e/support/axe.ts`, `e2e/support/focus.ts`.
- Acceptance:
  - One spec visits Home (with chat, a chart card, proposals), Board, Backlog (with the planning panel and drawer), Retro (open and closed), Settings (every tab the Admin can see), and the public screens `/setup`, `/login`, invite and reset, in light and dark themes, and runs axe with zero serious or critical violations.
  - A focus helper walks the Tab order on each page and asserts visible focus (computed 2 px outline with at least 3:1 contrast against neighbours) and no keyboard trap; reduced-motion emulation disables transitions; screenshots for every page are saved to `.agents/screenshots/a11y-*.png` for the checking agent to review.
  - Any violation found is fixed in the owning component (or recorded as a new task in the plan) before this task is marked done.
  - Carry-over from the Phase 2 gate screenshots: column card counts use correct singular and plural text ("1 card", "3 cards"); at 1280 px the Board fits its columns or scrolls horizontally inside a clearly bounded board area (no column cut off by the page edge without a visible scroll affordance); the invite-link dialog shows the whole link (wrapping or a copy button with the link fully readable).
  - Carry-over from the Phase 3 gate screenshots: the chat tool-line disclosure ("Checked item" etc.) shows a readable summary of the tool result, never the raw `<untrusted source=...>` prompt envelope; an Anson transcript turn that only called tools shows no empty "Anson:" line (the tool notes stand alone or the turn gets a short label); Backlog rows are left-aligned like the Board and the Backlog page length stays reasonable (sections collapse or paginate as designed).
- Verify: `npm run e2e -- e2e/a11y-all-pages.spec.ts`.

### P8-10 · Definition-of-done verification run and final progress summary

- Tier: standard. Depends on: P8-09.
- Requirements: REQ-TEST-04, REQ-EVAL-02, REQ-TEST-01, REQ-DEP-09, REQ-OSS-04.
- Design: design.md §2.5, design.md §17.7.
- Files: `docs/progress.md`.
- Acceptance:
  - Run in order and record the results with date, model name and context window in `docs/progress.md`: `npm ci`, `npm run verify` (coverage at or above 80%), `npm run e2e`, `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama` (all six scenarios: Test connection, story draft, velocity chart with matching numbers, PDF report, Autopilot change with undo, Supervised proposal), `npm run eval`.
  - The Docker smoke test is recorded as required (Docker Desktop installed 2026-12-16), with the exact procedure from design 17.7; `docs/progress.md` ends with the final summary, the list of known issues, and confirmation that `LICENSE`, `NOTICE`, `CONTRIBUTING.md`, `SECURITY.md` and `CODE_OF_CONDUCT.md` exist.
  - Any failure is fixed (or becomes a new task in `docs/plan.json`) before this task is marked done.
- Verify: `npm ci`; `npm run verify`; `npm run e2e`; `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`; `npm run eval`.

### P8-11 · Prepare release v0.1.0 (version, changelog, checklist; the tag is pushed by the orchestrator)

- Tier: mechanical. Depends on: P8-10.
- Requirements: REQ-OSS-04, REQ-DEP-06.
- Design: design.md §17.4.
- Files: `package.json`, `package-lock.json`, `CHANGELOG.md`, `docs/release.md`, `docs/progress.md`.
- Acceptance:
  - `package.json` and the lockfile are at version `0.1.0`; the `CHANGELOG.md` 0.1.0 entry lists the main features and known limitations; `docs/release.md` has the exact commands for the orchestrator (`git tag -a v0.1.0 -m "Anson 0.1.0"`, `git push origin v0.1.0`) and the post-release check of the published image.
  - This task does **not** create or push a tag and does not push the branch; it records "ready to tag v0.1.0" in `docs/progress.md` once `npm run verify` passes on the final commit. Pushing the tag is done by the orchestrator.
- Verify: `npm run verify`; `node -e "const v=require('./package.json').version; if(v!=='0.1.0') process.exit(1)"`.

### Phase 8 gate

Commands, in order (all must pass):

- `npm ci`
- `npm run verify`
- `npm run e2e`
- `ANSON_E2E_REQUIRE_OLLAMA=1 npm run test:e2e:ollama`
- `npm run eval`

- Playwright (axe, screenshots to `.agents/screenshots/`): yes.
- Docker smoke: listed, **required (Docker Desktop installed 2026-12-16)**.
- Notes: Docker smoke is listed but required (Docker Desktop installed 2026-12-16); the Definition of done requires it, so the orchestrator must record it as the one open item in docs/progress.md if Docker is still missing. Pushing the `v0.1.0` tag is done by the orchestrator, not by a task.

## Requirement coverage check

Every requirement id in `docs/requirements.md` (186 ids) is mapped to at least one task via the `requirements` field of `docs/plan.json`; the generator that wrote this file computed the list below.

Requirement ids not covered by any task: none.

Requirements whose declared phase differs from the phase of every task that covers them (informational):

- none
