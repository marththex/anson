# P1-03 re-review: Dockerfile, Compose, Caddyfile, .env.example

Reviewer: independent. Files: Dockerfile, .dockerignore, compose.yaml, docker/Caddyfile, .env.example.
Verdict: APPROVED (0 HIGH, 0 MEDIUM, 4 LOW). Supersedes the first review (1 HIGH, 1 MEDIUM, 6 LOW).

## Commands run

| Command | Result |
| --- | --- |
| `docker compose config -q` (no profile, `https`, `whisper`, `ollama`) | all exit 0 |
| `ANSON_DOMAIN=a.example.com docker compose --profile https config` | host_ip 127.0.0.1 only for app, caddy ipv4 172.30.77.10, TRUST_PROXY 172.30.77.10, LOG_LEVEL/ANSON_ALLOWED_HOSTS/HTTP_PROXY/HTTPS_PROXY/NO_PROXY passed to anson |
| `docker build --check .` | "Check complete, no warnings found" |
| `docker build --target deps` (first review, throwaway tag, removed) | success; Dockerfile unchanged since |
| `npx prettier --check compose.yaml` | passes |
| task verify 1 (`service_completed_successfully` present) | exit 0 |
| task verify 2 `npm run lint` | exit 0 (eslint and prettier clean) |
| Caddy wrapper in a throwaway container, ANSON_DOMAIN empty | prints `ANSON_DOMAIN must be set for the https profile`, exit 1 |
| Same container, ANSON_DOMAIN=a.example.com, `caddy validate` of docker/Caddyfile | "Valid configuration" |

Cleanup: the caddy:2-alpine image was pulled and removed; containers `p103rev-*` and the `p103rev_default` network (left by an earlier hung `compose run` under project `p103rev`) were removed; none remain.

Test-harness note (not a finding): bind-mounting host directories into `docker run` hung on this machine during the re-check (Docker Desktop file sharing), so the wrapper was run with the repo Caddyfile injected through an environment variable instead of a mount. The command string is identical to compose.yaml (`$$` becomes `$`). The `docker compose run` attempt also hung before creating a container, so the wrapper was not exercised through Compose itself.

## Previous findings

- HIGH (lint fails on compose.yaml): fixed. `npm run lint` exits 0.
- MEDIUM (server variables in .env.example not passed to the container): fixed. `LOG_LEVEL`, `ANSON_ALLOWED_HOSTS`, `HTTP_PROXY` are now forwarded with `HTTPS_PROXY` and `NO_PROXY`. `ANSON_TRUST_PROXY` and `ANSON_CA_BUNDLE` were removed from the example, with a note that the trusted proxy comes from `ANSON_CADDY_IP`.
- LOW (cryptic Caddy error): fixed. The https profile now fails with a clear message when the domain is empty. The `${ANSON_DOMAIN:-}` deviation from design 17.3 stays justified, because `:?` breaks every non-https `docker compose` command (Compose interpolates services in inactive profiles). Design 17.3 should be amended to match.
- LOW (POSTGRES_PASSWORD URL-safety, ANSON_PUBLIC_URL overriding ANSON_PORT): fixed with .env.example notes (`ANSON_PUBLIC_URL` is now commented out).

## Remaining findings

### LOW

1. `.dockerignore` excludes `scripts/` and the build stage copies only `index.html`, `vite.config.ts`, the tsconfigs and `src`. When `scripts/copy-ort.ts` (plan, Phase 7) joins the build, the Dockerfile COPY and ignore list must change.
2. A custom CA bundle (brief: outbound CA support) cannot be set through Compose: `ANSON_CA_BUNDLE` was removed rather than wired (it needs a mounted file). Acceptable for Phase 1; revisit in the README or a later task.
3. Empty-string pass-through (`ANSON_ALLOWED_HOSTS=""`, `HTTP_PROXY=""`) means the server config schema must treat empty as unset (same as the existing `HTTPS_PROXY`). Worth a config test in the task that builds `config.ts`.
4. `ollama/ollama` and `speaches:latest-cpu` are unpinned (from the design; whisper has a "verify tag" note).

## Expected, not counted

`COPY migrations migrations` and the build stage fail until `migrations/` and the server code exist. Paths are consistent with AGENTS.md (`dist/server/main.js`).
