# Decisions

Each entry: date, decision, one-line reason. Newest at the bottom.

## Orchestration and environment

- 2026-12-15 — No `run_workflow` / `validate_workflow` tools exist in this environment. The orchestrator drives each loop itself and launches every step through the Agent tool with an explicit `model` (`haiku` / `sonnet`) and `effort`. Recipes in `.kiro/workflows/` are prompt templates plus loop rules, not machine-run files. — Only way to meet the model policy with the available tools; easy to swap for a workflow engine later.
- 2026-12-15 — Model aliases are validated with a trivial probe step per alias instead of `validate_workflow`. — Same purpose (confirm IDs before first launch) with the available tools.
- 2026-12-15 — No model from another family is available, so the second reviewer on complex tasks is Sonnet in a separate session. — Per the model policy's fallback.
- 2026-12-15 — The host has Node 22.16, not Node 24. `package.json` `engines` allows `>=22`; the Docker image and CI use Node 24. — Installing Node 24 on the host is outside the repo; code avoids Node-24-only APIs.
- 2026-12-15 — Local Ollama has `qwen3:14b` (supports tool calls), not `gpt-oss:20b`. Development and end-to-end tests default to `qwen3:14b`, overridable with `ANSON_E2E_MODEL`. — Pulling a new model writes outside the repo; the brief allows a smaller tool-calling model.
- 2026-12-15 — Docker is not installed on the host. Phase gates run `npm run verify` and Playwright against a locally started app with a local Postgres-compatible setup where possible; the Docker smoke test is recorded as pending until Docker is available. — Installing Docker touches the system outside the repo and needs the user.
