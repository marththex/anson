# Recipe: build-standard

Follows the loop and templates in `README.md` in this folder.

- Input: ordered task ids with `"tier": "standard"` from `docs/plan.json`.
- Status file: `.agents/batch-status.json` (reset before launch, `"recipe": "build-standard"`).
- Coder step: Agent tool, `subagent_type: general-purpose`, `model: sonnet`, `effort: medium` (raised one level after 3 failed reviews).
- Reviewer steps: 1 × Agent tool, `subagent_type: general-purpose`, `model: sonnet`, `effort: high`, each a fresh session.
