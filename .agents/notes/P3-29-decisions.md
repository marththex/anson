# P3-29 decisions (2026-12-25)

- 2026-12-25: The wizard conversation reuses `createChatService` with a `thread: 'chat' | 'wizard'` option (wrapped by `createWizardService`) instead of a second service; reason: busy guard, streaming, cancel, timeouts and local replies stay identical and tested once.
- 2026-12-25: A chat service answers only `chat` threads and the wizard service only `wizard` threads (404 otherwise); reason: a chat run may apply on Autopilot, so a wizard thread must never be answerable through the chat route.
- 2026-12-25: `GET .../anson/conversations` lists only `kind = 'chat'` threads (was `<> 'board'`); reason: the interview thread belongs to the wizard, not the chat sidebar.
- 2026-12-25: No migration: `anson_conversations.kind` already allows `wizard`; `insertConversation` got an optional `kind`.
- 2026-12-25: Forced proposals are `Actor.forceProposal?: true`, set in `run.ts` `toolContext().commandContext` only when `task.name === 'interview'`; reason: derived from server-built task, unreachable from model, request or API (strict bodies verified by test).
- 2026-12-25: A forced proposal still blocks on a paused board, on a `never` action type and on a command with no action type; reason: "ignores the matrix" in 8.2 is read as ignoring ask/auto and the mode, while an Owner's explicit `never` and the pause stay stronger (fail closed). Deviation to confirm: design 8.2 says "ignores the matrix".
- 2026-12-25: A "question" = a `?`/`？` ending a sentence (followed by whitespace, closing quote/bracket or end; consecutive marks once; not in URLs), counted by `countQuestions` in the stored assistant text of the thread plus the run's own replies; reason: counts what the person sees, not turns, and the stored text is the single source of truth.
- 2026-12-25: Over the cap, a final reply is not stored, is re-asked once with an instruction, and a second over-cap reply is cut after the last question that fits (or replaced by a fixed sentence when nothing remains); non-final replies (with tool calls) are cut without re-asking; reason: enforced in code, bounded to one extra step, nothing over the cap is ever stored or shown.
- 2026-12-25: The interview task does not stream (`stream:false`); reason: a re-asked or cut reply would show text that is then taken back. The client reads the stored reply after the `message` frame.
- 2026-12-25: Who may run it: board Owner (an instance Admin acts as Owner); a non-Owner member gets 403; reason: the interview proposes board work and only Owners/Admins run setup (REQ-ACC-09, design 5.2 wizard is admin-only).
- 2026-12-25: One wizard conversation per person and board (second start returns the existing one); no restart endpoint; reason: the cap is per interview and a restart would reset it; a restart can be added with the UI task.
- 2026-12-25: Stream and context helpers moved from `api/anson-chat.ts` to `api/anson-stream.ts` and shared with `api/anson-wizard.ts`; behavior unchanged.
- 2026-12-25: Paths under `/api/boards/:key/anson/wizard...` (design 5.2 lists none for the interview); registered in `api/registry.ts` (reads `READ`, writes `ANSON_LOG`). Rate limit: the chat's `ansonMessage` (20/min per user).
- 2026-12-25: The wizard UI step is P3-32 (and e2e P3-39); not in scope here.

## Review A round 1 fixes (2026-12-25)

- 2026-12-25 (M1): New migration `0008_wizard_interview.sql`: partial unique index `(board_id, user_id) WHERE kind='wizard' AND archived_at IS NULL` (it first archives all but the oldest live interview of a person, so it applies to a database the earlier race touched); `insertWizardConversation` does `ON CONFLICT DO NOTHING` then re-selects, in one transaction that takes no lock but the insert's own; reason: 30 parallel starts made 19 interviews.
- 2026-12-25 (M1): `questionsAsked(db, boardId, userId)` counts the assistant replies of every wizard conversation of the person on the board, archived ones included; reason: a second or archived thread must not get a fresh cap.
- 2026-12-25 (M2/L1/L2): `countQuestions`/`cutQuestions` are one linear scan (`scan`): a run of `?`/`？` is one question unless inside a URL (`://` earlier in the word) or followed by a letter, digit, `_`, `=`, `&`; punctuation after it (`?!`, `?:`, `?—`) no longer hides it; sentence ends ignore URLs and a `.` inside a word; no NFKC, so `cutQuestions` returns the original characters. Tests with 200k-character inputs finish under 500 ms.
- 2026-12-25 (L3): `cancelRun` joins the conversation kind and answers 404 for a run of the other kind, on both routes.
- 2026-12-25 (L4): The interview's `create_item` forbids `parentKey` in code (`task-limits.ts`, `not_allowed`) and the prompt says to name the epic in the description; reason: a proposed epic has no key yet.
- 2026-12-25 (L5): `POST .../wizard/conversation` answers 201 for a new interview and 200 for the existing one (`WizardService.start`); added a test for the cut of a non-final reply with a tool call.

## Review A round 2 fixes (2026-12-25)

- 2026-12-25 (M3): A fullwidth `？` always counts (also before a letter, so CJK questions without spaces are counted); an ASCII `?` is exempt only inside a URL word or when it starts a query string (`?name=`, `?&`, `?=`); `ready?Yes` counts. Still one linear scan (the `name=` look-ahead consumes word characters that no later mark run revisits). Same scan serves `cutQuestions`.
- 2026-12-25 (L7): Tests for the CJK and `ready?Yes` cases, query strings and a URL `?` followed by a space ("https://x.com/page? now"), and an integration test that runs the 0008 SQL on duplicate live interviews (oldest stays live, others archived, index created).
