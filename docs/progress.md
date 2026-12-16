# Progress

## Current state

- Phase: design (setup done)
- Current task: design loop, round 1
- Last updated: 2026-12-15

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
| Design | in progress |
| Plan | todo |
| 1 – 8 | todo |

## Known issues

- Docker is not installed, so the Docker smoke test (part of every phase gate and the Definition of done) can't run yet.
