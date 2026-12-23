# Build recipes

There is no workflow engine in this environment (see `docs/decisions.md`). The orchestrator runs these recipes by hand:
each step is one Agent-tool launch with the `model` and `effort` the recipe states. Never leave them out.

| Recipe | Tier | Coder | Reviewers |
|---|---|---|---|
| `build-mechanical.md` | mechanical | `haiku`, low | 1 × `sonnet`, high |
| `build-standard.md` | standard | `sonnet`, medium | 1 × `sonnet`, high |
| `build-complex.md` | complex | `sonnet`, high | 2 × `sonnet`, high, separate sessions; both must approve |

## Lessons

- Coders that start background shells can stall without reporting (P1-13). Prompts say "foreground only". If a coder is idle with no file changes for 30+ minutes, stop it and hand the round to a fresh coder.
- Parallel tasks must own disjoint files; give one task ownership of `package.json` per round.
- Coders read their task from `docs/plan.json` by id to keep prompts short.
- Run only one task that runs database integration tests at a time (P1-14/P1-15): concurrent Jest runs share the
  embedded cluster and `.anson-dev`, and the contention shows up as flaky timeouts that reviewers then report.
- Coders on Windows must write text files as UTF-8 (P1-26 wrote cp1252 dashes into `docs/decisions.md` through
  PowerShell). Prompts that ask for docs edits say: use the Edit tool, or `-Encoding utf8` in PowerShell.
- When committing one task while another runs, stage shared files (`src/shared/index.ts`, `docs/decisions.md`,
  `package.json`) as a snapshot built from HEAD plus that task's lines, not the working copy: the other coder can
  write between the check and `git add` (P2-01's commit picked up P2-02's export line).
- The orchestrator must always have a running agent or a next launch queued. When an agent finishes, check
  `ListAgents` and the review files, then launch the next step at once.
- Do not run `python`/`python3` on this host (P2-06, P2-07): heredoc invocations hung on stdin. Prompts say "do not
  use python"; use the Edit tool or `node -e` instead.
- After a usage-limit stop (HTTP 429), resume the same agent with SendMessage once the limit resets; its edits are
  in the working tree. Check `git status` first.
- A web-only task can run alongside one server task (P2-16 with P2-19). The web coder skips `npm run verify` and DB
  tests (runs `npm test -- src/web`, lint, typecheck, build), does not touch `package.json`, `src/server/**` or
  `docs/decisions.md`, and writes decisions to `.agents/notes/<id>-decisions.md`. The orchestrator merges them and
  runs the full verify before committing, using `approve.sh <id> "<msg>" <paths...>`.
- Two web tasks that both edit `router.tsx` or `global.css` cannot be committed separately without a broken
  intermediate state; commit them together with `approve.sh P2-21,P2-24 "<msg>"` (P2-21/P2-24).
- Web coders that skip `verify` must still run `npx prettier --check src/web` (P2-24 failed verify on formatting only).
  Coders put scratch scripts in the OS temp dir, never in `.agents/` or the repo.
- After editing acceptance criteria in `docs/plan.json`, run `node .agents/sync-plan-md.cjs "$(pwd)"` so
  `docs/plan.md` carries the same text (it drifted by 25 carry-overs before P2-12).
- Fold small review findings into later tasks' acceptance criteria in `docs/plan.json` ("Carry-over from the
  P2-0x review: ...") instead of extra fix rounds, unless the fix is cheap and the code is still uncommitted.

## Loop (all recipes)

Input: an ordered list of task ids of one tier, from `docs/plan.json`.

1. Reset `.agents/batch-status.json` to `{"recipe": "<name>", "tasks": [...], "approved": [], "attempts": {}, "done": false}`.
2. Take the first task not in `approved`. Launch the coder with the coder template (`{{TASK_ID}}`, `{{TASK_JSON}}`, and on retries `{{REVIEW_FILE}}`).
3. Launch the reviewer(s) with the reviewer template. A reviewer is always the last step of a round. It writes
   `.agents/reviews/<task-id>-review.md` and `.agents/reviews/<task-id>-verdict.json`
   (`{"task": "<id>", "approved": true|false, "high": n, "medium": n, "low": n}`).
   The complex recipe writes `<task-id>-review-a.md` / `-verdict-a.json` and `-review-b.md` / `-verdict-b.json`, then the
   orchestrator merges them into `<task-id>-verdict.json` (approved only if both approved).
4. Approved (zero HIGH and zero MEDIUM): orchestrator sets the task's `status` to `done` in `docs/plan.json`, updates
   `docs/progress.md`, and commits with `git commit -s` and a Conventional Commits message. Add the id to `approved`.
5. Not approved: increment `attempts[<id>]` and go back to step 2 with the review file.
   - After 3 failed reviews, raise the coder's effort one level (low → medium → high → xhigh). Never move coding to Opus.
   - After 5 failed reviews, split the task or rewrite its brief in `docs/plan.json`.
6. Iteration limit: 4 rounds per task. If still making progress at the limit, extend once by up to 3 rounds. Otherwise
   stop, mark the task `blocked`, and record unresolved findings under "Known issues" in `docs/progress.md`.
7. When every task is in `approved`, set `"done": true`. That is the stop condition.

## Coder template

```
You are the coder for task {{TASK_ID}} of Anson, an open-source self-hosted agentic scrum master.
Repository: C:\Users\admin\Documents\anson (Windows; Git Bash and PowerShell available).

Read: AGENTS.md (engineering rules) if it exists, the task below, and only the parts of docs/design.md and
docs/requirements.md the task references. Read existing code only as needed for this task.

Task:
{{TASK_JSON}}

{{#if REVIEW_FILE}}This is a fix round. Read {{REVIEW_FILE}} and fix every HIGH and MEDIUM finding; fix LOW ones when cheap.{{/if}}

Run every command in the foreground (no background shells); wrap long commands with `timeout`.

Do:
- Implement the task with tests that check behavior (no snapshot tests; mock at module or HTTP boundaries; never call a
  real model provider or other outside service in unit tests).
- Run the task's verification commands and make them pass. Also run `npm run lint` and `npm run typecheck` if they exist.
- Stay within the task's files unless a small change elsewhere is required; say so in your summary.
- Never pause to ask the user. If you must decide something, state the assumption, append it to docs/decisions.md
  (date, decision, one-line reason), and continue.
- Do not commit, do not touch docs/plan.json or docs/progress.md, and never run destructive git commands.
- Nothing outside the repository folder may be modified (installing npm packages into the repo is fine).

Reply in under 150 words: files changed, verification commands run and their result, assumptions made.
```

## Reviewer template

```
You are an independent code reviewer for task {{TASK_ID}} of Anson. Repository: C:\Users\admin\Documents\anson.
You did not write this code. Review the uncommitted changes (`git status`, `git diff`, and new files) against the task:

{{TASK_JSON}}

Also check against AGENTS.md and the parts of docs/design.md and docs/BRIEF.md the task touches.

Verify by running things: run the task's verification commands yourself, plus `npm run lint` and `npm run typecheck`
if they exist. Reading code alone is not verification. Do not modify source files.

Severity:
- HIGH: an acceptance criterion is unmet, a verification command fails, a security or privacy rule is broken (secrets in
  logs or responses, missing permission check, DELETE by the runtime role, retro author leaked), or data can be lost.
- MEDIUM: a real bug or missing test for specified behavior, a contradiction with the design or brief, `any` types,
  or a rule in AGENTS.md broken.
- LOW: style, naming, small cleanups.

Write {{REVIEW_FILE_OUT}} (findings with severity, file:line, and a concrete fix) and {{VERDICT_FILE_OUT}} containing
exactly {"task": "{{TASK_ID}}", "approved": <true if high == 0 and medium == 0>, "high": n, "medium": n, "low": n}.
Never pause to ask the user. Reply in one line: the verdict JSON.
```
