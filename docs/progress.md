# Progress

## Current state

- Phase: 2
- Current task: P4-01 — Metrics timeline loader, stateAt, and board calendar (time zones, working days)
- Last updated: 2026-12-26 (tasks done: 97/162)

## Model IDs (confirmed by probe steps on 2026-12-15)

| Alias used in Agent steps | Model ID | Used for |
|---|---|---|
| `haiku` | `claude-haiku-5-5` | mechanical tier |
| `sonnet` | `claude-sonnet-5-5` | standard, complex, design, review, gates |
| (other family) | none available | second reviewer falls back to a separate Sonnet session |

## Environment

- Host: Windows 11, Node 22.16 (brief wants 24; see decisions), npm 10.9, 61 GB RAM, RTX 5080.
- Docker: Docker Desktop 29.10.1 (Compose v5.8.1), installed 2026-12-16. Not on Git Bash PATH in old shells; use PowerShell or `/c/Users/admin/AppData/Local/Programs/DockerDesktop/resources/bin/docker.exe` (add that folder to PATH).
- Ollama: running at `http://localhost:11434/v1` with `qwen3:14b`, `qwen3.5:9b`, `qwen2.5vl:7b`, `nomic-embed-text`. No `gpt-oss:20b`.
- Ollama e2e (P3-40 canary, 2026-12-25): model `qwen3:14b`, `context_window` 16384, `ANSON_E2E_REQUIRE_OLLAMA=1`: preflight probe passed (requested 15,892 tokens, server reported 15,919), `e2e/ollama/canary.spec.ts` passed (2.2 s spec, 17.7 s run).
- Ollama e2e scenarios 1 and 2 (P3-41, 2026-12-25): model `qwen3:14b`, `context_window` 16384, `ANSON_E2E_REQUIRE_OLLAMA=1`. `test-connection.spec.ts` and `draft-story.spec.ts` passed on the first attempt, no retries, in all three green runs (run A 28.2 s for both specs: 5.6 s and 8.2 s; run B, the whole project with the canary, 31.1 s: canary 2.2 s, draft 8.2 s, test connection 6.1 s). An earlier run failed 3 times on spec bugs of mine (Stop button still visible while a tool-calling run continues; the tier test returns the report on all three tiers), fixed in the specs, not model flakiness. No model flakiness seen: tool call 3 of 3, JSON schema native, streaming sse. Draft: no clarifying question, 0 replies, 1 story created, 5 criteria, 27-character title, event reason non-empty, trigger `request`, Anson marker visible in the Backlog. Template check (P3-21 review A2): the model followed the instructions and treated the merged data block as data (it called the create tool on the first turn); no template problem observed. After the review fixes, the whole Ollama project (canary, test connection, draft story) passed in 36 s with no retries.
- Ollama e2e scenarios 5 and 6 (P3-42, 2026-12-25): model `qwen3:14b`, `context_window` 16384, `ANSON_E2E_REQUIRE_OLLAMA=1`. `autopilot-undo.spec.ts` and `supervised-proposal.spec.ts` passed on the first attempt, no retries, in every run (the two specs alone 20.9 s; the whole project of five specs on one shared app three times: 36.2 s, 40.6 s, 36.7 s; autopilot 2.5-2.6 s, supervised 2.5-2.6 s; the reviewer also saw 40.4 s and 4 passes with --repeat-each=2). No flakiness seen. Each attempt makes one fresh task in To Do, in the active sprint, so every attempt adds one task to the shared DEMO board (later specs must not count on the board totals). Moving to Review is not a Parking Lot move, so `change_scope_active` does not fire and the outcome is as in a sprintless item. Autopilot (move_item=auto): no clarifying question, the model moved the item to Review with a reason and trigger `request`, Undo from the run card returned it to To Do and the feed holds an event with `undoOf` set to Anson's move. Supervised (move_item=ask): no question, the item stayed in To Do, one pending item.move proposal whose preview is columnId from To Do to Review, shown in Needs you; Accept moved the item to Review and the proposal is accepted. `draft-story.spec.ts` now uses the shared helpers (12.3 s and 12.7 s, 7 criteria in the first run).
- Git remote: `origin` → https://github.com/marththex/anson.git

## Phases

| Phase | Status |
|---|---|
| Setup | done |
| Design | done (4 rounds; final verdict 0 HIGH, 1 MEDIUM, 3 LOW) |
| Plan | done (161 tasks) |
| 1 | done (gate passed 2026-12-17: verify x3, e2e + axe, prod-deps, quickstart, Docker smoke) |
| 2 | done (gate passed 2026-12-24) |
| 3 | done (gate passed 2026-12-25: verify, e2e + axe, Ollama suite, prod-deps, quickstart, outbound, Docker smoke) |
| 4 | in progress |
| 5 – 8 | todo |

## Known issues

- Design D4-M1 (open after the 4-round cap): `probeContext` stores the truncated `usage.input` as the server window, but Ollama reports about window/2 + 2 when it truncates. Fix carried into the plan: after a failed probe, step down (75%, 50%, 25%), store the first passing size as "at least N", and make the unit-test fake mimic `window/2 + 2`. Does not affect Definition-of-done flows.
- Design D4-L1 to D4-L3: minor wording and per-tier flag issues, see `.agents/reviews/design-review.md` (round 4).
- Design D4-M1 and D4-L1 to D4-L3 wording is fixed in the docs (design.md, requirements.md, P3-01); the code follows in P3-04, P3-06 and P3-10.
- Host Ollama still runs at a 16384-token context (`OLLAMA_CONTEXT_LENGTH=32768` set for the user on 2026-12-16; takes effect after Ollama restarts). The e2e config matches it; users are told to set `OLLAMA_CONTEXT_LENGTH>=32768`.
- (Resolved at the Phase 1 gate: the Docker smoke test, including bind mounts and backup/restore, ran in 676 s with no hang.) P1-03 review: `docker compose run` and host bind mounts hung once on this host (Docker Desktop file sharing?). Check at the Phase 1 gate's Docker smoke test.
- P1-03 LOWs open: a custom CA bundle can't be set through Compose; the ollama and whisper images are unpinned; the `scripts/` dockerignore entry must allow `copy-ort` when it lands.
- P1-02 LOW open: the `**/server` and `**/web` import patterns can match package subpaths such as `react-dom/server`.
- (Resolved at the Phase 1 gate, see above.) Docker on this host: an image pull (busybox) and a Compose bind mount each hung once during reviews. Test pull and bind-mount behavior before the Phase 1 gate's smoke run. Leftover test volumes `p103rev_*` from the P1-03 review should be removed then.
- P1-10 LOWs: the smoke script refuses to run if `.env` exists; the restore step's `down -v` relies on `COMPOSE_PROJECT_NAME`; the backup bind mount is unverified on Windows.
- P1-11 LOWs: four or more levels of JSON escaping and a header value on the next line are not masked by `redact()`; no AAD or keyring for AES-GCM; Windows can't test the 0600 mode (Linux CI does).
- P1-15 LOW open: `serve` does not check that `dist/web/index.html` exists; a missing web build fails inside `@fastify/static` instead of printing "run npm run build". (L1 and L2 were handed to P1-16.)
- P1-18 LOW open: the global limit (300/min) is per client IP, so users behind one NAT address share a bucket. Fine for small self-hosted teams; revisit if a team reports 429s.
- P1-24 LOWs open: a 200 setup-status reply with JSON of the wrong shape (for example `{}`) is read as "setup done" and redirects to login instead of showing retry; the client check for a display name over 200 characters has no test.
- P1-25 LOWs open: some settings branches untested (L4); focus after a revoked row disappears is not managed (L5); the Profile and Password submit buttons use `disabled`, so focus drops while a request runs.
- P1-21 LOW open: under a heavy mix of concurrent invite accept, demotion and deactivation (about 1 in 60 rounds in a stress probe), Postgres still detects a deadlock; the `withTx` retry absorbs it and no request fails. The exact cycle is not pinned.
