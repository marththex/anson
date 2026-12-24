# P3-04 review B: migration 0005 (model providers and tiers)

Reviewer B, complex tier, independent of review A (A's files were read only at the end). Verdict: **not approved** (0 HIGH, 2 MEDIUM, 4 LOW).

## Evidence

| Check | Result |
|---|---|
| `npx jest test/integration/migration-0005 test/integration/grants test/integration/migrate test/integration/isolation`, run twice | 4 suites, 118 tests passed both times (about 17 s) |
| `migration-0005` alone, 3 runs while `pipeline`, `seed-demo`, `item-moves`, `undo` ran in parallel | 69/69 each time, no flake |
| `npm run check:test-leftovers` | "No test leftovers." |
| `npm run lint` (eslint + prettier), `npm run typecheck` | clean |
| Scratch probe (`probe.mts` in the scratchpad, throwaway embedded Postgres, runner as in `npm run migrate`) | upgrade, grants, regexes, deadlock; results below |

## Upgrade path (checked, fine)

Applied 0001..0004 with the real runner, inserted a user, then ran the runner again with 0005 added (the owner URL, as `npm run migrate` does): `1 applied, 4 already applied`.
- The runner wraps each file in `begin` and `commit` and writes the `schema_migrations` row in the same transaction. The file has no transaction control of its own, so it is one transaction.
- `anson_app` holds exactly INSERT, SELECT and UPDATE on both tables (`has_table_privilege`). `enforceAppPrivileges` revokes DELETE, TRUNCATE, TRIGGER and REFERENCES again after the run.
- There are no sequences (uuid keys, no identity column), so nothing to grant there.
- Both trigger functions are `SECURITY INVOKER` and `has_function_privilege('anson_app', ..., 'EXECUTE')` is true through PUBLIC. `FOR SHARE` in the tier trigger needs UPDATE on `model_providers`, which `anson_app` has.
- The new tables do not touch existing data, so a non-empty database makes no difference.

## Findings

### MEDIUM-1: neither table has `created_at`, against design 3.2 and every earlier table

`migrations/0005_providers.sql:19-83` (`model_providers`) and `:92-115` (`model_tiers`).

Design 3.2 says: "All tables also have the implicit `created_at timestamptz not null default now()` unless stated." Neither table is stated as an exception. Every earlier mutable table has the column even where its design row lists only `updated_at`: `instance_settings` (0001:163), `board_state` (0002:99), `sprint_capacity` (0003:331). `docs/decisions.md` note "No `created_at` column ... design 3.2 lists only `updated_at`" reads the table rows without the preamble. Only `events` and `audit_log` lack it, and they have `occurred_at`.

A provider's creation time is needed for the admin list ordering and for support ("when was this key set up"). Adding it later costs another migration, because 0005 cannot be edited once applied.

Fix:
- In `model_providers` add `created_at timestamptz not null default now(),` (after `capabilities`, before `updated_at`).
- Do the same in `model_tiers`.
- Add both columns to the two exact-match column tests (`test/integration/migration-0005.int.test.ts:186-225`, value `'timestamp with time zone = now()'`).
- Replace the decisions note line about `created_at`.

Nothing is applied anywhere yet, so editing 0005 in place is fine.

### MEDIUM-2: a `?` in `path` is rejected, so Azure OpenAI deployments (`api-version` query) cannot be configured

`migrations/0005_providers.sql:55-60` (`model_providers_path_check`, `path !~ '[?#]'`); `base_url` has the same ban at `:53`.

Design 9.3 builds the URL as `base_url + path` and offers no other place for a query string: `extra_body` goes into the JSON body and `extra_headers` are headers. Azure OpenAI deployment URLs are `https://<res>.openai.azure.com/openai/deployments/<dep>/chat/completions?api-version=2024-02-01` with an `api-key` header (REQ-PROV-03 4 names exactly that header style). I confirmed by probe: path `/chat/completions?api-version=2024-02-01` fails with `23514 model_providers_path_check`, and there is no other field to carry it. The same applies to any gateway that requires a version or routing query parameter. Only the newer `/openai/v1` Azure form, which needs no query, would work. The product goal is "any OpenAI-compatible provider through configuration only" (REQ-PROV-01, AGENTS.md).

The ban exists to keep `?key=...` credentials out of plain columns (REQ-PROV-10). That aim is right, but a blanket ban is wider than it needs to be.

Fix, either:
1. Allow `?` in `path` (not in `base_url`, not `#`) and block credential-looking parameter names in SQL, for example
   `and path !~* '[?&](api[_-]?key|key|token|secret|password|passwd|auth[a-z_-]*|sig|signature|access[_-]?token)='`.
   P3-11 does the same check by parsing with `URLSearchParams`, and its carry-over line changes from "a query string in `path`" to "a credential-looking query parameter in `path`". Add tests: `/chat/completions?api-version=2024-02-01` is accepted, `?key=abc` and `?api-key=abc` are rejected.
2. Or keep the ban and add a decision stating that Azure deployment URLs are unsupported. That contradicts the stated goal, so I do not recommend it.

### LOW-1: the concurrency tests' wait is bounded by a poll count, not by time

`test/integration/migration-0005.int.test.ts:566-576`. `waitUntilBlocked` makes 400 queries with `setImmediate` between them and then throws "never blocked". It cannot hang (good), but each poll is about 0.2 to 1 ms, so the bound is 0.1 to 0.4 s of wall time. On a slow CI runner the second backend can take longer than that to reach the lock, and the test fails spuriously. It passed 3 of 3 under load here, so it is a risk, not an observed flake. Cleanup is good: the `finally` block rolls back both clients, which also unblocks a stuck `second`, and releases them.

Fix: use a deadline: `const end = Date.now() + 10_000; while (Date.now() < end) { ...; await new Promise((r) => setTimeout(r, 10)); }`.

### LOW-2: the `_enc` columns accept any bytes of 1 to 65536 bytes, including a plaintext key

`migrations/0005_providers.sql:66-69`. I inserted `Buffer.from('sk-plaintext-key')` into `secret_enc` as `anson_app` and it was accepted. The schema cannot know the key, but design 9.6 / line 623 fixes the envelope: ASCII `v1:<iv b64>:<ct b64>:<tag b64>` with a 12-byte IV, so the shortest valid value is 3 + 16 + 1 + 4 + 1 + 24 = 49 bytes and it starts with `v1:` (`src/server/security/crypto.ts` agrees). A 1-byte minimum is not meaningful. The note says the layout "belongs to `security/secrets.ts`", but a cheap check gives defense in depth for the REQ-PROV-10 "encrypted at rest" promise (a bug that writes the raw key would then fail at the database).

Fix (optional, and a later key id needs a new migration or a looser prefix test):
`check (secret_enc is null or (octet_length(secret_enc) between 49 and 65536 and substring(secret_enc from 1 for 3) = '\x76313a'))`, the same for `extra_headers_enc`, plus a test that a 16-byte plaintext is rejected and an `encrypt()` output is accepted. A looser form that allows rotation: `substring(secret_enc from 1 for 1) = '\x76' and position('\x3a'::bytea in secret_enc) = 3`.

### LOW-3: provider and tier row locks are not in the documented lock order, and a real deadlock is possible

`migrations/0005_providers.sql:129-171`; `AGENTS.md` lock order. The triggers lock only `model_providers` rows, never `users` or `boards`, so they cannot deadlock with the board lock or `lockUsers` (provider transactions start at step 2 at most). Within the provider rows I reproduced a deadlock (`40P01`) with two `anson_app` connections:
- T1 inserts tier `triage` for provider A (`FOR SHARE` on A), then tier `writer` for provider B.
- T2 updates B's `capabilities` (row lock on B), then A.

This is rare (an admin editing providers while another saves the tier mapping), and `withTx` retries `40P01`, so it is not a defect in the migration. P3-11 should lock the involved provider rows in ascending id order (`select id from model_providers where id = any($1) order by id for share` or `for no key update`) before it writes tiers or providers, and document that as the order for these instance tables (design 3.1 and AGENTS.md).

### LOW-4: `base_url` details the service must normalise

`migrations/0005_providers.sql:47-54`. Probed: `HTTPS://h.com` is rejected (the scheme match is case-sensitive; use `~*`, or lowercase in the service) and `https://host/` (trailing slash) is accepted although design 9.3 says "`base_url` (no trailing slash) + `path`", which would give `https://host//chat/completions`. Neither is a DB bug. Add to the P3-11 acceptance: "trim the trailing slash and lowercase the scheme before storing". The existing P3-11 carry-over about `new URL()` userinfo already covers the rest.

## Checked and fine (no action)

- **Design match for defaults:** `auth_header` 'Authorization', `auth_scheme` 'Bearer' (empty means raw), `stream_format` 'auto', `timeout_ms` 120000, `max_retries` 2, `context_window` 32768, `capabilities` '{}' all agree with design 3.2, REQ-PROV-01 3 and 9.5. Value sets for `kind`, `api_format`, `stream_format`, `tier`, `reasoning_effort`, `json_schema_mode` match design exactly.
- **Concurrency control columns:** instance tables (`users` aside from `updated_at`, `instance_settings`, `sessions`) carry no `version`, and design 3.2 gives none to these two, so no optimistic-concurrency column is expected. Tier writes are an all-three upsert in one transaction (P3-11), and provider edits are last-write-wins like `instance_settings`.
- **Audit (REQ-CMD-11/12):** `audit_log.action` has no CHECK list and `src/server/audit/schemas.ts` already defines `provider.*` and `tier.updated` with ids only, so nothing in the schema blocks audit rows. REQ-CMD-11 holds (no DELETE or TRUNCATE; the grants test and my catalog probe agree); REQ-CMD-12 holds (checksum test passes).
- **DELETE:** neither the owner nor `anson_app` can delete a provider that a tier uses (`ON DELETE RESTRICT`, tested); `anson_app` cannot delete at all.
- **Trigger race:** the `select ... for share` and the `for no key update` pair make each side wait for the other; the four two-connection tests prove it in both orders. The `perform ... for no key update` inside the provider trigger is redundant (the update already locks the tuple) but harmless.
- **Fit for later tasks:**
  - P3-05: needs `timeout_ms`, `max_retries`, `extra_body`, `omit_fields`, `stream_format`, decrypted headers: all present.
  - P3-10: `detected_context` and `capabilities` are writable by `anson_app`.
  - P3-11: `secretSet` and `headersSet` derive from the two nullable columns; `23505` on name, `23514` on kind and archive, and `23503` are the codes it must map.
  - P3-31/32: no rows means "not connected".
- **Test quality:** no snapshots, behaviour assertions, boundary values both sides, the plaintext-secret scan has a stale-entry check, the cleanup closes the pools, and `resetTiers` uses the owner role only for test cleanup.

## Agreement with review A

I read A's files last. A found the trigger race (fixed, I agree), the credentials-in-URL and archive guards (fixed, I agree), and approved in round 2 with 0 MEDIUM. A did not report either MEDIUM above: the missing `created_at` (design 3.2 preamble) and the Azure `api-version` rejection that follows from the credential-in-URL fix. I therefore do not approve. Both are small edits to an unapplied migration.
