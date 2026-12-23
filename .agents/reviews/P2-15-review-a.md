# P2-15 review (reviewer a): REST reads: items, search, history, sprints, events feed

Verdict: NOT approved. 1 HIGH, 0 MEDIUM, 3 LOW.

## Findings

### HIGH-1: a forged sprint cursor with an impossible calendar date answers 500
- `src/server/domain/queries.ts` `sprintCursorShape` (about line 793), used by `listSprints` (`::date` cast, about line 815).
- `d` is checked only with `^[0-9]{4}-[0-9]{2}-[0-9]{2}$`. A well-formed cursor `{v:1,k:'sprints',b:<board id>,p:{d:'2027-13-45',n:1}}` passes decoding and Postgres then raises `date/time field value out of range`. Probed through the real app as a member: `2027-13-45`, `0000-01-01`, `2027-02-30` and `9999-99-99` all answer **500 `internal`**. `2027-01-01` gives 200. The task and the review brief require forged or tampered cursors to give 422, never 500. Any member can trigger it. The decisions entry ("Any flaw is 422 ... never 500") is also false for this case.
- Fix: validate `d` as a real date, for example `z.iso.date()` (or a regex plus a round trip through `Date` in UTC), so a bad date is 422 at path `cursor`. Add a test case with `2027-02-30` and `2027-13-45` to the "tampered cursor" test in `test/integration/reads.int.test.ts`; its sprint cursor cases currently have no invalid-date case.

### LOW-1: key-shaped or numeric text is never searched as text
- `src/server/domain/search.ts:42-48`. `q=404`, `q=2027`, `q=covid-19`, `q=utf-8` match `DIGITS`/`KEYISH`, so only keys are searched. An item titled "Fix 404 page" cannot be found by "404", and one titled "utf-8 BOM" cannot be found by "utf-8". It is documented in decisions.md, but REQ-ITM-10#2 says key match comes first and other text uses full text. Better: for key-shaped `q`, return key matches first (bucket 0/1) and also OR the full-text match (bucket 2) when the text is not purely a digits-only shorthand. No need to block on it.

### LOW-2: the archived-blocker exemption departs from the REQ-ITM-09#1 wording
- `src/server/domain/queries.ts:34-45` (`BLOCKED_SQL`) and `getItemDetail` filter out archived blockers, while `rules.isBlocked` and the requirement text do not. It is recorded in decisions.md with a reason and is consistent between the list and the detail (a test compares them). The risk is that a later reader (status bar, notices, Anson rules) calls the pure `isBlocked` with archived blockers and disagrees with the API. Fix: when a status-bar or notice reader is added, route it through the same filter, or add the archived rule to `rules.ts`.

### LOW-3: cursors are not tied to the filter set or search mode
- `src/server/domain/cursor.ts` / `itemCursorShape`. A cursor made by a key search (`b:1`, zero-padded number) can be sent to a plain list: 200 with an odd page, not an error. It stays inside the board's own rows, so no leak. The docs say "pass it back with the same filters", so this is only an unhelpful edge. Optional: include a short hash of the filter set in `e`/`p`.

## What I checked and found correct (with evidence)

1. Search and SQL safety
   - Every user value is a bound parameter. The tsquery is built only from `[\p{L}\p{N}]+` tokens (at most 8, each at most 40 code points) and passed to `to_tsquery('english', $n)`. The key LIKE pattern is built only from `[A-Za-z0-9-]` plus a trailing `%`, so `%` and `_` cannot reach it. Sort, filter, comma-list and dynamic WHERE builders only use `bind()` for values, and the column names and orderings are constants.
   - I ran 3,935 random Unicode strings (ASCII, Latin, combining, Arabic, Devanagari, CJK, emoji, fullwidth, supplementary planes) through `planSearch` and then `to_tsquery` in Postgres: 0 errors.
   - About 80 hostile query probes against the app (repeated `q`, `q[]`, `__proto__`, `constructor[prototype]`, `label=a%25`, `label=a'`, `type=%27`, 11 labels or event types, over-long `q`, `limit=0/201/1e2/-1/empty`, `after=-1/1.5/99999999999999999999`, `sprint=ACTIVE`, `assignee=ME`, malformed percent escapes, NUL in item keys and sprint ids) all answered 200, 404 or 422 (400 for the malformed percent escape, which is Fastify's own). The only 500s are in HIGH-1.
   - Lists are capped: `type` at most 5, `priority` 5, `label` 10, `column` 10, event `type` 10, `state` 3, `q` 200 characters, `limit` 200 (history 100), cursor 400 characters. Parsers are linear (no nested quantifiers).
2. Isolation and privacy
   - Every new route calls `boardFor` (the `loadBoardContext` wrapper) first. For a non-member, 404 equals an unknown board on `/items`, `/items/PRA-1`, `/history`, `/sprints`, `/events`, `/sprints/<uuid>`, and with hostile queries and cursors (I probed `?q=%27`, `?cursor=zz`, `?limit=9999`): status, body minus requestId, and headers all identical.
   - A foreign item key is 404 on detail, history and `events?itemKey=`. `epic=<other board key>` matches nothing. A foreign sprint id is 404. `actor=<other-board user>` and `assignee=<foreign user>` return empty. Cross-board, cross-list and wrong-entity cursors are 422. Links cannot span boards (composite FKs `(board_id, from_item_id)` and `(board_id, to_item_id)` in 0003), and every link query also filters by `board_id`.
   - No email is selected anywhere in the new code (grep clean). Actors expose `displayName` only, and assignees expose username and displayName (the same as the members route).
   - An archived comment has `body: null` in the item detail for every viewer. The text stays in the history events (REQ-ITM-05#3 says "its text stays in history"). Viewers read the history as well, and the design restricts neither.
   - Retro events carry ids and counts only (design 4.4 / 11); the feed sends only names of changed fields, and `payload.snap` is never sent. `retro.addItem` writes no event, so no anonymous data can appear.
3. Cursors: forged, tampered, cross-board, cross-list, oversized, wrong-type and out-of-range position cursors (events id 0, -1, 1.5, 2^53-1; item cursor with `b`, `o` and `i` out of shape) give 422, except HIGH-1. Keysets are total orders: items `(bucket, rank or number, id)`, events `id`, sprints `(start_date, number)` (unique per board). The rank comparison runs under collation C and the page test passes.
4. Design correctness: filters, key search order (exact first, then number), 50 history events per page newest first, link labels with inverses (`blocks` / `is blocked by`, `duplicates` / `is duplicated by`, `relates to` both ways), and sprint detail all follow the design. Commitments use `isCommitted`, `countsAsCompleted` and stored `sprint_commitments` at the current `start_no` (Pre-done rule). Capacity uses the same people set and `memberCapacity` / `teamCapacityTotal` as `sprintCapacitySummary`. Archived sprints are excluded in the list, the detail and the item joins (`archived_at IS NULL`).
5. Migration 0004: forward-only, a new file (0003 untouched), indexes only, so no grants are needed (anson_app only reads and inserts into events, and migrations run as owner like 0001 to 0003). It applied on every fresh test database. EXPLAIN on 60,000 seeded events: `actor_id` filter uses `events_board_actor_idx` (Index Only Scan, 0.07 ms); the `actor_type` filter walks the pkey backward and finds 51 rows quickly; the feed's per-row `undone` EXISTS uses `events_board_undo_of_idx` once stats exist (200,000 events, 40 undo rows: Index Only Scan, 0.1 ms). Creating indexes takes a short write lock, which is acceptable for this migration. The design 3.2 table line was updated to match.
6. Carry-overs
   - SQL-scan guard: I added `src/server/api/zzstray.ts` importing `insertStatement` and ran `npx jest src/server/api/registry`. It failed (expected `[]`, received the stray file). I deleted the probe. The "names helpers that exist" test stops a rename from disabling it.
   - `comparable()` is used on every `/api/boards/:key*` route in the isolation walk (the real item key and sprint id are filled in), and in api-commands for the board, members and generic command routes.
   - `autonomyMode` is removed from `GET /api/boards/:key` (SQL and response) and asserted absent; nothing in `src/web` read it.
   - The decisions entry for the generic endpoint order now says a missing `input` is rejected by the envelope with 422 at path `input`, and a test asserts it.
7. Tests are behavioural (no snapshots), cover filters, search by partial word, archived visibility, pagination, the blocked rule and the list/detail blocked equality. They miss the invalid-date sprint cursor (HIGH-1).
8. decisions.md and the design edits match the code, except the "never 500" claim for cursors (HIGH-1).

## Test results
- `npx jest test/integration/reads test/integration/isolation test/integration/api-commands --detectOpenHandles`, run twice: 3 suites, 65 tests, all passed both times (about 11 s).
- `npx jest src/server/api/registry src/server/domain`: 5 suites, 116 tests passed.
- `npm run verify`: exit 0 (lint, typecheck, 88 suites, 2157 passed, 2 skipped, coverage above 80%, server and web build).
- `npm run check:test-leftovers`: "No test leftovers."
- My probe files were deleted; `git status` shows no leftovers from the review.

---

# Round 2 (reviewer a)

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW (new, minor). All round-1 findings are fixed.

## Round-1 findings, verified against the code

- HIGH-1 (sprint cursor 500): FIXED. `isRealDate` (`queries.ts:749`) accepts only a calendar date in years 1000 to 9999 (UTC round trip). I forged every cursor kind (items, events, sprints) in the app: for each position field I set 17 hostile values (null, string, -1, 0, 1.5, 1e300, 2^53, 2^31, `2027-02-30`, `2027-13-45`, `0999-01-01`, `9999-12-31`, `10000-01-01`, SQL text, `[]`, `{}`, `true`), and also added an extra key, an empty `p`, a bad `f` and a missing `f`. Result: no 500 anywhere (only 200 or 422). Sprint `d`: `2027-13-45`, `2027-02-30`, `0000-01-01`, `0999-12-31` and `2027-02-29` are 422; `2028-02-29` is 200. The history cursor shares the event shape. New test `reads.int.test.ts:575` covers the forged positions.
- LOW-1 (key-shaped text): FIXED. Key-shaped `q` gives bucket 0 exact key, bucket 1 key prefix, bucket 2 full-text, in a single SELECT with one keyset order `(bucket, number, id)`. I paged `404`, `utf-8`, `covid-19`, `pra-1`, `pra-`, `1`, `12`, `pra-12`, `utf`, `8`, `-8`, `19`, `covid` with `limit=2`: every paged result equals the unpaged result, with no duplicates, including across the bucket 0/1/2 boundaries (for example `8` gives PRA-8, then PRA-2 and PRA-13 by text). `404`, `utf-8` and `covid-19` now find their titles.
- LOW-2 (archived blockers): FIXED. `IncomingBlocker.archived` and `rules.isBlocked` ignore archived blockers, so the pure rule and `BLOCKED_SQL` agree; the list/detail equality test still passes.
- LOW-3 (cursor tied to filters): FIXED. `f` is a 12-hex SHA-256 prefix of the filters. Changing the filters under a cursor gives 422; `limit` and `cursor` are excluded; a missing or malformed `f` gives 422.

## Regression checks

- Bucketed search SQL: still fully parameterised. The prefix is bound once and reused in the WHERE and the CASE (same placeholder), `exact` and the tsquery are bound; no value is concatenated. Bucket expression and keyset comparison use the same expression, so the `after` bound is consistent.
- Signed-digit form `(8:* | '-8':*)`: built only when the token matches `^[0-9]+$` (ASCII digits only; other `\p{N}` characters such as Arabic-Indic digits, superscripts and Roman numerals use the plain `tok:*` form). Nothing but digits, `-`, quotes and fixed punctuation can occur. I fuzzed 3,000 strings mixing ASCII and Unicode digits, hyphens, quotes, `:`, `*`, `|`, parentheses and backslashes through `planSearch` and `to_tsquery`: 0 errors, and every tsquery matched the allowed charset.
- Filter hash determinism: stable under parameter order, `limit` changes, `archived=false` vs `0` vs absent, `q` empty vs blank (trimmed), `assignee=me` is hashed as the resolved user id, `epic` is upper-cased before hashing, `blocked` and `archived` are hashed after parsing. Not normalised: comma-list order (`type=task,bug` vs `bug,task` gives 422 on a cursor from the other order), case of `q`, duplicate list values. See LOW-4.

## New LOW findings (do not block)

- LOW-4: the filter hash is order-sensitive for comma lists and case-sensitive for `q`. A client that reuses the same URL between pages is unaffected; a client that reorders `type=a,b` between pages gets a 422 instead of the next page. Fix when convenient: sort and de-duplicate list values (`type`, `priority`, `label`, `column`, `type` on events, `state`) and lower-case `q` before hashing. The decisions entry says "normalised", which is slightly generous.
- LOW-5: a full-text match of a key-shaped `q` in bucket 2 is ordered by item number, not by relevance. Fine for now; revisit with ⌘K ranking.

## Test results (round 2)
- `npx jest test/integration/reads test/integration/isolation test/integration/api-commands --detectOpenHandles`, twice: 3 suites, 68 tests, passed both times.
- `npx jest src/server/api/registry src/server/domain`: 5 suites, 119 tests passed.
- `npm run verify`: exit 0 (88 suites, 2163 passed, 2 skipped, build ok).
- `npm run check:test-leftovers`: "No test leftovers."
- My probe file was deleted; `git status` shows no leftovers.
