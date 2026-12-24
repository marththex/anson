# P3-04 review A, round 2: migration 0005 (model providers and tiers)

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 2 LOW (both informational). Carry-overs L2 (app part), L4 and L5 are in plan.json for P3-11 and were not re-reviewed.

## Evidence

| Check | Result |
|---|---|
| `npx jest test/integration/migration-0005 test/integration/grants test/integration/migrate test/integration/isolation`, three runs | 4 suites, 118 tests passed every time (about 17 s) |
| `npm run check:test-leftovers` | "No test leftovers." |
| eslint and prettier on `migration-0005.int.test.ts` and `board-tables.ts` | clean |
| `npm run typecheck` | clean |
| My own two-connection race repro (`race2.ts`, scratchpad, throwaway Postgres, real `migrations/` directory) | see below |
| `seed-demo` flake investigation | see the last section |

## Round 1 findings, re-checked

**MEDIUM-1 (trigger race) is fixed.** I re-ran my repro against the real migration, in both orders, for both `kind='transcription'` and `archived_at=now()`:

- `kind`, tier insert first: the update blocked, then `ERR 23514`. Final: kind llm, 1 tier.
- `kind`, update first: the tier insert blocked, then `ERR 23514` ("needs a provider of kind llm"). Final: transcription, 0 tiers.
- Archive, tier insert first: the update blocked, then `ERR 23514`. Final: not archived, 1 tier.
- Archive, update first: the tier insert blocked, then `ERR 23514` ("cannot use an archived provider"). Final: archived, 0 tiers.

I also ran 40 rounds of two concurrent tier inserts plus a concurrent archive on one provider. There were 0 deadlocks (40P01) and 0 inconsistent end states (archived with tiers).

The design is correct. The tier trigger's `select ... into ... for share` conflicts with the `NO KEY UPDATE` of a provider update, and it is not inside `EXISTS`. The provider trigger's `perform 1 ... for no key update` on its own row is redundant. The BEFORE UPDATE trigger already holds that row lock, so it is harmless.

**L1 (credentials in the URL) is fixed.**

| Probe | Result |
|---|---|
| `http://localhost:11434`, `http://[::1]:11434/v1`, `https://h/v1/@scope` | accepted |
| `https://u:p@h/v1`, `https://h:8080@/v1` | rejected |
| `base_url` with `?key=1` or `#x` | rejected |
| `path` `/c?key=1` | rejected |
| `path` `/v1/chat`, `/@x` | accepted |

The tests cover these rejections (test lines 357-366).

**L2 (DB part, jsonb caps).** `octet_length(extra_body::text)` and the same for `capabilities` are capped at 65536. The tests insert 70,000-character values and expect 23514 (test lines 379-380).

**L3 (archive guards).** Archiving a mapped provider fails with 23514, and a tier on an archived provider is refused. Unarchiving while mapped is allowed (test lines 518-533, and verified in the race run).

**L6 (concurrency tests).** The four two-connection tests (test lines 548-640) poll `pg_locks` for the block. They assert 23514 on the committed state, then check the provider row and the tier count. I checked the logic and it is sound. They are deterministic, because they wait on the lock rather than sleeping. The coder's mutation check (removing `for share` fails all 4) is plausible given my round-1 result.

**L7.** The index is gone from the migration, and the deviations are recorded in the decisions note and folded into the design by the coordinator.

**L8.** `SUSPECT` is widened and commented in the test.

**Role safety is unchanged.** Both functions are `SECURITY INVOKER` (`prosecdef=false`, no `proconfig`). `anson_app` cannot disable or drop the triggers or set `session_replication_role` (all 42501).

## Remaining findings (LOW, no action needed for approval)

- **L-a.** `base_url !~ '^https?://[^/]*@'` stops at the first `/`, so a host-less form such as `https://h:8080@/v1` is caught only because `@` precedes the first `/`. Fine. Percent-encoded or backslash tricks (`http://evil\@host`) are the HTTP client's concern, not the schema's. P3-11 should still parse with `new URL()` and reject `username`/`password`.
- **L-b.** `model_providers_keep_usable_when_mapped` also fires on updates to `archived_at` that keep it set, because `old.archived_at is null` gates only the archive branch. That is correct: re-saving an already archived provider is allowed.

## seed-demo flake: not caused by migration 0005

I ran `npx jest test/integration/seed-demo test/integration/migration-0005` ten times: 2 of 10 runs failed, with the same 3 `seedDemo` tests each time (`created` was not true, so one of the three concurrent `seedDemo` calls returned an error or `created:false`). To control for 0005, I ran `seed-demo` together with the unrelated `migration-0003` suite eight times: 1 of 8 failed, with the same 3 tests. `seed-demo` alone passed 5 of 5 completed runs. So the flake reproduces without the new migration, and it appears only when `seed-demo` shares the cluster with another heavy integration suite.

Plausible cause, which I did not verify further:
- `seed-demo.int.test.ts:79-84` runs two seeds at once on one database to race for the six demo users. That is a timing-sensitive path in the seeder (`demo.ts`, the `sawKeyTaken` / "being seeded by another run" handling).
- Extra CPU and I/O load from a parallel suite widens the window.
- The new migration only adds two empty tables and two triggers to the template that `createTestDb` clones. Nothing in the seed touches them, and `INSTANCE_TABLES` is only used by the isolation test.

Recommendation: do not block P3-04 on it. Track it as a separate pre-existing flake against the seed code, or make the race tolerant (retry on "being seeded by another run").
