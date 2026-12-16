# Recipe: build-complex

Follows the loop and templates in `README.md` in this folder.

- Input: ordered task ids with `"tier": "complex"` from `docs/plan.json`.
- Status file: `.agents/batch-status.json` (reset before launch, `"recipe": "build-complex"`).
- Coder step: Agent tool, `subagent_type: general-purpose`, `model: sonnet`, `effort: high` (raised one level after 3 failed reviews).
- Reviewer steps: 2 × Agent tool, `subagent_type: general-purpose`, `model: sonnet`, `effort: high`, each a fresh session.
- The two reviewers run in parallel on the same diff. Reviewer A writes `<task-id>-review-a.md` / `<task-id>-verdict-a.json`;
  reviewer B writes `<task-id>-review-b.md` / `<task-id>-verdict-b.json`. Reviewer B's prompt adds: "Focus first on security,
  permission checks, concurrency, and transaction boundaries." Approval needs both verdicts approved.
- Coder fix rounds read both review files.
