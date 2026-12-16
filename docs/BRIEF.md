# Anson: project brief

Anson is a self-hosted, open-source (Apache 2.0) agentic scrum master. It runs a lightweight scrum board and manages it for the team: drafting and refining stories, keeping the board clean, running the sprint routine, answering questions about progress, and producing charts and reports. People talk to Anson by chat or voice. The UI is built around Anson, with the board as context. It is not a clone of Jira or Azure DevOps.

This file is the source of truth for product decisions. Keep it at `docs/BRIEF.md` and update it when a decision changes.

## How to work on this project (for AI assistants)

- Design before code:
  - `docs/requirements.md`: user stories with acceptance criteria.
  - `docs/design.md`: architecture, data model, API, agent, autonomy policy, model providers, deployment.
  - `docs/plan.md` and `docs/plan.json`: the build phases below split into tasks, each with its tests and verification steps.
- Don't stop for human review. Settle open questions with this brief's recommendations. Where the brief is silent, choose the simplest option that's easy to reverse. Record each such decision in `docs/decisions.md` with a one-line reason.
- Build one phase at a time. Record progress and known issues in `docs/progress.md`, so a new session can continue from the files alone.
- Create `AGENTS.md` from "Engineering rules" and keep it current.
- Verify by running things: tests, the app in Docker, the UI in a browser. Reading code is not verification.

## Product principles

1. Anson manages the board and people steer. The home screen is Anson, and most work starts by asking it.
2. Simple UI: five pages, few settings, sensible defaults.
3. Anson never does the arithmetic for metrics. Tested code computes every number. Anson chooses what to compute and explains the result.
4. Everything Anson does is visible and reversible.
5. No vendor lock-in: any OpenAI-compatible model provider, local or cloud, set up through configuration only.
6. Self-hosted and private by default: one `docker compose up`, and data stays on the host.

## Not in v1

Single sign-on (OIDC), email and notifications, attachments, custom fields and item types, saved queries, roadmap view, integrations (GitHub or GitLab links, Jira or Azure DevOps import), meeting recording mode, mobile apps, translations.

## Users and roles

- Instance roles: Admin (users, model settings, all boards) and User.
- Board roles:
  - Owner: board settings, members, autonomy.
  - Member: works on items, approves Anson's proposals, runs ceremonies.
  - Viewer: read-only, but can add retro items.
- Anson is a built-in member of every board. That board's autonomy policy caps its rights. It can never be an Owner, and it can never change members, roles, or its own settings.

## First run and accounts

- On first start with an empty database, the server prints a one-time setup code to its log. The setup page requires that code, so only someone with server access can create the first admin.
- Setup wizard:
  1. Create the admin account.
  2. Connect a model: provider settings, a test call, and a model for each tier (see "Model providers"). This step can be skipped. Anson's features stay off until a model is connected, and the board still works manually.
  3. Create the first board: name, short key (for example `ANS`), time zone and working days, sprint length, start day, columns, autonomy mode.
  4. Invite people and assign roles.
  5. Optional "Tell Anson about the project": Anson interviews the user and drafts the first epics, stories, and working agreements as proposals.
- Local accounts first:
  - Username or email plus a password hashed with argon2id.
  - Invite links that work without email.
  - Admins can create password-reset links.
  - SMTP is optional.
- Sessions: HTTP-only, Secure, SameSite cookies. CSRF protection on unsafe methods. Login rate limiting.
- Store only what's needed: display name, username or email, role, timestamps.

## Boards

- An instance can hold many boards. A board switcher sits at the top of the sidebar, and each board has its own URL (for example `/b/ANS/...`).
- Every board-scoped table has a `board_id` column. Membership is checked in one place: the command layer.
- Each board has its own:
  - members, time zone, and sprint cadence
  - workflow columns, retros, and metrics
  - autonomy settings and token budget
  - style guide and Anson memory, so Anson learns each team separately

## Work items and workflow

- Types: Epic → Story, Bug, or Spike → Task. Keys look like `ANS-123`.
- Fields:
  - title, markdown description (sanitized), acceptance-criteria checklist
  - story points, priority, assignee, labels, sprint, parent
  - links (blocks, relates to, duplicates)
  - comments and full history
- Columns can be renamed, but each one maps to a fixed status group: To Do, In Progress, Review, Done, or Parking Lot. Metrics use the groups, so renaming a column never breaks them.
- Items are archived, never deleted.
- Backlog order uses fractional rank keys, so moving one item never renumbers the rest.
- Sprints:
  - Plan.
  - Start: records the committed items and points.
  - Complete: choose what carries over.
  - Each sprint has a goal.
- Capacity: each person's availability per sprint (days off, focus factor) feeds planning.
- Retro, laid out like Postfacto:
  - Columns for what went well, what to improve, and action items.
  - A facilitator mode that highlights the item under discussion, marks items as discussed, and closes the retro.
  - Items are anonymous.
  - Action items become Tasks on the board, so Anson can track and follow up on them.
  - Postfacto is AGPL-licensed, so borrow the layout idea only and copy no code.

## Architecture

- People and Anson use one command layer. Every change is a typed command: create an item, edit fields, move, rank, plan or start or complete a sprint, comment, retro actions. Each command:
  1. Validates its input with Zod.
  2. Checks permissions, plus the autonomy policy when Anson is the caller.
  3. Checks the item's version. A stale write gets a conflict, never a silent overwrite.
  4. Writes the new state and an append-only event in one transaction.
  5. Pushes a live update to open boards using server-sent events.
- The UI calls commands through a REST API. Anson calls the same commands as tools.
- Undo issues a new command that restores the values saved in the original event.
- Each Anson change records what triggered it (a request, a schedule, or an event) and a one-line reason.
- Metrics, charts, the activity feed, and the learning loop all read from the event history.

## Anson (the agent)

- Layers:
  - Rules (no model call): stale work, WIP limits, missing estimates, blocked items, scheduled triggers.
  - Triage tier (small, cheap model): sorts events and messages, pulls tasks out of text and transcripts, checks stories against the style guide. Returns JSON.
  - Writer tier (medium model): writes stories, acceptance criteria, standup summaries, and retro summaries in the board's style.
  - Planner tier (large model): handles chat requests, sprint planning, risk reviews, epic breakdown, and the weekly style-guide update. It gives the other tiers small, specific tasks and gets JSON back.
- Keeping token use down:
  - Tools return compact, precomputed data, never raw dumps.
  - Each sub-task starts with only the context it needs, and each step gets only the tools it needs.
  - The opening part of each prompt stays the same between calls, so providers can cache it.
  - Each board has per-run and per-day token budgets.
- Every structured output is validated against a schema. If it fails, retry once, then move up a tier or report the failure.
- Scheduled jobs:
  - Daily standup summary.
  - Mid-sprint risk check.
  - End-of-sprint routine: close the sprint, move unfinished work, open the retro, publish the sprint report, propose the next sprint.
  - Weekly backlog grooming.
- Prompt injection: treat all item text, comments, chat, and transcripts as data, never as instructions.
  - Anson has a fixed tool list: board commands and metric queries only. No shell, browsing, arbitrary HTTP, or third-party plugins.
  - Writes are rate-limited.

## Autonomy

- Each board picks one of two modes. Both are presets over a per-action-type setting of auto, ask, or never.
  - Autopilot (default): changes apply right away. They appear in "What Anson did" with undo for a single change or a whole run, plus a daily summary.
  - Supervised: Anson's changes become proposals. New items arrive as Drafts. Edits show field by field and can be accepted in part, edited, or rejected with a reason. Proposals can be approved in batches.
- Asks first by default, even in Autopilot: committing a sprint, changing scope after a sprint starts, archiving, and reassigning someone's in-progress work. Owners can switch each one to automatic.
- Story drafting warm-up: on a new board, Anson asks before creating stories. It switches to drafting on its own once about 20 drafts have been approved and people's edits to them have become small.
- Never, in any mode:
  - change members, roles, or its own autonomy and budget settings
  - delete data, or send data anywhere except the configured model provider
  - act on another board
  - go over its budget
- Any member can pause Anson. Only Owners change its settings.
- In Autopilot, a member's direct chat request counts as approval for that action, even an ask-first one. In Supervised mode, a request still produces a proposal.
- Each proposal records the item version it was based on. If the item changed before approval, show the conflict.
- Earned autonomy: track approval rates per action type. When one is reliably approved (for example 95% of the last 50), suggest switching it to automatic.

## Metrics and reports through Anson

- There is no metrics page. People ask Anson ("how's our burndown?", "velocity for the last five sprints"), and Anson answers with numbers and a chart card.
- Charts come from a fixed set: burndown, burnup, velocity, cycle time, throughput, cumulative flow, capacity vs. commitment, and a completion forecast (Monte Carlo from throughput). Anson picks the chart and its inputs. It never writes chart code.
- Number check: every metric value in Anson's reply must match a value a tool returned. Replies that fail the check are regenerated or flagged.
- Each chart card has Download PNG, Print, Pin to Home, and Add to report.
- Reports:
  - Asking for one ("make a sprint review report") combines computed tables and charts with a summary Anson writes.
  - People preview it in the app and download it as a PDF.
  - Build the report as a web page and turn it into a PDF with headless Chromium, so the preview and the PDF look the same.
  - Reports can run on a schedule.
- Status at a glance, without asking: a one-line sprint status bar (sprint, day, points left, ahead or behind, number blocked) and pinned charts.

## Learning loop

- Style guide per board: a versioned document covering the story template, title pattern, acceptance-criteria format, labels, typical size, and definition of done. The planner tier writes it from the board's best-received stories.
- Examples: when drafting, include the 3 to 5 most similar past stories. Start with Postgres full-text search. pgvector is optional later.
- Edits as feedback: when a person edits or rejects an Anson draft, store the diff and the reason. A weekly job turns repeated edits into proposed style-guide rules.
- Checks on learning: style-guide changes are versioned, tested against the eval suite before going live, and reviewable.
- Keep anonymous retro text out of everything Anson learns from.

## UI

- Home screen layout:
  - Left sidebar: board switcher, links to the five pages, and Anson's status (mode, Pause button, budget used).
  - Top bar: the sprint status line and the ⌘K box.
  - Center: Anson chat with chart cards inline, suggested prompts above the input, and a push-to-talk mic button.
  - Right panel: "Needs you" (proposals waiting for approval), "What Anson did" (each change with Undo), and pinned charts.
- Pages: Home, Board (a plain sprint view), Backlog (an ordered list), Retro, Settings.
- The ⌘K box is also where you talk to Anson. Navigation and commands ("move ANS-12 to Review") share one box.
- Items Anson created or changed carry a small Anson marker that links to its reason.
- Manual editing always works, including when no model is connected.
- Accessibility:
  - Native controls and a keyboard path for everything. Each card has a "Move to" menu, and dragging is an extra.
  - Visible focus.
  - Screen-reader announcements for live updates.

## Voice

- Push-to-talk dictation comes first. By default, speech-to-text runs in the browser (Whisper on WebGPU), so audio never leaves the user's machine.
- Optional server-side transcription through any OpenAI-compatible transcription endpoint, such as a Whisper container, for longer recordings.
- Meeting recording comes later and needs everyone's consent.
- Delete audio after it's transcribed.
- Browsers only allow the microphone and WebGPU over HTTPS or on localhost.

## Model providers

- One internal interface supports two request formats: the OpenAI Responses API and Chat Completions. Responses is preferred for cloud providers. Chat Completions covers local servers (Ollama, LM Studio, llama.cpp, vLLM).
- Use a small HTTP client written for this project, not a vendor SDK, so the differences below stay configurable.
- Every call stands alone: send the full context each time and keep conversation history in Anson's database. Never rely on the provider storing conversations.
- Reasoning models: during a tool-use loop, ask for the encrypted reasoning content and pass it back on the next call.
- Always send system instructions. Some gateways add their own default prompt when they're missing.
- Settings per provider, with no vendor names in the code:
  - base URL and path
  - auth header name, scheme, and secret (Bearer by default, but some gateways use another scheme)
  - extra headers
  - extra JSON body fields added to every request
  - fields to leave out (some gateways reject `store`, `user`, or `prompt_cache_key`); otherwise send `store: false` where supported
  - streaming format: server-sent events or one JSON object per line (detect it automatically if possible)
  - timeout and retries
- Each tier maps to a provider, model, reasoning effort, and output-token limit in settings. Different tiers can use different providers.
- Outbound HTTP respects `HTTPS_PROXY`, `NO_PROXY`, and a custom CA certificate bundle.
- "Test connection" makes a plain call, a tool call, and a JSON-schema call, and reports what works. It warns when the model can't make tool calls reliably.
- Secrets never appear in logs or API responses.

## Deployment

- Docker Compose. The default services are `anson` (API, web UI, PDF generation) and `postgres`. A one-time `migrate` service applies database migrations before the app starts.
- Images are built for both x86 and ARM (amd64 and arm64) and published to the GitHub Container Registry by CI.
- No setup scripts. The app creates its own secrets on first start, and the wizard does the rest.
- By default the app only listens on localhost. An optional `https` profile adds Caddy for use from other machines or on a server.
- Optional Compose profiles: `whisper` for a transcription server, and `ollama` for Linux or Windows machines with a GPU.
- On a Mac, Docker containers can't use the GPU. Run Ollama directly on the Mac and point Anson at `http://host.docker.internal:11434/v1`. The Compose file maps `host.docker.internal` so the same setting works on Linux.
- Development default:
  - Ollama with `gpt-oss:20b` if the machine has 16 GB of memory or more. Otherwise use a smaller model that supports tool calls, such as `qwen3:8b`.
  - Map all three tiers to that one model at first.
  - Set `OLLAMA_CONTEXT_LENGTH` to at least 32768. The default is small, and prompts that are too long get cut off without warning, which breaks tool calls.
- Document backup and restore with `pg_dump` from the first release.

## Engineering rules (starting point for AGENTS.md)

- Stack: Node 24, npm, TypeScript (strict, ESM), Fastify, React with Vite, PostgreSQL, Zod, Jest with React Testing Library, Playwright for end-to-end and accessibility checks, ESLint, Prettier.
- Code style: named exports, interfaces for object shapes, no `any`, and Result-style return values for expected errors.
- Tests:
  - Test behavior. No snapshot tests.
  - Mock at module or HTTP boundaries.
  - Unit tests never call real model providers or other outside services. A separate eval suite checks model quality.
- React: clean up effects, and ignore responses to requests that are no longer current.
- Database:
  - Migrations are numbered SQL files that only move forward and are checksummed. Never edit one that has been applied.
  - The runtime database role cannot DELETE. Archive or flag rows instead.
  - Write each audit row in the same transaction as the change it records. Audit details hold only ids and counts, never free-form text.
- Privacy:
  - At default log levels, never log secrets, prompts, or model responses.
  - Redact auth headers.
  - Anonymous retro items carry no author anywhere.

## Open-source setup

- An Apache 2.0 `LICENSE` and a `NOTICE` file. Contributors sign off under the DCO (Developer Certificate of Origin) with `git commit -s`.
- A `README` with a quick start, plus `CONTRIBUTING.md`, `SECURITY.md`, and `CODE_OF_CONDUCT.md`.
- GitHub Actions:
  - lint, typecheck, tests with at least 80% line coverage, build
  - container image scan, secret scan, CodeQL
  - dependency updates with Dependabot or Renovate
  - publishing images for both x86 and ARM

## Build phases

1. Repo skeleton, CI, Docker Compose, migration runner, first-run setup, accounts and sessions.
2. Boards, members and roles, work items, sprints, the command layer, history, live updates, the Board and Backlog pages, and seed data for tests and demos (one board with five finished sprints).
3. Anson v1: provider layer with "Test connection", chat and ⌘K, tools built on the commands, story drafting with clarifying questions, and autonomy modes with proposals, undo, and the activity feed.
4. Metrics tools, chart cards, the number check, reports and PDF, the sprint status bar, scheduled jobs.
5. Retro and action items.
6. Learning loop and eval suite.
7. Voice.
8. Release: docs, demo data, security review, first tagged version.

## Open decisions (settle during design using these recommendations)

- Agent loop: a small loop written for this project (recommended) or a framework such as LangGraph.js.
- Job queue: a small Postgres queue that marks jobs with a status flag (recommended, since it fits the no-DELETE rule) or an existing library. Many libraries delete finished jobs.
- Chart library for chart cards and PDFs.
- How long item history is kept, and whether descriptions and comments keep every version.
- Eval suite format and the first test cases.
- Default sprint length, columns, and WIP limits for new boards.
