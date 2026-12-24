# P3-11 review A, round 2 (delta check)

**Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW (both open, neither blocks).**

## What I ran

- `npx jest src/server/providers src/shared/providers test/integration/providers-api`: 16 suites, 1679 tests, all pass.
- `npm run typecheck` (server, web, test): clean.
- `eslint` on the changed and new files, and `prettier --check` on `src/shared`, `src/server/providers`, `src/server/api`, the integration test and `.agents/notes`: clean.
- `npm run check:test-leftovers`: "No test leftovers."
- A probe script (scratchpad, not in the repo) with about 40 URL, credential-key and header inputs against the new rules.
- 29 mutations on a copy of the repo outside the repo folder (deleted afterwards; the `node_modules` junction was removed with `rmdir`, and the repo's `node_modules` is intact). 27 were killed; the 2 survivors are explained under L2.

## My round 1 LOWs

- **L1 (decisions.md): still open.** `docs/decisions.md` is unchanged, and the `modelConnected` definition is only in `.agents/notes/P3-11-decisions.md`. The coordinator must merge the notes before the commit.
- **L2 (stale provider check untested): fixed.** Removing the provider `updated_at` check on capabilities is killed by 2 tests (`cap-stale`).
- **L3 (tier results stored after a provider edit): fixed.**
  - `Learned.testedAt` carries the provider's `updated_at` from the start of the test, and `persist` skips such a tier with `provider_changed`. A remapped tier gets `tier_changed`.
  - The provider test returns `notStoredReason`.
  - Dropping the check is killed by 2 tests.
- **L4 (lock order and window rule untested): mostly fixed.**
  - `persist` now locks the providers of the learned tiers as well (probe-only has no provider report). Dropping that part is killed. A NOWAIT test shows a tier test holding the lower id while it waits on the higher one.
  - `ORDER BY id DESC` is killed (run twice).
  - The changed-window rule (`window`) is killed.
  - See the open note on removing `ORDER BY` below.
- **L5 (`lockActor` and `scrub` untested): fixed.** Both mutations are killed. New tests demote and deactivate the admin and call every writing service method (all give `forbidden`, no audit rows), and a client report that holds the registered key comes back masked.
- **L6 (credential words): fixed, and the new rule checks out.**
  - Words are checked, then the run-together key with `-`, `_`, `.` removed.
  - Refused in my probe: `accesstoken`, `ACCESSTOKEN`, `secretkey`, `clientsecret`, `bearertoken`, `passwordHash`, `access_key`, `aws_secret_access_key`, `X_API_KEY`, `my_cache_key`, `cache_key_secret`, `apikey`, `key`, `token`, and a nested `stop.token`.
  - Allowed: `max_tokens`, `tokens`, `monkey`, `prompt_cache_key`, `PromptCacheKey`, `session_id`.
  - `NON_SECRET_KEYS` is exact-match on the normalised key, so it is not a loophole: `my_cache_key` and `cache_key_secret` are still refused. Removing `prompt_cache_key`, the joined suffix or the joined parts is each killed.
- **L7 (extraBody key order): fixed.** `canonicalJson` compare; the mutation back to `JSON.stringify` is killed.
- **L8 (port flags a remapped tier): fixed.**
  - The ports get `{model, baseUrl, path}`, and the `UPDATE ... FROM model_providers` writes only when the tier's model and the provider's base URL and path match the rejected call.
  - Dropping any one of the three conditions is killed. Sending a wrong `path` or `model` from `model-client.ts` is killed.
  - The join reads the provider without a row lock, so the ports still take only the tier row (no new cycle with `persist` or the tier PUT).
  - The port argument is additive: a handler that takes only the tier still works.
- **L9 (small items): fixed or reasonable.**
  - Tiers are returned triage, writer, planner (killed).
  - `extraBody` and `extraHeaders` field paths stop at the field name (killed), so a secret pasted as a key is not echoed.
  - Latin-1 header values only (killed).
  - The "separate tests replace each other" limitation stays documented in the notes.

## The rest of the delta

- **Persist.** Locking is correct: actor user, then providers (reported plus learned) in ascending id, then tiers by name. The tier loop checks tier remap first and the provider `updated_at` second. A provider that is not locked (`provider === undefined`) is also treated as changed. The result write never moves `updated_at`, so the next test is not affected. Callbacks stay free of side effects.
- **Archived provider.** A provider test on an archived provider is 409 `invalid_state` before any decrypt or outbound call (killed).
- **Base URL.**
  - Refused in my probe: `http:///v1`, `http:\\h`, `.`, `%2e` and `%2E%2e` segments, and `;key=1` in the base path. `HTTP://H:80/V1/` still normalises to `http://h/V1`.
  - `http://h\@evil/v1` still becomes `http://h/@evil/v1`, which is consistent with what the client calls.
  - The empty-authority, dot-segment and matrix mutations are each killed.
- **`extraBody`.** The walk is iterative with depth 16 and NUL and lone-surrogate checks; depth, string and key mutations are killed.
- **Headers.** `Content-Type`, `Content-Encoding`, `Accept-Encoding` and `Expect` are now reserved (the `Content-Type` mutation is killed).
- **Disconnect tests.** The `watched` wrapper makes the run awaitable, so the old vacuous test is now real: a mutation that never aborts is killed by 2 tests.
- **Security, logging, audit.** No regression. Audit schema and details are unchanged except the earlier optional `reason` and `bySystem`.

## Findings

No HIGH and no MEDIUM.

### L1 (open). `docs/decisions.md` lacks the `modelConnected` definition
- Acceptance line 5. The coordinator merges `.agents/notes/P3-11-decisions.md` into `docs/decisions.md` before the commit.

### L2 (new). Removing `ORDER BY id` in `persist` is caught only by chance
- Where: `service.ts` `persist`, the `SELECT ... FROM model_providers WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE` statement.
- Problem: the provider id list is also sorted in JavaScript, so two mechanisms are redundant. Mutating only the JS sort survives, which is fine. Removing only the SQL `ORDER BY` also survived in my run, because without it the rows come back in physical order, which matches ascending order half the time. A reversed order (`ORDER BY id DESC`) is killed every time.
- Fix (optional): in the lock-order test, create the two providers in an order where the lower id is physically second (retry the creation until `a.id > b.id`), or add an assertion on the statement's order. This is a hardening of a test, not a code defect.
