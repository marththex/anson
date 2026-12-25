# P3-29 review A (round 1)

Verdict: **not approved** (0 HIGH, 2 MEDIUM, 5 LOW).

Verified by running things: `npm run verify` exit 0 (192 suites, 6694 tests, lint, typecheck, build);
`npx jest test/integration/interview src/server/anson/tasks/interview src/server/commands/autonomy`
167 passed; `npm run check:test-leftovers` clean. 14 mutants in a copy outside the repo (no
forceProposal in the loop, no kind check, cap pass-through, resolver ignoring the flag, chat list of
all kinds, no reuse of the wizard thread, no re-ask, `asked: 0`, owner check off, `never` bypass, no
fixed sentence, cut off by one, streaming on, `questionsAsked` zero): all killed. Two probes of
my own (below) found the two MEDIUM issues. The repo was not modified; the copy and its
node_modules junction were removed.

## MEDIUM

### M1. Question cap is reset by concurrent `POST .../wizard/conversation` (several interviews per person)
`src/server/anson/chat.ts:604-613` (SELECT-then-INSERT, no lock, no unique index in
`migrations/0006_anson.sql`) and `src/server/anson/chat.ts:406` (`questionsAsked` counts one
conversation only).
Scenario (reproduced in a scratch copy with the real app and DB): 30 parallel
`POST /api/boards/DEMO/anson/wizard/conversation` by the same Owner returned **19 distinct wizard
conversations**. The message route accepts any wizard conversation id of the person, and the cap is
counted per conversation, so each extra conversation gets a fresh 8 questions. This contradicts
"one live interview per person and board; no restart; a restart would reset the cap" in the
decisions note and in the design paragraph, and the test only covers a sequential second start.
Fix (either, ideally both): (a) count questions over all `wizard` conversations of this person on
this board (join `anson_conversations` on `board_id`, `user_id`, `kind = 'wizard'`), which also
covers archived ones and needs no migration; (b) a forward-only migration with a partial unique
index `(board_id, user_id) WHERE kind = 'wizard' AND archived_at IS NULL` and `ON CONFLICT DO
NOTHING` plus re-select in `createConversation`. Add a test that fires several starts with
`Promise.all` and asserts one id, and one that asks 8 in conversation A and then gets 0 left in B.

### M2. `countQuestions` / `cutQuestions` regex is quadratic on a run of `?`
`src/server/anson/tasks/interview.ts:58`: `[?？]+(?=[\s...]|$)`. For a run of n question marks
followed by a character that is not whitespace, a closer or the end, the engine retries every
start position and every shorter length (the lookahead fails on each, because the next character is
another `?`): O(n^2). Measured with the exact pattern: `'?'.repeat(20000)+'x'` 263 ms,
50000 -> 1.6 s, so 200k -> about 26 s of blocked event loop (the same string with a trailing
space or at end of text is instant). `countQuestions` runs on every model reply
(`run.ts gateQuestions`) and on every stored reply of the thread (`questionsAsked`), so one
degenerate model reply ("?????..." up to the output limit, or a user who asks the model for it)
stalls the whole server, not only the interview.
Fix: make the match start only at the start of a run, e.g. `(?<![?？])[?？]+(?=[\s...]|$)` (linear),
or collapse runs first (`text.replace(/[?？]{2,}/gu, '?')`, linear) before matching. Add a test
with a 200k run of `?` followed by `x` and a time bound (or assert it finishes in well under a
second).

## LOW

### L1. Questions followed by punctuation are not counted
`interview.ts:58`. `?` followed by `!`, `,`, `:`, `;`, `.`, `-`, an em dash or an ellipsis does not
count (`countQuestions('Who are the users?, and the goals?:')` is 0; the unit test even pins
`'Yes?!'` as not a question). A model that writes "...goals?—" or "...users?:" (not adversarial,
just style) gets unlimited questions of that shape. Questions without any `?` cannot be counted by
any code and are left to the prompt, which is acceptable, but this class is cheap to close:
count every `?`/`？` that is not part of a URL-like token (`\S*:\/\/\S*\?`, or `?` directly
followed by a word character or `=`/`&`).

### L2. Cut text can end in a URL's `?` and count one question over the cap
`interview.ts:59,77-79`. `SENTENCE_END` treats any `?`/`.` as a sentence end, including those
inside a URL. `cutQuestions('Visit http://x.com/a?b=1 Who is it?', 0)` returns
`'Visit http://x.com/a?'` (cut in the middle of the URL), and `countQuestions` of that is 1 although
0 were allowed, so `gateQuestions` adds 1 to `questionsAsked` and the thread can total 9. Also the
cut returns the NFKC-normalised text (a fullwidth or compatibility character in the kept part
changes). Fix: find sentence ends with the same URL-aware rule as the counter, and slice the
original string with indices mapped back (or cut the normalised copy only to find the length of the
prefix). The existing test "never leaves more than allowed" does not cover URLs.

### L3. Cross-kind cancel: a chat route can close the row of a live wizard run (and the reverse)
`src/server/anson/chat.ts:717-740`. `cancelRun` is not kind-aware. `POST .../anson/runs/:id/cancel`
(chat service) for a wizard run id of the same person passes the owner check, finds no entry in the
chat service's `live` map and calls `closeRun(... 'cancelled', 'shutdown')` while the wizard
service's loop is still running; the loop's later writes fail closed but the model keeps being
called until it notices. Only the person's own run and only a wasted call, but the "404 across
kinds" rule is not applied here. Fix: join `anson_conversations.kind` in the cancel query and
return not_found when it differs from `threadKind`; add the two 404 tests.

### L4. Prompt asks for `parentKey` to an epic that only exists as a proposal
`src/server/anson/prompts/system.ts:47`. The interview has no read tool and nothing it proposes is
applied, so an epic key does not exist when the stories are drafted. The model either gets
`not_found` or invents a key that may match an unrelated existing epic (the person would see the
parent only in the proposal preview). Suggest: drop `parentKey` from the interview rules (stories
are parented by the person on accept) or say "only if the person named an existing key".

### L5. Minor
- `POST .../wizard/conversation` returns 200, the chat's `POST .../conversations` returns 201; the
  repeat start returns an existing thread, so 200 is defensible, but the first start is a create.
- No test for the non-final reply cut path (text with a tool call over the cap) or for a thread
  with the cap used up that drafts and ends with a `?`. Mutating them is untested.
- `docs/decisions.md` has no P3-29 entries yet (notes are in `.agents/notes/P3-29-decisions.md`,
  as for earlier tasks; the orchestrator merges).

## Focus-area results

1. **Forced proposal.** `forceProposal` is read in exactly one place that sets it
   (`run.ts toolContext().commandContext`, from `task.name`), and one that reads it
   (`autonomy.ts resolveAutonomy`). Every other Actor construction (API commands route, proposal
   accept `proposerActor`, jobs, system) cannot carry it: the HTTP envelope and input are strict (422
   test), tool args are strict schemas that copy named fields, and `proposerActor` rebuilds the actor
   from the stored row without it. A proposal accepted by a person runs as the stored actor with
   `onBehalfOf` and applies (the resolver returns `apply` before the flag is read; unit test "ignored
   for an approved call"). The flag is not stored in proposals or events. The implementation is
   consistent with the orchestrator's decision: the order is person/approved -> paused -> no types ->
   `never` -> force -> matrix. No finding.
2. **Thread separation.** Chat vs wizard send is 404 both ways (tested, mutant M2 killed), the chat
   list is `kind = 'chat'`, other persons/admin get 404, non-Owner 403, 401/CSRF covered, same
   `ansonMessage` bucket. Gap: cancel (L3); a chat `GET conversations/:id` of the person's own wizard
   thread is readable (harmless, own thread).
3. **Cap.** Counted from stored text (client cannot change it), re-ask bounded to one, cut is
   surrogate-safe (output is cut at a BMP sentence mark), budgets and `model_calls` are recorded for
   the discarded reply (`recordReply` runs before `onReply`). Gaps: M1, M2, L1, L2.
4. **No streaming.** Non-streaming interview emits `run`, `message`(user), tool/proposal frames and
   `message` (assistant id) then `done`; chat is unchanged (`cap === undefined` passes the same
   object through).
5. **Memory.** `remember` -> proposal -> `memory.remember` on the approved path; entry kind
   `working_agreement`, board scope from the proposal's board, the Viewer rules are unaffected because
   the wizard is Owner/Admin only. Tested.
6. **Refactor.** `anson-stream.ts` is a straight move: 204 when the client is gone, ping and
   back-pressure, release on close and finished, admin notice (chat.ts) are identical. All P3-27 tests
   pass in `verify`.
7. **design.md.** `git diff --numstat` is 2 insertions, 0 deletions (a blank line and the P3-29
   paragraph); the file is 1602 CRLF lines and 0 bare LF lines; nothing else differs. (Git reports
   LF in the index because of `.gitattributes`, the working copy is CRLF as before.)
8. **Tests.** Behaviour tests through the real app, DB and fake model server; no snapshots, no
   internal mocks, no sleeps; the file passes with the open-handle checks of `verify`;
   `check:test-leftovers` clean. Missing: concurrency (M1), long input (M2), URL cut (L2), cross-kind
   cancel (L3).

---

# Round 2

Verdict: **not approved** (0 HIGH, 1 MEDIUM, 2 LOW). All round-1 findings are fixed except that the
new counting rule introduced (and, for `？`, kept) one blind spot, M3.

Run: `npm run verify` exit 0 (192 suites, 6708 passed, 2 skipped); `check:test-leftovers` clean;
`docs/design.md` still +2/-0 and 0 bare-LF lines. Repro and mutants in a copy outside the repo
(removed, junction removed, `node_modules` intact).

## Round 1 findings re-checked

- **M1 fixed.** 30 parallel starts: 1 distinct conversation, statuses {201 x1, 200 x29}. Migration
  0008 on a DB with duplicates (3 live interviews of one person, 2 chat threads, one already
  archived interview, a second person's interview): the oldest live interview stays, the two
  newer ones are archived (UPDATE, no DELETE), chat threads, the pre-archived row and the other
  person's interview are untouched, the index is created. Empty DB: applied by every test DB.
  `anson_app` can `INSERT ... ON CONFLICT (board_id, user_id) WHERE kind='wizard' AND archived_at IS
  NULL DO NOTHING` (0 rows on conflict) and can archive (`archived_at` update grant). Index name and
  columns match the code and the test. The migration is a new file (forward-only, checksummed by the
  runner); `migrate.int.test.ts` and the rest pass. `questionsAsked` now counts every wizard thread
  of the person on the board (archived included; mutant "live only" killed). There is no test of the
  migration against duplicate rows (I ran it by hand); see L7.
- **M2 fixed.** `scan` is one pass. 200k-character inputs of `?`x then `x`, `? ` pairs, `a?`, URL
  repeats, fullwidth runs, dots and `Is it? ` repeats: 0-10 ms each for count and cut.
- **L1 fixed** for ASCII: `Who?!, why?: when?—` counts 3; `**Who?**`, lists, `?)`, `?"` count;
  `a?b`, `x?y=1`, `https://x.com/a?b=1&c=2` do not; `Really??` is one; `Well... what? Hmm...?` is 2.
  Remaining blind spot: M3.
- **L2 fixed.** No NFKC; `cutQuestions` returns the original characters (checked with emoji);
  a URL's `?` or `.` is not a sentence end.
- **L3 fixed.** Cancel joins `kind` and returns 404 across kinds, both routes (test, mutant killed).
- **L4 fixed.** `parentKey` is forbidden for the interview's `create_item` in `task-limits.ts`
  (`not_allowed`, tested with a story that has a parentKey, mutant killed); the prompt now says to
  name the epic in the description. The refusal text is the common `not_allowed` message of
  `task-limits` (same as for `sprint`/`assignee`); fine.
- **L5 fixed.** 201 for a new interview, 200 for the existing one (tested); non-final cut test added.

## MEDIUM

### M3. A `？` (and a `?`) followed directly by a letter is never counted: CJK questions hide
`src/server/anson/tasks/interview.ts` `scan`: a run of marks is skipped when the next character
matches `/[\p{L}\p{N}_=&]/u`. In Chinese and Japanese the fullwidth mark is followed by the next
sentence with no space, and CJK characters are `\p{L}`. Measured:
`countQuestions('你们的用户是谁？目标是什么？预算呢？')` = 1 (3 asked, only the last counted);
`'誰が使いますか？目標は何ですか？'` = 1 (2 asked); `'Who uses it?Why? And when?Tell me'` = 1 (3
asked). A model replying in the person's language (an Owner writing Chinese or Japanese) gets about
the cap times the number of sentences per message; the cap is silently not enforced for those
languages, and the "enforced in code" acceptance is not met for them. (The round 1 version
failed the same way for `？` followed by text, which I missed.)
Fix: apply the "followed by a word character" exemption only to the ASCII `?` and only when it
looks like a query string (`?` followed by `[\p{L}\p{N}_]+=` or by `&`/`=`, or inside the URL
word); count `？` always, and an ASCII `?` followed by an uppercase letter or a CJK character as a
question. Add unit tests for Chinese, Japanese and `ready?Yes`.

## LOW

### L6. Ternary and code count as questions
`x = a ? b : c` counts 1 (a `?` followed by a space). Over-counting only (conservative, cuts early);
the interview does not produce code. No change needed unless fences are to be skipped.

### L7. Test gaps
- No test runs `0008_wizard_interview.sql` against a database that holds duplicate live
  interviews (the upgrade path the migration exists for); I ran it by hand with the result above.
  A test can drop the index, insert duplicates and execute the file's SQL.
- Mutant "URL rule off" (`://` -> in-URL state) survives: only the word-follow rule is tested, not
  a `?` inside a URL that is followed by a space (`see https://x.com/page? now`).

## Summary
Round 2 approval needs M3 fixed (and ideally L7). Everything else from round 1 holds.

---

# Round 3 (delta check)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 2 LOW).

Run: `npx jest src/server/anson/tasks/interview test/integration/interview` 2 suites, 48 tests
passed. `check:test-leftovers` run at the end (see the report). Full verify not run (the
coordinator's run). Mutants in a copy outside the repo (removed; `node_modules` intact).

- **M3 fixed.** `countQuestions` now gives: `你们的用户是谁？目标是什么？预算呢？` 3, `誰が使いますか？目標は何ですか？` 2,
  `Who uses it?Why? And when?Tell me` 3, `Ready?Yes now` 1; URLs with query strings (`https://x.com/a?b=1&c=2`),
  `?name=1` and `?&` are not counted; round-2 shapes unchanged (`Who?!, why?: when?—` 3).
- **Perf.** New look-ahead (`looksLikeQuery`) stays linear: 200k-character shapes `?`+200k `a`, two
  100k words after marks, `?a` x100k, `?ab=1` x40k, `?&` x100k, `??aaa` x40k, `http://x/` + `?a` x100k,
  `谁？` x100k: 4-14 ms each for count plus cut. Round-2 shapes 3-12 ms.
- **Mutants killed (5/5):** fullwidth treated like ASCII; query `&`/`=` rule off; `name=` rule off; URL
  state off (the round-2 survivor, now killed); migration without the archive UPDATE.
- **L7 fixed.** The 0008 test runs the file's SQL on three live interviews of one person (oldest
  stays live, others archived, index present). If it failed before the SQL ran, the index would stay
  dropped, but each test file has its own database (`createTestDb`, dropped in `afterAll`) and this is
  the last test of the file, so no other test is affected.

## LOW
- **L8.** A URL swallows a question that ends with it: `Are you using https://github.com/foo?`
  counts 0 (the `?` is in the URL word). Rare and fail-open by one question per reply; accept, or
  count a `?` that is the last character of the word.
- **L9.** `a?b` / `file.ts?raw` now count as questions (over-count, conservative). Fine.
