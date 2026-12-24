# P3-04 review A: migration 0005 (model providers and tiers)

Reviewer A, complex tier. Verdict: **not approved** (0 HIGH, 1 MEDIUM, 8 LOW).

## Evidence

| Check | Result |
|---|---|
| `npx jest test/integration/migration-0005 test/integration/grants test/integration/migrate test/integration/isolation`, run twice | 4 suites, 104 tests passed both times (about 17 s each) |
| `npm run check:test-leftovers` | "No test leftovers." |
| eslint + prettier on `migration-0005.int.test.ts` and `test/support/board-tables.ts` | clean |
| `npm run typecheck` | clean |
| Scratch scripts (outside the repo, throwaway embedded Postgres, migrations 0001..0005 applied) | trigger race reproduced, fix verified, role and regex probes (below) |

`npm run verify` was not run, as instructed.

## Finding

### MEDIUM-1: the two llm-only triggers have a race, so a tier can end up on a transcription provider

`migrations/0005_providers.sql:112-146`. Neither trigger locks the row it checks, and a foreign key insert takes only `FOR KEY SHARE`, which does not conflict with the `FOR NO KEY UPDATE` of `update ... set kind`. Under READ COMMITTED each trigger therefore sees the other transaction's old state.

I reproduced it with two owner connections on the migrated schema, in both orders:

- A inserts a `model_tiers` row for provider P (kind llm) and B updates `P.kind = 'transcription'`, both uncommitted. B is **not blocked** and both commit.
- B first, then A: the same outcome.

Final state in both cases: `model_providers.kind = 'transcription'` with one `model_tiers` row pointing at it. The schema invariant the trigger exists for is broken, and the chat client would then call a Whisper endpoint as a tier.

The sequential tests at `test/integration/migration-0005.int.test.ts:478-499` cannot see this.

**Fix.** In `model_tiers_require_llm_provider`, lock the provider row and check its kind. Write it as a plpgsql `select ... into` with `for share`:

```sql
declare k text;
begin
  select kind into k from model_providers where id = new.provider_id for share;
  if k is not null and k <> 'llm' then raise exception ... check_violation; end if;
  return new;
end;
```

Do not keep it inside `exists (...)`. I tried `exists (select 1 from (select kind ... for share) p where ...)` first and it still did not lock, because the planner stops early.

`FOR SHARE` conflicts with the `NO KEY UPDATE` that `update kind` takes. With the `select into ... for share` form, I verified in both orders:

- The second transaction blocks.
- After the first commits, it re-runs its trigger and sees the committed state.
- The result is one `check_violation` (`b-err a provider that a model tier uses must stay of kind llm`, or `a-err a model tier needs a provider of kind llm`), and the final state is consistent.

`model_providers_keep_llm_when_mapped` needs no change, because the share lock makes it wait and then see the committed tier. Add a two-connection test, once for each order, using `db.owner` clients with `begin` and commit. This file is uncommitted and the migration is not applied anywhere, so edit 0005 in place.

## LOW

**L1. `base_url` can carry credentials in plaintext** (`0005_providers.sql:48-49`). `^https?://[^[:space:]]+$` accepts `https://user:key@host/v1`. I confirmed that it also accepts `http://localhost:11434`, `http://[::1]:11434/v1` and `http://a`. So a secret could sit in a plain column, outside REQ-PROV-10. A query-string key in `path` (for example `?key=`) has the same problem.
- Fix in P3-11 URL validation: reject userinfo and query/fragment in `base_url`.
- Optionally in SQL: `and base_url !~ '^https?://[^/]*@'`.
- Add to the P3-11 acceptance: "base_url/path with userinfo or a key-like query parameter is rejected".

**L2. `extra_body`, `omit_fields` and `capabilities` are meant to be non-secret, but nothing says so or enforces it** (`0005_providers.sql:35-37,41`).
- Design 9.3 only says "shallow-merge `extra_body`". Only `secret_enc` and `extra_headers_enc` are encrypted.
- `GET /api/admin/providers` will return `extra_body` in the clear, and audit and log redaction does not cover it.
- Carry-over for P3-11 and P3-31:
  - State in the form and the docs that `extra_body` is not secret.
  - Reject top-level `extra_body` keys that look like credentials (`api_key`, `authorization`, `token`, `secret`, `password`) and point the user to the secret and extra-headers fields.
  - `capabilities` is written only by the test service from a fixed Zod shape (`toolCallsReliable`, `jsonSchemaMode`, `streaming`).
- Both jsonb columns also have no size cap, unlike the 64 KiB cap on the bytea columns. Cheap fix: `check (octet_length(extra_body::text) <= 65536)` and the same for `capabilities`.

**L3. A tier can point at an archived provider** (`0005_providers.sql:43,105-122`). I verified that inserting a tier for a provider with `archived_at` set succeeds, and nothing stops archiving a provider that a tier uses. The no-DELETE and RESTRICT model is consistent, but "archived and in use" has no defined meaning. The author guarded `kind` in SQL and left this to the app.
- Carry-over for P3-11: `PATCH` archive returns 409 while a tier uses the provider, and the tier `PUT` rejects an archived provider.
- Alternative: add `archived_at is null` to the llm trigger, with the same lock.

**L4. (3b) No seed rows and NOT NULL on `model_tiers` is the right call, but the "no model" definition is not written down.** Design 3.2 gives no null for `provider_id`, `model`, `reasoning_effort` or `max_output_tokens`, and design 3.2 says a tier row "maps" the tier. The skippable wizard model step (REQ-WIZ, design line 200, P3-32) and "Connect a model" (REQ-CHAT-06) are served by there being no rows, and no nullable columns are needed. Nullable columns would only add half-configured states. Neither the app nor the schema needs to represent a half-configured tier. The risks are partial states: only some tiers have rows, or a tier points at an archived provider (L3).
- Carry-over for P3-11 and P3-32: define `modelConnected` as all three tier rows existing and mapped to non-archived llm providers.
- `PUT /api/admin/tiers` and the "one model for all three" helper upsert all three rows in one transaction.
- The escalation chain triage, writer, planner (design 7.3) must treat a missing row as "not connected" (a local reply), never as an error.
- Put the definition in `docs/decisions.md`.

**L5. `name` is unique across archived providers** (`0005_providers.sql:41`). This matches design "U name", but an archived provider keeps its name forever. P3-11 must map `23505` to a clear 409 ("name in use, possibly by an archived provider"). It could also suffix the name on archive.

**L6. No concurrency test for the triggers** (`test/integration/migration-0005.int.test.ts:478-499`). Only sequential cases are covered, which is how MEDIUM-1 slipped through. Add the two-order two-connection test described above. Both transactions use `db.owner` clients, with a short wait to prove the blocking.

**L7. Small deviations from, or additions to, design 3.2, all recorded in the notes file but not folded into the design text.**
- `capabilities` is NOT NULL default `'{}'`. The design says only "jsonb (last test result)", so the app must read `{}` as "never tested".
- `updated_at` has a default `now()`.
- Extra index `model_tiers_provider_id_idx` (line 105): three rows at most, and RESTRICT checks do not need it. Drop it.
- `api_format` is required for `transcription` providers, which ignore it.
- `path` may be `''` for any kind. It is legitimate for transcription (9.8 defaults `/audio/transcriptions`), but for an llm provider it means POSTing to the base URL root. P3-11 sets path defaults per format.
- Update design 3.2 with one line for `capabilities` and `path`.

**L8. The secret scan is name-based** (`test/integration/migration-0005.int.test.ts:241-290`). It is meaningful and the allow-list is justified: every entry is a name, a hash or a CSRF value, all with a reason, and the stale-entry check works. It also covers jsonb and text arrays, because only bytea and numeric/boolean types are exempt. Limits:
- A column named innocuously (`value`, `extra`, `config`) that holds a secret passes.
- The pattern lacks `pass\b`, `pwd`, `private`, `signature`, `salt` and `credential` variants such as `cred`.
- Add `pwd|private|signature|apikey|pass(?!word)` to `SUSPECT`, and say in a comment that jsonb free-form columns (`extra_body`, `capabilities`, `instance_settings.value`) are covered by app validation (L2), not by this test.
- A future migration that adds `api_secret text` or `auth_token jsonb` would be caught.

## Checked and fine

1. **Match with design 3.2.**
   - `model_providers`:
     - Every design column is present with the same name and nullability: `kind`, `api_format`, `base_url`, `path`, `auth_header` default 'Authorization', `auth_scheme` default 'Bearer' (empty means raw), `secret_enc` bytea null, `extra_headers_enc` bytea null, `extra_body` jsonb default '{}', `omit_fields` text[] default '{}', `stream_format` default 'auto', `timeout_ms` default 120000, `max_retries` default 2, `reasoning_passback_field` text null, `capabilities` jsonb, `updated_at`, `archived_at` null, `name` unique.
     - Value sets:
       - `kind` is `llm` or `transcription`.
       - `api_format` is `responses` or `chat_completions`.
       - `stream_format` is `auto`, `sse`, `ndjson` or `off`.
   - `model_tiers`:
     - `tier` primary key with `triage`, `writer` and `planner` only. Design 3.2 and 9.x use exactly these three; there is no "planner?" ambiguity.
     - `reasoning_effort` is `none`, `low`, `medium` or `high`.
     - `json_schema_mode` is null, `native` or `prompt_only`. `context_window` defaults to 32768. `detected_context` is int null and `reasoning_effort_supported` is boolean null (D4-L2).
   - The test pins every column, type, nullability and default through `information_schema`, so the match is asserted, not just read.
2. **Secrets.**
   - `secret_enc` and `extra_headers_enc` are the only secret columns, both nullable bytea with a 1 to 65536 byte bound. An empty blob is rejected (tested). Nothing fixes the ciphertext format, which is right: `v1:<iv>:<ct>:<tag>` is the app's job (design line 623).
   - REQ-PROV-10 is met at schema level. See L1, L2 and L8 for the residual plaintext paths.
3. **Constraint ranges.**
   - `timeout_ms` 1 s to 1 h, `max_retries` 0 to 10, `max_output_tokens` 1 to 1,000,000 and `context_window` 1024 to 10,000,000 are all sensible. Real models range from 8k output up to 1M context, and a few go to 10M.
   - `base_url` `^https?://` passes `http://localhost:11434` (verified).
   - `path` is empty or starts with `/`. `auth_scheme` empty means a raw key, matching the design comment.
   - The header-token class `[A-Za-z0-9!#$%&'*+.^_`|~-]` is exactly RFC 9110/7230 `tchar`. I verified `Authorization` and `X-Api_Key` pass, and tests cover `X Key` and `X:Key` rejection. `$` in PG's ARE matches only at end of string, so a trailing newline cannot slip through.
4. **Triggers, apart from MEDIUM-1.**
   - The insert/update paths and the `update of provider_id` / `update of kind` column lists are right.
   - A null or unknown id is left to NOT NULL and the FK.
   - Both functions are plain `SECURITY INVOKER`, with no `search_path` override and no `SECURITY DEFINER` (`prosecdef = false`, `proconfig` null). They reference unqualified tables, but they are owner-created and the `anson_app` role has no CREATE on `public`.
   - As `anson_app` I tried `alter table ... disable trigger`, `drop trigger`, `create or replace function` and `set session_replication_role = replica`. All were denied with 42501. The test covers the first of these.
5. **Grants.**
   - The catalog test shows exactly SELECT, INSERT and UPDATE on both tables, and DELETE, TRUNCATE, ALTER and DROP are denied.
   - The FK is `ON DELETE RESTRICT`, and the owner's delete of a used provider is refused with 23503 (tested).
   - REQ-CMD-11 holds. The grants test passes.
6. **Hygiene.**
   - The runner applies the file in a transaction with a checksum. The test applies 0001..0004, then 0005, then re-runs as a no-op, and checks the stored checksum, version and name.
   - The `INSTANCE_TABLES` addition is correct and matches design line 290's instance list. Without it the isolation test would look for `board_id`. The isolation test still passes and still asserts board tables, since only these two names were added.
   - The earlier migrations are unchanged.
   - The 0004 to 0005 renumbering in the plan matches the files on disk.
7. **Test quality.**
   - No snapshots. Assertions are on the catalog and on behavior: 23514 for each constraint boundary and bad value, 23502 for NOT NULL, 23505 for unique, 23503 for FK, 42501 for denied privileges.
   - Gaps: no concurrency (L6), and no check that the app role cannot insert a tier for an archived provider (L3, because that is allowed).

## Carry-over lines to add to later tasks

- P3-11: reject `base_url`/`path` userinfo and key-like query parameters; reject credential-looking `extra_body` keys and cap `extra_body`/`capabilities` size; 409 when archiving a provider that a tier uses; reject archived providers in the tier `PUT`; map `23505` on `name` to a 409; upsert all three tiers in one transaction; `modelConnected` means three tier rows on non-archived llm providers.
- P3-32 and P3-31: treat a missing tier row as "not connected" (local reply, "Connect a model"); state in the form that extra body fields are not secret.
