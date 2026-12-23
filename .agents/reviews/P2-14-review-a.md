# P2-14 review (reviewer a)

Verdict: APPROVE. 0 HIGH, 0 MEDIUM, 4 LOW.

## Test results (run by me)
- `npx jest test/integration/api-commands test/integration/isolation --detectOpenHandles`, run twice: 2 suites, 33 tests pass both times, no open-handle warnings.
- `npx jest src/server/api/registry`: 7 pass.
- `npm run verify` (lint, typecheck, tests with coverage, build): 85 suites pass (2096 pass, 2 skipped), build ok.
- `npm run check:test-leftovers`: "No test leftovers."
- Throwaway probe tests were written under `test/integration` and `src/server/api`, run, and deleted. `git status` shows none.

## Evidence by check
1. Reachability and authz
   - Probed on a real board as owner, admin and stranger: `__proto__`, `constructor`, `toString`, `hasOwnProperty`, `valueOf`, `__defineGetter__`, `ITEM.CREATE`, `item.create/`, `item.create%00`, `%20`, `%2F`, `;x`, empty name, `rank.rebalance`, `board.create`, `undo.commentArchive`, `undo.startRevert`. All are 404 `not_found`.
   - `item%2Ecreate` and `item%2ecreate` decode to `item.create`. They run the same command with the same checks (owner 200, stranger 404). That is correct, not a bypass.
   - The registry is a `Map`, so prototype names cannot match. `undo.*` inverses are not registered at all.
   - The role matrix matches design 493 and REQ-BRD-03. Owner-only: `board.*`, `column.*`, `member.*`. `board.restore` is also `requiresAdmin`. Member: `item.*`, `comment.*`, `sprint.*`, `undo.event`, `undo.run`. A viewer gets 403 on `item.create` (tested).
   - Admin non-members act as Owner on every board (design 493, REQ-BRD-03#1). Reads and writes work and the board shows `membershipRole: null`. `GET /api/boards` lists only memberships; `?all=1` is the Admin list. This matches the design.
2. Isolation
   - Real board / unknown / lowercase / NUL / too-long / space / UTF-8 keys, each as non-member, on `GET /:key`, `/members`, `/stream` and `POST /commands/item.create`: status, body message, code and all headers (except request id, date and length) are identical.
   - `GET /api/boards` is empty for a viewer after removal, an owner after archive, and the default Admin view. A deactivated user gets 401.
   - The members JSON has `userId, username, displayName, kind, isActive, role, joinedAt, capacity`. It has no email. The board JSON has no budgets or `autonomy_custom`.
   - Board A ids sent through B routes by a B owner and a B member: `member.*` ids not in B give 404, `item.*` give 404, role-gated commands give 403. A's per-table digest is unchanged. `undo.run` with an unknown run gives `undo_conflict`, the same as a missing run.
3. CSRF: POST `/api/boards` and POST `/commands/:name` without a token or with another session's token give 403. PUT and PATCH without a token give 403. A foreign Host gives 403. This is the global hook, so it covers every new unsafe route. An evil `Origin` with a valid token passes. That is the P1 design, since Origin is required only for pre-session endpoints (5.3).
4. Error mapping
   - The statuses match `HTTP_STATUS` and design 5.4.
   - `version_conflict` 409 carries `current` (tested and probed). `undo_conflict` 409 carries `fields` (tested).
   - 500 is exactly `{error:{code:'internal',requestId}}` (tested with a returned error and a throw).
   - The request log lines hold method, route, status and duration only. The command error logger holds the command name, error name and code only.
   - Malformed JSON is 400, a 1.1 MB body is 413 `payload_too_large`, a form content type is 415.
5. Registry guard
   - A new `/api` route without an entry fails the "entry for every route and a route for every entry" test. Adding a `writes:'command'` entry without a caller fails the `Object.keys(callers)` check.
   - The spy wraps the real `executeCommand` through `jest.mock` of the pipeline module. A handler that skips it gets a call count of 0 and fails. It is a real check.
   - SQL scan spellings I tried: `"public"."items"`, `UPDATE ONLY`, newline or tab split keywords, `ON CONFLICT ... DO UPDATE` (insert caught), `WITH x AS (DELETE ...)`, `COPY`, aliases, and a trailing `// comment`. All caught.
   - Tables match `migrations/*.sql`: 17 tables, 6 instance, 11 board data.
   - The allow-listed writer is named in `BOARD_WRITERS`, the accept and join routes are pinned by the test, and the writer's existence is checked.
6. Envelope
   - Body limit 1 MiB.
   - `__proto__` and `constructor` keys in the body give 400 (Fastify's secure parser). Nothing was polluted.
   - Missing `input`, extra top-level keys, `input: null`, array input, `expectedVersion` of string / null / bool / 0 / -1 / 1.5 all give 422 with paths. `Infinity` gives 400. An oversized `expectedVersion` gives `version_conflict`.
7. Response shapes are consistent with design 5.1 and 5.2 and usable by the web tasks.
8. Tests are behaviour-based. There are no snapshots. The only mock is the pass-through at the pipeline module boundary.
9. decisions.md: accurate except LOW-2.
   - The invite-oracle note is correct. I compared `POST /api/boards/:key/invites` for a real board and for `NOSUCH`, as a non-member. An invalid body gives 422 for both. A valid body gives 404 for both. A 422 is independent of whether the board exists, so there is no oracle.

## Findings

### LOW-1: SQL-scan blind spots (`src/server/api/registry.test.ts:12-14`, `src/server/db/sql.ts:35-58`)
- Scenario: `insertStatement('items', ...)` and `updateStatement('items', ...)` take the table name as a parameter. A file under `src/server/api/` could call them and write a board table. The scan matches no table literal and `WRITE_HELPERS` is only `insertEvents` and `upsertMember`. The same applies to string-concatenated SQL and to a DB function that writes.
- Today nothing outside tests calls them, so there is no live hole.
- A route entered as `writes:'instance'` is also never checked at run time.
- Fix: add `insertStatement`, `updateStatement` and `quoteIdent` to `WRITE_HELPERS`. The writers file list then fails for any importer outside `commands/` and `db/`. Do the same for other helper imports from `commands/` such as `applyParsed`.

### LOW-2: decisions.md misstates the missing-`input` case (docs/decisions.md, the "order on the generic endpoint" entry)
- It says "a missing `input` reaches the command's own validation (422 with its field paths)". In fact `z.strictObject({input: z.unknown()})` rejects `{}` in the envelope: 422 "The request is not valid." with path `input`, and the command never runs. Observed on `item.create`.
- Fix: reword the entry, or make `input` optional in `commands.ts:23` and `boards.ts:16` if the other behaviour is wanted.

### LOW-3: the "identical 404" tests do not compare headers (`test/integration/api-commands.int.test.ts` "answers a non-member exactly like an unknown board", `test/integration/isolation.int.test.ts` "answers a missing board with the same 404")
- They compare only code, message and field keys. I verified status, body and headers are identical now, but a future header difference (for example a `Cache-Control` on one path) would pass.
- Fix: compare `statusCode`, `body` minus `requestId`, and `headers` minus `x-request-id`, `date` and `content-length`.

### LOW-4: `GET /api/boards/:key` returns `autonomyMode` to every member, including viewers (`src/server/api/boards.ts:158`)
- Design 5.2 puts "matrix, mode, budgets, usage" behind the owner-only `/autonomy` route, and lists only "board, columns, my role, sprint summary, Anson state" for the board read. This is a small deviation, and the header may well need the mode.
- Fix: either drop it from this response, or record in decisions.md that the mode is visible to all members.
