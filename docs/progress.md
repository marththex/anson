# Progress

## Current state

- Phase: plan
- Current task: planner step
- Last updated: 2026-12-16

## Model IDs (confirmed by probe steps on 2026-12-15)

| Alias used in Agent steps | Model ID | Used for |
|---|---|---|
| `haiku` | `claude-haiku-5-5` | mechanical tier |
| `sonnet` | `claude-sonnet-5-5` | standard, complex, design, review, gates |
| (other family) | none available | second reviewer falls back to a separate Sonnet session |

## Environment

- Host: Windows 11, Node 22.16 (brief wants 24; see decisions), npm 10.9, 61 GB RAM, RTX 5080.
- Docker: not installed. Docker smoke test pending.
- Ollama: running at `http://localhost:11434/v1` with `qwen3:14b`, `qwen3.5:9b`, `qwen2.5vl:7b`, `nomic-embed-text`. No `gpt-oss:20b`.
- Git remote: `origin` → https://github.com/marththex/anson.git

## Phases

| Phase | Status |
|---|---|
| Setup | done |
| Design | done (4 rounds; final verdict 0 HIGH, 1 MEDIUM, 3 LOW) |
| Plan | in progress |
| 1 – 8 | todo |

## Known issues

- Docker is not installed, so the Docker smoke test (part of every phase gate and the Definition of done) can't run yet.
- Design D4-M1 (open after the 4-round cap): `probeContext` stores the truncated `usage.input` as the server window, but Ollama reports about window/2 + 2 when it truncates. Fix carried into the plan: after a failed probe, step down (75%, 50%, 25%), store the first passing size as "at least N", and make the unit-test fake mimic `window/2 + 2`. Does not affect Definition-of-done flows.
- Design D4-L1 to D4-L3: minor wording and per-tier flag issues, see `.agents/reviews/design-review.md` (round 4).
- Host Ollama runs at a 16384-token context. The e2e config matches it; users are told to set `OLLAMA_CONTEXT_LENGTH>=32768`.
