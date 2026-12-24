# P3-11 review B (round 1)

**Verdict: NOT APPROVED. 0 HIGH, 2 MEDIUM, 9 LOW.**

I did not read review A or its verdict file.

## What I ran

- `npx jest test/integration/providers-api src/shared/providers src/server/providers/capabilities src/server/providers/vendor-names`: 4 suites, 213 tests, all pass.
- `npx eslint` on every changed and new file: clean. `npx prettier --check`: clean. `npm run typecheck`: clean.
- `npm run check:test-leftovers`: "No test leftovers" (run after the integration runs).
- A throwaway integration file, `test/integration/zz-review-b.int.test.ts`, deleted afterwards. Its probes were:
  - malformed JSON bodies with a secret in them;
  - NUL and lone-surrogate strings;
  - a deeply nested `extraBody`;
  - URL and path tricks;
  - `extra_body` key evasions;
  - a provider edited while a tier test ran;
  - a test of an archived provider;
  - a route-level disconnect.
- 28 mutations on a copy of the repo outside the working tree (scratchpad, `node_modules` junctioned, deleted afterwards). Each ran the three provider suites. 21 were killed. 7 survived and are listed under L8 and M1/M2.

## Checked and found correct

**Admin and CSRF**
- All seven routes call `requireAdmin` and answer `no-store`. The tests cover 401/403 for no session and non-admin, and 403 `csrf_failed` for every unsafe method.
- Every writing transaction re-checks `isActiveAdmin` after `lockUsers(... 'share')` before any provider or tier lock. This is correct in code, but untested (L8).

**Secret leakage**
- A malformed JSON body that contains the key gives a generic 400, and neither the response nor the debug log carries the key. The logging hook logs name and code only.
- Zod problems are mapped to fixed sentences. For a wrong-typed `secret`, an unknown key, `userinfo@` in the URL and a secret in `path`, no secret value comes back.
- `secret`, `extraHeaders` and decrypt failures are never echoed. Views show `secretSet` and `headersSet` only, archived providers included.
- Audit `details` hold ids, enums and counts only. The schema is a strict object.

**URL and path validation**
- Rejected, or normalised to the same meaning:
  - `ftp:`, `javascript:` and `http://u:p@h`;
  - `\t` and newlines;
  - `a.com\@b.com`, which becomes `/@b.com`;
  - an IPv6 host and `0x7f.1`;
  - a full-width host;
  - an out-of-range port;
  - `%40` in the host.
- `%6Bey=`, `%256Bey=`, `;key=` (in the query and as a matrix parameter in the path), `Api%2DKey` and `?Key=` are refused. A plain `?api-version=` is allowed.
- Cred smuggling through `extra_body` is checked, nested and in arrays.
- A body with more than 20 headers is refused (422). A body that makes the encrypted blob too big hits the DB check and gives a 422, not a 500.

**Locks and retries**
- The lock order is correct. The tier PUT locks providers `FOR SHARE` in ascending id, then tiers by name. `persist` locks providers `FOR NO KEY UPDATE` in ascending id, then tiers. The handler ports touch one tier row and do not fire the `update of provider_id` trigger, so there is no cycle.
- All `withTx` callbacks assign `memory` or return values only. `clearMemory`, audit writes after commit and network calls all happen outside the transaction. No network call runs inside a transaction or under a lock; tests run first, then `persist` runs in a short transaction.

**Cancelled and timed-out tests**
- A cancelled or timed-out test persists nothing (M6 mutant killed).
- The route aborts on client disconnect. I confirmed this against real code: `DONE after 30 ms [cancelled: true, stored: false]`. The test for it is vacuous, though (M2).

**Other**
- Memory is cleared for every tier after a test, a provider update (also a no-op) and a PUT.
- The handler ports are idempotent through `IS DISTINCT FROM` and write a system audit row.
- `modelConnected` and the tier PUT upsert are correct.
- The Ollama preset and the vendor scan are sound.

## Findings

### M1 (MEDIUM) A provider edited while a tier test runs still gets that test's learnings stored on its tiers

- **Where:** `src/server/providers/service.ts:827-860` (the tier loop of `persist`). Documented as `docs/design.md` 9.7 item 7 ("a provider or tier edited while the test ran stores nothing") and decisions line "stale detection".
- **Problem:** `persist` only compares `updated_at` for the provider's capabilities. A tier is skipped only if its `provider_id` or `model` changed. Anything else about the provider can change mid-test: base URL, path, secret, extra headers, extra_body, omit_fields.
- **Evidence:** I started `POST /api/admin/tiers/test` against a provider whose script rejected `reasoning_effort`. During the test I PATCHed the provider (`timeoutMs`). The response said `stored: true` for all three tiers, and all three rows got `reasoning_effort_supported = false`. With a PATCH of `baseUrl` or `omitFields` the same code path runs.
- **Impact:** Flags learned from the old endpoint or settings are written onto a tier that now points elsewhere. `reasoning_effort_supported=false` silently stops sending the effort field. `json_schema_mode=prompt_only` and `detected_context` have the same problem.
- **Test gap:** mutation M1 (delete the provider `updated_at` check) survives. No test edits a provider during a test.
- **Fix:**
  - Add `providerTestedAt` to `Learned`. In `persist`, lock the providers of the learned tiers as well. They must be in the ascending-id lock set; in probe-only mode `learned.providers` is empty, so build the set from both.
  - Skip a tier whose provider's `updated_at` moved.
  - Add integration tests that PATCH `baseUrl` (or the secret) during a tier test, a probe-only test and a provider test, and expect `stored:false` and unchanged rows. These fail on M1.

### M2 (MEDIUM) The disconnect test does not test the route's disconnect handling

- **Where:** `test/integration/providers-api.int.test.ts:1266-1311`.
- **Problem:** the test waits until `effortCalls.length > 0`. `runConnectionTest` itself calls `clearEffortMemory` when it starts, so that is true immediately. The test then asserts `fake.requests` has length 1, an empty `capabilities` and no audit rows. All of that is true while the service is still running, hanging on the `hang` script, with a 60 s budget left. The service call is never awaited and keeps running after the test.
- **Evidence:** mutation M14 (`abortOnDisconnect` never aborts) survives. I wrapped the service in a second app and saw the real route abort after 30 ms with `cancelled: true`. So the code works; the test proves nothing.
- **Fix:**
  - Wrap `testProvider` and `testTiers` in the test (or take a hook) so the test can await the service's completion.
  - Assert it finished quickly (for example in under 2 s against a 60 s budget) with `report.cancelled === true` and `stored === false`.
  - Do the same for `POST /api/admin/tiers/test`.

### L1 (LOW) NUL and lone surrogates reach the database and give a 500

- **Where:** `src/shared/providers.ts:344-360` (`extraBodyField`, `omitFieldsField`, `passbackField`) and `tierEntrySchema.model`.
- **Evidence:** I got a 500 `internal` for `extraBody {"a":"\u0000"}`, `extraBody {"a":"\ud800"}`, `omitFields ["a\u0000b"]`, `reasoningPassbackField "a\u0000"`, the tier `model` `"m\u0000x"` and a PATCH with `omitFields ["a\u0000"]`. A lone surrogate in `omitFields` or `model` is silently stored as U+FFFD.
- **Fix:**
  - Reject `\u0000` and lone surrogates in these strings with the shared `hasControl` check, and walk the `extraBody` strings.
  - Alternatively map pg 22021, 22P05 and 22P02 to 422 in `mapProviderDbError`.

### L2 (LOW) A deeply nested `extraBody` is a 500

- **Where:** `findCredentialKey` (recursive) and `JSON.stringify` in the superRefine, `src/shared/providers.ts:224-240, 352`.
- **Evidence:** `{"a":[[[...]]]}` with 20,000 levels (about 40 KB, under the 64 KB limit) gives a 500 (stack overflow). 200,000 levels gives 422.
- **Fix:** walk iteratively, or enforce a depth limit (for example 32) before recursing.

### L3 (LOW) Several credential-like `extra_body` keys are accepted

- **Where:** `src/shared/providers.ts:179-215` (whole-word match only).
- **Evidence:** I got 201 for `accesstoken`, `ACCESSTOKEN`, `secretkey`, `bearertoken`, `clientsecret`, `passwordhash` and `privatekey`. `x_apikey` and `auth_token` are refused. The decisions note explains the whole-word choice to keep `max_tokens`.
- **Fix:** also flag a single word that ends in `token`, `secret`, `password`, `passwd` or `key` (but not plurals such as `tokens`). Add tests for these.

### L4 (LOW) Field paths echo user-supplied names

- **Where:** `src/server/api/admin-providers.ts:21-33`.
- **Evidence:** `extraHeaders: {"<name>": 5}` returns the path `extraHeaders.<name>`. `extraBody.options.<key>_token` is returned the same way for a credential key. These are names, not values, but someone who pastes a secret as a key leaks it into the response.
- **Fix:** cut record-key segments out of `path` for `extraHeaders` (and for the credential message, keep only the top-level `extraBody`).

### L5 (LOW) Reserved header names are not enforced for `authHeader` and a few more

- **Where:** `src/shared/providers.ts` (`authHeaderField`, `RESERVED_HEADERS`).
- **Evidence:** `authHeader: "Content-Length"` gives 201. An extra header `content-type: text/plain` is also accepted.
- **Fix:** apply the reserved list to `authHeader`. Consider adding `content-type`, `accept-encoding` and `authorization` (when it clashes with `authHeader`) to what extra headers may not override.

### L6 (LOW) Base URL: matrix credential and empty authority

- **Where:** `normalizeBaseUrl`, `src/shared/providers.ts:130-150`.
- **Evidence:**
  - `http://a.com/v1/..;key=1` is accepted. The `;key=` check runs only for `path`.
  - `http:///v1` is stored as `http://v1`, so the empty host silently becomes the first path segment.
- **Fix:**
  - Apply `pathHasCredentialParam` to the base URL's pathname.
  - Reject a raw URL with nothing between `://` and the next `/`.

### L7 (LOW) An archived provider can still be tested

- **Where:** `src/server/providers/service.ts:864-870` (`testProvider`).
- **Evidence:** `POST /api/admin/providers/:id/test` on an archived provider returned 200 and made 9 outbound calls with the stored key.
- **Fix:** refuse with 409 `invalid_state` ("Restore the provider first"), as the tier PUT refuses archived providers.

### L8 (LOW) Surviving mutants: tests that would not fail if the code were wrong

- **M7** (`scrub` returns the report unchanged) survives. The "echoes the key in an error" test passes because the client reports fixed sentences anyway. The belt-and-braces `redactDeep` has no test. Use a fake that puts the key into a report field the client does not sanitise, or unit-test `testProvider` with a stub client.
- **M4** (`lockActor` always ok) survives. There is no test that calls the service directly with a user who was demoted or deactivated after their session was checked.
- **M5b** (`persist` locks providers in descending id) survives. The lock-order tests cover the tier PUT only.
- **M18** (the provider test no longer clears the memory of the tested `{baseUrl, model}`) and **M20** (`detected_context` kept when `context_window` changed during a test) survive.
- **M12** (`modelConnected` without `archived_at IS NULL`) survives, but the trigger makes that case unreachable (a mapped provider cannot be archived), so it is harmless.

### L9 (LOW) A late handler-port call can flag a newer mapping

- **Where:** `createTierFlagHandlers`, `src/server/providers/service.ts:1068-1100`.
- **Problem:** the port receives only the tier name. A call in flight on the old model that gets a 4xx after an Admin PUT remapped the tier flags the new mapping.
- **Fix (optional):** the window is small; pass provider id and model through the port if the client can, and add them to the `WHERE`. Otherwise note the limitation.

### Notes (not findings)

- Capabilities merge conservatively within one call. A later single-model provider test overwrites the three fields of an earlier tier test. Documented in the decisions file, and the tier rows keep exact per-tier values.
- There is no per-route rate limit or concurrency cap on the test routes beyond the global limit and the 5-minute budget. Accepted in decisions.

## Approval

Not approved until M1 and M2 are fixed. The LOWs are fine to fix at the same time.
