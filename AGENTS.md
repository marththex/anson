# AGENTS.md

Guidance for coding agents and contributors working on Anson, an open-source, self-hosted agentic scrum master. Keep this file current when the rules or commands change.

## What Anson is

A self-hosted scrum board with an AI assistant ("Anson") that manages the board and drafts work for people to approve. Principles: people steer; the UI is simple; tested code computes every metric; everything Anson does is visible and reversible; any OpenAI-compatible model provider works through configuration only; data stays on the host by default.

## Stack

- Node 24 in production and Docker; the host used for development has Node 22.16. `package.json` has `engines.node >=22`.
- TypeScript (strict, ESM, NodeNext on the server, Bundler on the web).
- Fastify 5 (REST, SSE, static files), PostgreSQL with `pg` and hand-written SQL (no ORM), Zod 4 for schemas.
- React 19 with Vite 8, React Router 7, TanStack Query, dnd-kit, d3-scale and d3-shape for charts.
- Tests: Jest 30 with `@swc/jest`, React Testing Library, Playwright for end-to-end and accessibility checks.
- Tooling: ESLint 9 flat config (typescript-eslint, react-hooks, jsx-a11y), Prettier 3.
- Pinned versions are in `package.json` and `docs/design.md` section 1. Do not switch to `latest` tags. Check a new dependency's `engines` before adding it, and make sure it installs on Node 22 and 24.

## Repository layout

Single npm package (no workspaces). Boundaries are enforced by the tsconfig includes and ESLint `no-restricted-imports`.

- `src/shared/`: Zod schemas, command input types, `Result`, shared constants. Imports neither server nor web code.
- `src/server/`: Fastify app, command layer (the only write path for board data), DB, auth, providers, Anson agent, metrics, jobs, retro, voice. Entry point `src/server/main.ts`.
- `src/web/`: React UI. Entry point `src/web/main.tsx`. Cannot import `src/server`.
- `test/support/`: Jest support files (jsdom stubs, CSS stub). Later: `test/integration/`, fake model server, test DB helper.
- `e2e/`, `e2e/ollama/`, `evals/`: Playwright specs and eval suite (added in later phases).
- `scripts/`: dev and maintenance scripts. `import.meta` is allowed here and in `main.ts`.
- `migrations/`: forward-only, checksummed SQL files (added in Phase 1).
- `docs/`: `BRIEF.md`, `requirements.md`, `design.md`, `plan.md` and `plan.json`, `decisions.md`, `progress.md`.

## Commands

- `npm run verify`: lint, typecheck, tests with coverage (80% global line threshold), and build. Run this before reporting work as done.
- `npm run check:prod-deps` (after `npm ci --omit=dev`) and `npm run check:quickstart` run the static deployment checks.
- `npm run check:outbound` (`scripts/check-outbound.ts`) scans `src/server` (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.mjs`, `.cjs`, `.jsx`) for outbound network use outside the allow-list (`src/server/providers/http.ts` only); `src/server/providers/outbound-guard.test.ts` runs it in `verify`. A new outbound path needs an allow-list entry with a reason and a decision.
- `npm run lint`: ESLint and Prettier check. `npm run format` fixes Prettier formatting.
- `npm run typecheck`: `tsc --noEmit` for the server, web and test configs.
- `npm run migrate` applies migrations (owner `DATABASE_URL`); `npm start` runs the built server.
- `npm test`, `npm run test:cov`: Jest (all projects) and Jest with coverage.
- `npm run build`: server to `dist/server/main.js` (tsc, outDir `dist`, rootDir `src`), web to `dist/web` (Vite).
- `npm run dev` (`scripts/dev.ts`): embedded dev Postgres (or `DATABASE_URL`), migrations, `tsx watch` API on a free loopback port, Vite on `127.0.0.1:5173` (`ANSON_DEV_WEB_PORT`, `ANSON_DEV_API_PORT` override) proxying `/api`. Open the Vite URL it prints. Ctrl+C stops everything; `--exit-on-stdin-close` stops it when a parent closes the pipe.
- `npm run e2e:server` (`tsx scripts/e2e-server.ts [--no-build] [--port N] [--setup-code-file F] [--seed-demo] [--self-test]`): throwaway Postgres and data dir (`.anson-dev/pg-test-<pid>`, `.anson-dev/e2e-<pid>`), rebuilds the app on every start (`--no-build` or `ANSON_E2E_BUILD=0` skips) and serves it, writes the setup code to `ANSON_SETUP_CODE_FILE`, prints `ANSON_E2E_READY {json}` (the CLI is for manual use; Playwright calls the exported `startE2eServer()` instead). `--self-test` starts, probes `/api/health`, stops and checks nothing is left. `--exit-on-stdin-close` is the hard-kill safety net on Windows.
- `npm run e2e`: Playwright project `chromium` (`playwright.config.ts`, specs in `e2e/`). `e2e/global-setup.ts` calls `startE2eServer()` for the seeded servers only. `setup-wizard.spec.ts` starts its own fresh servers: one in `beforeAll` with no user plus its own fake model server (step 2 connects it, step 5 interviews against it), and one without a model in its "model skipped" test. A fresh instance is used up by one run, so each `--repeat-each` pass gets new ones. Under `ANSON_BASE_URL` (smoke) it starts none and the model, interview and second-instance tests skip. The seeded servers are: a seeded "llm" one with the fake model server on a second loopback port for the chat, autonomy and models specs, read from `ANSON_E2E_LLM_URL`, `ANSON_E2E_LLM_PASSWORD`, `ANSON_E2E_FAKE_LLM_URL`, scripted over `/__fake/` by `e2e/support/fake-llm-setup.ts`, which also holds the shared chat send budget so repeats stay under the 20-a-minute limit; and one with `--seed-demo` / `ANSON_E2E_SEED_DEMO=1`, the DEMO board and demo-alex as Owner, for the other specs; the seeded server gets a random demo password per start and specs read `ANSON_E2E_SEEDED_URL`, `ANSON_E2E_DEMO_USER`, `ANSON_E2E_DEMO_PASSWORD`) (builds once, unless `ANSON_E2E_BUILD=0`) and `e2e/global-teardown.ts` stops them; never use the `webServer` option. Screenshots go to `.agents/screenshots/`. Browser: Playwright's own Chromium if installed (CI: `npx playwright install --with-deps chromium`), else `CHROMIUM_PATH`, else on Windows Microsoft Edge (`channel: 'msedge'`); nothing is downloaded automatically. Run `npm run check:test-leftovers` afterwards.
- `npm run test:e2e:smoke`: project `smoke`, `e2e/setup-wizard.spec.ts` against `ANSON_BASE_URL` (setup code from `ANSON_SETUP_CODE`, `ANSON_SETUP_CODE_FILE` or `docker compose logs anson`); used by `scripts/docker-smoke.sh`.
- `npm run test:e2e:ollama`: Playwright project `ollama` from its own config, `playwright.ollama.config.ts` (globalSetup is per config, so the main config's three chromium servers never start for it and its preflight never runs for `npm run e2e`; the `chromium` and `smoke` projects ignore `e2e/ollama/`). Specs in `e2e/ollama/`, one worker, 180 s per spec, `retries: 2`; never part of `verify` or CI. Env: `OLLAMA_URL` (default `http://localhost:11434/v1`), `ANSON_E2E_MODEL` (default `qwen3:14b`), `ANSON_E2E_CONTEXT` (default 16384), `ANSON_E2E_REQUIRE_OLLAMA=1` (an unreachable Ollama fails instead of skipping). `e2e/ollama/global-setup.ts` runs the preflight (model listed, else `ollama pull`; `probeContext` verdict, else the "Ollama context is too small" fix), then starts the seeded app; `e2e/ollama/support.ts` has `openOwner(browser)` (signs in as demo-alex and maps the three tiers to the model). Run `npm run check:test-leftovers` afterwards.
- Scripts for later tasks exit 1 with "not implemented until P1-xx" until their task lands: `eval`, `seed:demo`. Do not work around them.

## Code style

- Named exports only. Config files (`eslint.config.js`, `jest.config.mjs`, `vite.config.ts`, `playwright.config.ts`) are the only exception.
- `interface` for object shapes (`consistent-type-definitions`). Type aliases are fine for unions.
- No `any`. Lint enforces this.
- Expected failures return `Result` (`src/shared`), not exceptions. Throw only for bugs and unrecoverable states.
- `no-floating-promises` is enforced: await or explicitly handle every promise.
- Use `.js` import specifiers for relative imports in server and shared code (NodeNext). Jest maps them back to `.ts`.
- No `import.meta` in code that Jest runs (it compiles to CommonJS). Read paths from `src/server/config.ts`, which uses `process.cwd()` and env overrides.
- Do not use Node-24-only APIs, because the host runs Node 22: `URLPattern`, `RegExp.escape`, `Promise.try`, `Uint8Array.fromBase64`, `--experimental-strip-types`, `node:sqlite`.
- Formatting: Prettier (single quotes, trailing commas, 100 columns). `.editorconfig` covers the rest.

## Testing rules

- Test behavior. No snapshot tests (`toMatchSnapshot` is banned).
- Mock at module or HTTP boundaries (`jest.mock`, `undici` `MockAgent`). Do not mock internal functions of the unit under test.
- Unit tests never call real model providers or any outside service. The eval suite (`npm run eval`) checks model quality and is not part of `verify`.
- Integration tests use a real Postgres (embedded or `DATABASE_URL`) and are added in Phase 1. Integration-folder suites that need no database (local sockets only) go in the `NETWORK_TESTS` list of `jest.config.mjs`: the `network` project runs them without the embedded-Postgres `globalSetup` (`test/network-project.test.ts` checks the list).
- An Anson write needs a real `anson_runs` row on its board that is still `running` (it fails closed otherwise), and `events.run_id` is a foreign key. Tests that stamp a run id on a command make the row with `withRun` / `ensureRun` from `test/support/runs.ts`, never an invented id. The agent loop is tested against the fake model server with `test/support/model-tiers.ts` (provider and tier rows); hand a pool to code that wants a `Queryable` through `poolQueryable` (a `pg.Pool` returns a result object, not rows).
- Coverage: 80% global lines, merged across projects. `src/**/main.ts` and `src/web/main.tsx` are excluded.
- Tests live next to the code (`*.test.ts`, `*.test.tsx`) or under `test/`.

## React rules

- Clean up effects: return a cleanup for timers, subscriptions, listeners and `EventSource`.
- Ignore responses to requests that are no longer current (abort or check a request token), so an old response never overwrites a newer state.
- Use React Testing Library queries by role and label. Accessibility checks (axe) run in Playwright.

## Database rules

- Migrations are numbered SQL files (`0001_init.sql`, ...). They only move forward and are checksummed. Never edit one that has been applied; add a new file instead.
- The runtime role (`anson_app`) cannot DELETE. Archive or flag rows instead.
- Every board write goes through the command layer, which takes the per-board lock first, and writes the audit or event row in the same transaction as the change it records.
- The one file outside `src/server/commands/` and `src/server/db/` that writes board-keyed tables is the agent loop's run writer, `src/server/anson/runs-repo.ts`, and only `anson_runs`, `model_calls` and `anson_messages` (Anson's own run log, not board content; `registry.test.ts` pins both).
- Audit `details` hold only ids, enum values and counts, never free-form text. Retro events hold only ids and counts, and `anson_board` notifications and SSE data carry no free text. Item, comment, board and column event payloads keep before and after values (including titles and names), because undo and metrics read them (design 3.2, 4.4).
- Lock order: (1) the per-board lock (`boards` row `FOR NO KEY UPDATE`), taken only by transactions that write board data; (2) `users` rows via `lockUsers` (ascending id); (3) dependent rows in the fixed order of design 4.2, and `model_providers` rows in ascending id (then `model_tiers` rows in ascending tier name) in any transaction that writes several provider rows or a tier row (tier PUT, provider updates, Test connection results): the tier trigger reads its provider `FOR SHARE`, and two transactions that took providers in different orders deadlocked. A transaction that writes no board data starts at step 2. Never take a conflicting board lock (SHARE, NO KEY UPDATE, UPDATE) after `lockUsers`; a plain insert that references a board by foreign key is fine. `board.create` locks users, then the new board right after inserting it. Proposal rows are locked `FOR UPDATE` under the board lock only, after it and the users: `proposal.accept` takes the proposal row before the stored command's item rows, while an Anson call that creates a proposal takes the item rows first and then the older pending proposals of the item (to supersede them); the opposite orders are safe only because both run under the per-board lock, so never write a proposal row without it. The `anson_conversations` row (`FOR NO KEY UPDATE`, taken by `appendMessage` in `src/server/anson/runs-repo.ts` to number a message) is a leaf lock: only `appendMessage` takes it, in a transaction that holds no board or user lock, and no command touches conversations today. A later command that writes a conversation under the board lock must take the board lock first, and nothing may take a board or user lock after the conversation row. Use `lockUsers` in `src/server/auth/users.ts` before touching sessions, invites, reset links or audit rows of a user. `withTx` re-runs a callback that PostgreSQL aborts with a deadlock (40P01) or serialization failure (40001), up to 3 attempts, so callbacks must have no side effects outside the transaction.
- Advisory locks share one bigint key space: migrations 727274 (`MIGRATION_LOCK_KEY`), roles 727275 (`ROLE_LOCK_KEY`), demo seed 7265780001 (`SEED_LOCK_KEY`); setup uses `hashtext('anson:setup-admin')`, an int4 that cannot collide with them. Take an advisory lock first in its transaction or on a dedicated connection that holds no other lock, never after a board or user lock. Pick new keys above 2147483647.
- Live updates use `pg_notify` inside the command transaction, so they fire only on commit.

## Privacy and security rules

- At default log levels, never log secrets, prompts, or model responses.
- Redact auth headers (`Authorization`, `Cookie`, provider keys) in any log or error output.
- Anonymous retro items carry no author, timestamp, or vote anywhere, including the database.
- Cookies: HTTP-only, `SameSite=Lax`, `Secure` except on plain-HTTP loopback. CSRF token and Origin check on unsafe methods.
- Secrets live in `${ANSON_DATA_DIR}/secrets.json` (mode 0600), never in the repo, env examples or logs.
- Never commit `.env` files or `.anson-dev/` contents.

## Open-source rules

- Apache 2.0 `LICENSE`. Contributors sign off under the DCO with `git commit -s`.
- Commits follow Conventional Commits (for example `feat(server): add setup code check`).
- Do not add new top-level docs (`*.md`) unless the task asks for them.

## Working from the plan

- The build plan is `docs/plan.json` (machine-readable) and `docs/plan.md` (the same data). Find a task with `node -e "const p=require('./docs/plan.json');console.log(JSON.stringify(p.tasks.find(t=>t.id==='P1-01'),null,2))"`.
- Each task lists its requirement IDs (`docs/requirements.md`), design sections (`docs/design.md`) and acceptance criteria. Read only the referenced sections.
- Record every assumption or decision in `docs/decisions.md` (date, decision, one-line reason).
- Update `docs/progress.md` and `docs/plan.json` status only when the orchestrator asks. Do not edit them as part of an ordinary task.
- Verify by running things: tests, the built app, and the UI in a browser. Reading code is not verification.
