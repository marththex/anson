# Recipe: build-mechanical

Follows the loop and templates in `README.md` in this folder.

- Input: ordered task ids with `"tier": "mechanical"` from `docs/plan.json`.
- Status file: `.agents/batch-status.json` (reset before launch, `"recipe": "build-mechanical"`).
- Coder step: Agent tool, `subagent_type: general-purpose`, `model: haiku`, `effort: low` (raised one level after 3 failed reviews).
- Reviewer steps: 1 × Agent tool, `subagent_type: general-purpose`, `model: sonnet`, `effort: high`, each a fresh session.
- Reviewer effort may be lowered to `medium` for pure docs or config tasks.
