# P3-11 review A (round 1)

**Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 9 LOW.**

## What I ran

- `npx jest src/server/providers/capabilities src/server/providers/vendor-names src/shared/providers test/integration/providers-api`: 4 suites, 213 tests, all pass.
- `npx jest src/server/audit src/server/api src/server/providers/test-connection src/server/providers/model-client`: 334 pass.
- `npx jest test/integration/api-commands test/integration/isolation test/integration/audit test/integration/schema`: 47 pass (registry guard and audit-schema tests still hold with the changed `tier.updated` definition).
- `npm run typecheck` (server, web, test): clean. `eslint` on every changed and new file: clean. `prettier --check` on the changed and new files and AGENTS.md: clean.
- `npm run check:test-leftovers` after the integration runs: "No test leftovers."
- I did not run the full `npm run verify`.
- A parse probe (script in the scratchpad, not in the repo) fed `normalizeBaseUrl`, `checkProviderPath` and `findCredentialKey` about 70 hostile or odd inputs.
- 26 mutations on a throwaway copy of the repo outside the repo folder (deleted afterwards; the repo was not touched). 20 were killed, 6 survived (see L2 to L5).

## Checked and found correct

Acceptance lines 1 to 14, in order:

1. Seven routes exist and are in the route registry (the registry guard passes). Each calls `requireAdmin` (403 for a non-admin; 401 or 403 with no session). The unsafe ones fail with `csrf_failed` without the token (tested for every route). Every route answers `no-store`.
   - Keys and headers are stored as `v1:` AES-256-GCM envelopes under the `secrets.json` key (the test decrypts them and checks that two encryptions differ).
   - Views show only `secretSet` and `headersSet`.
   - PATCH keeps the secret when it is absent, replaces it when given and clears it with `null`.
   - Every change writes its audit row in the same transaction, and a no-op writes none.
2. The URL checks use `new URL()`: scheme, host, userinfo (user only, password only, both), and `?` and `#` anywhere. Parse probe results:
   - `http://h\@evil/v1` normalises to `http://h/@evil/v1`, so the stored text is what `new URL` sees.
   - `h%40x`, `0x7f.1` and `:80` are handled (refused or canonicalised).
   - Default ports and trailing slashes are dropped, and scheme and host are lower-cased.
   - Messages are fixed sentences and never quote the value; the route layer turns every non-custom Zod message into "Invalid value.".
   - The secret check greps responses, logs (level debug), stdout, stderr, console, audit rows, plain columns and tier rows for the key, the header value and a second key, with a 500-byte floor on the log capture so it cannot pass on an empty log.
3. Defaults are applied on create (`/responses` or `/chat/completions`, 120 s, 2 retries, `auto`, `Authorization`, `Bearer`). The vendor scan parses `src/` with the TypeScript compiler and covers identifiers, strings, templates and JSX text. The allow-list has 3 entries, each with a reason and each checked for staleness. It is not over-broad: per file and per name, and no whole directory is excluded.
4. `OLLAMA_PRESET` and `mapAllTiersToModel` match the acceptance line, and the PUT test uses the helper's output directly.
5. `modelConnected` is a SQL count of distinct tiers joined to non-archived `llm` providers, equal to 3. A missing row returns false, and `loadTierCallConfig` returns undefined. Tests cover the missing row and the archived and transcription providers. The tier PUT upserts all three tiers in one transaction.
6. Credentials outside the encrypted columns are refused:
   - `extra_body` credential keys are matched as whole words, nested and in arrays. `max_tokens` and `budget_tokens` pass; `api_key`, `Token` and `authorization` fail.
   - A duplicate name is 409 `key_taken` with a `name` field (a concurrent create is tested: one 201 and one 409).
   - The trigger `check_violation` errors are mapped to 409 with three fixed sentences, tested for archive, kind change and tier mapping.
   - The mapped error aborts the transaction; `withTx` rolls back when a Result is an error, so there is no partial write.
7. A non-empty `username` or `password` is rejected (a mutation that removed it was killed by 11 tests).
8. Lock order in the service is: actor user (share), providers in ascending id, tiers by name. This matches AGENTS.md and the design 3.1 sentence, and both changed docs say so.
   - The tier PUT sorts the provider ids and also uses `ORDER BY id FOR SHARE`.
   - Two probe tests, using NOWAIT from a second connection, show which row is held while the PUT waits.
   - A 16-way mixed PUT and PATCH run finishes with no error and no level-50 log line.
   - The first-time tier insert uses `ON CONFLICT (tier) DO UPDATE` (a mutation that removed it was killed).
   - Callbacks only assign to a local `memory` variable and the memo is cleared after commit, so a `withTx` retry is safe.
   - I checked the trigger text in migration 0005: the tier trigger fires only for `provider_id` updates, so the probe-only persist (tier rows only, no provider lock) cannot take a provider lock after a tier lock.
9. `path` is split at `&` and `;`, decoded up to three times with `URLSearchParams`, matched with the DB regex, and `;name=` matrix parameters are checked. Probe results: `%6Bey`, `%256Bey`, `ap%69-key`, `;key=`, `%2574oken` and `access%5Ftoken` are refused; `?api-version=` passes. The mutations for decode, matrix and `;` split were killed.
10. Every provider update (also a no-op), tier PUT and Test connection calls `clearEffortMemory` and `clearSchemaMemory` for every tier of the provider, with the old and the new address, plus `{baseUrl, model}` of the tested model for a provider test. An Admin re-enable is tested end to end against the fake server and the real `ModelClient`.
11. The two handler ports write only the tier row (`IS DISTINCT FROM`, no provider lock) and write a system audit row (`actor_id` null, `bySystem: true`). They are wired in `main.ts` before the runtime. `tierCallConfig` and `loadTierCallConfig` pass `jsonSchemaMode` and `reasoningEffortSupported`. The "does not write twice" and "next config carries it" cases are tested, and a mutation that removed `IS DISTINCT FROM` was killed.
12. Tests persist in one transaction: capabilities merge per field (absent keeps old), `tierColumnChanges` allows only native or prompt_only and handles number, null and absent `detectedContext`, and `detectedContextAfterChange` is used by the tier PUT. `updated_at` is not moved by a test result.
13. Cancelled, timed-out, client-disconnect and aborted-signal tests all store nothing and write no audit row. `runConnectionTest` always gets `timeBudgetMs`. Conservative merge is tested at unit level and end to end (`good-model` and `weak-model` give `toolCallsReliable: false`, `prompt_only`, with per-tier schema modes exact).
14. After any Test or probe, the memory of every tier of the provider is cleared (also on the cancelled path). Probe-only persists through `tierUpdateFromProbe`, and a full-window pass clears an older bound.

Other points:

- Audit `details` use ids, enums, counts and a boolean only. The new `reason` is an enum.
- No logging in the service. `onError` logs name and code only.
- Style: named exports, interfaces, no `any`, `.js` specifiers, no Node-24-only APIs, no `import.meta`.

## Findings

No HIGH and no MEDIUM.

### L1. `docs/decisions.md` lacks the `modelConnected` definition
- Where: acceptance line 5; `docs/decisions.md` is unchanged. The definition is only in `.agents/notes/P3-11-decisions.md`.
- Problem: the acceptance line says to record the definition in `docs/decisions.md`. The coder deferred this to the coordinator.
- Fix: the coordinator must merge the notes file into `docs/decisions.md` (as for P3-04 and P3-10) before the commit.

### L2. Persisting capabilities for a provider edited during the test is untested
- Where: `service.ts:817` (`row.updated_at.getTime() !== group.testedAt.getTime()`).
- Problem: removing the stale-provider check, which design 9.7 now promises, leaves all tests green (mutation survived). Only the tier-remap case is tested.
- Fix: add an integration test that starts a slow provider test, PATCHes `baseUrl` or `timeoutMs` meanwhile, and expects `stored: false`, empty capabilities and no audit row.

### L3. Tier results are stored although the provider was edited during the test
- Where: `service.ts:836-843` (tier match checks only `provider_id` and `model`).
- Problem: `reasoning_effort_supported`, `json_schema_mode` and `detected_context` are stored for a tier whose provider kept its id but got a new `base_url` or `path` while the test ran. They describe the old address. The provider's own capabilities are correctly skipped by the `updated_at` check.
- Fix: in `persist`, skip a tier when `locked.get(provider_id)?.updated_at` differs from the tested provider's `updated_at`. This needs the tested provider row in `Learned`; a provider not in `locked` (probe-only) must be read for this.

### L4. Lock order for multi-provider Test results, and the window-changed rule, are untested
- Where: `service.ts:802` (`ORDER BY id FOR NO KEY UPDATE`) and `service.ts:846-849` (`context_window` compare).
- Problem: removing `ORDER BY id`, removing `.sort()` of `providerIds`, or dropping the window check all survive the suite. AGENTS.md lists "Test connection results" in the lock order. The code is correct as written, but nothing holds it.
- Fix: add a NOWAIT probe like the tier PUT one for a tier test over two providers, and a test that changes `context_window` while a `probe=1` test runs and expects `detected_context` unchanged.

### L5. `lockActor`'s active-admin check and the `scrub` layer are not exercised
- Where: `service.ts:421-426`, `service.ts:944-946`.
- Problem: both mutations survive. Demoting or deactivating the actor between the route check and the transaction is untested. The `redactDeep` layer is untested because the client already reports fixed sentences.
- Fix: a test that demotes the admin in the database and calls the service directly, expecting `forbidden`. A unit test that gives `testProvider` a client whose report contains the registered secret and checks it is masked.

### L6. `extra_body` credential words are whole words only
- Where: `src/shared/providers.ts:209-231`.
- Problem: run-together or all-caps names pass: `accesstoken`, `ACCESSTOKEN`, `secretkey`, `clientsecret`, `bearertoken`. The coder's choice (so `max_tokens` stays allowed) is documented, and `apiKey`, `api_key`, `x-api-key`, `accessToken` and nested keys are caught. The acceptance line says "look like credentials ... case-insensitive".
- Fix: additionally test the lower-cased joined key with the suffixes `token`, `secret`, `key`, `password`, `passwd`, `bearer` and `credential`, but not a plural `tokens` and not a word such as `monkey`. Alternatively add `accesstoken`, `secretkey`, `clientsecret`, `privatekey`, `bearertoken`, `sessiontoken` to the set.

### L7. A no-op PATCH of `extraBody` in another key order writes a change and an audit row
- Where: `service.ts:558-563`.
- Problem: `row.extra_body` comes back from jsonb in jsonb's key order, so `JSON.stringify` differs from the request's order for the same content. That counts as a change (`fieldCount` 1). The comment says "compare as stored text", but the text is not canonical.
- Fix: compare with a key-sorted deep stringify, or let the database decide with `extra_body IS DISTINCT FROM $n::jsonb`.

### L8. A handler port can flag a tier that was just remapped
- Where: `service.ts:1101-1107`.
- Problem: the port updates by tier name only. A call that started on the old model and is rejected after an Admin PUT remaps that tier writes `false` or `prompt_only` on the new mapping, which was reset to null on purpose. The window is small.
- Fix: pass the tier's provider id and model (the ports only get the tier today), or at least add `AND updated_at <= call start`. If the port signature cannot change now, record it as a known limitation in decisions.

### L9. Small items
- `service.ts:625`: tiers come back alphabetically (planner, triage, writer). The UI will probably want triage, writer, planner.
- `providers.ts:388`: `extraBody` issue paths are built with `found.split('.')`, so a key containing `.` or an array index gives a wrong field path (cosmetic).
- `providers.ts:327-335`: a header value with characters above Latin-1 is accepted, and Node's `http` will refuse it only when the request is made (the test shows a failure, not a corrupted write).
- `service.ts:819`: capabilities from separate tests of different models of one provider are not merged with each other; the later test replaces the fields it learned. The notes record this as a decision. The conservative merge applies within one call. Acceptance line 14 is met as written.
