# P3-11 review B, round 2

**Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 3 LOW (one is new, two are leftovers from round 1).**

## What I ran

- `npx jest test/integration/providers-api src/shared/providers src/server/providers`: 16 suites, 1652 tests, all pass.
- ESLint on the changed files, Prettier `--check` and `npm run typecheck`: clean.
- `npm run check:test-leftovers`: "No test leftovers".
- 25 mutations on a copy of the repo outside the working tree. It has been deleted; the `node_modules` junction was removed with `rmdir`, and the repo's `node_modules` is intact. **All 25 were killed.** The mutations were:
  - drop the provider `updated_at` check for tiers;
  - drop the provider `updated_at` check for capabilities;
  - lock only the reported providers in `persist`;
  - lock providers in descending order in `persist`;
  - allow testing an archived provider;
  - drop the model, baseUrl or path guard in the handler-port SQL (three separate mutations);
  - drop the depth limit;
  - drop the NUL or lone-surrogate checks (key, string, `hasControl`);
  - drop the reserved-header check for `authHeader`;
  - remove each of the three credential-key rules (joined suffix, joined parts, last word);
  - drop the empty-authority check;
  - drop the dot-segment check;
  - drop the base-URL `;key=` check;
  - drop the Latin-1 header check;
  - disable route abort on disconnect;
  - make `scrub` the identity;
  - make `lockActor` always ok;
  - drop the model memory clear after a provider test;
  - drop the `detected_context` reset on a window change;
  - replace the canonical `extraBody` compare.

## Round 1 findings, one by one

- **M1 (tier learnings stored after a provider edit): fixed.**
  - `Learned.testedAt` carries the provider's `updated_at` from the start of the test.
  - `persist` locks reported and learned providers together (a probe-only test has no provider report) in ascending id, then the tiers. It skips a tier whose provider moved with `provider_changed`. A remapped tier gets `tier_changed`.
  - Tests edit the provider during a tier test, a probe-only test and a provider test, and assert unchanged rows, no audit rows and the reason in the reply. Mutants A1, A2 and A3 are killed. One of the tests starts from flags a healthy run would lift, so a wrong write shows.
- **M2 (vacuous disconnect test): fixed.**
  - The `watched` wrapper makes the service run awaitable, and the tests assert it ends quickly with `cancelled: true` and not stored, for both routes. Mutant A15 is killed.
- **L1 and L2: fixed.**
  - NUL, lone surrogates and a depth over 16 give 422 for `extraBody` (walked iteratively), omit fields, the passback field and model names. Mutants A6, A9, A9b and A10 are killed.
- **L3: fixed.** `accesstoken`, `secretkey`, `bearertoken`, `clientsecret`, `passwordhash` and `privatekey` are now refused, while `max_tokens`, `budget_tokens`, `top_k`, `keep_alive` and `monkey` pass. See N1 below for the new over-reach.
- **L4: fixed.** Field paths for `extraHeaders` and `extraBody` stop at the field name.
- **L5: fixed.** Reserved header names are refused for `authHeader` and for extra headers. Values above Latin-1 are refused.
- **L6: fixed.** An empty authority, a backslash authority, `.`/`..`/`%2e` segments and `;key=` in the base path are refused (A11, A12 and A13 killed).
- **L7: fixed.** Testing an archived provider gives 409 and makes no outbound call (A4 killed).
- **L8: fixed.** Mutants M7, M4, M5b, M18 and M20 from round 1 are now killed (A16, A17, A18, A19, A20). The `modelConnected` archived filter is unreachable by trigger and I did not require a test.
- **L9: fixed.** The handler ports receive `{model, baseUrl, path}`. The tier update joins `model_providers` without locking it, so it takes no lock that could cycle with `persist`. It only writes when the tier's current model and the provider's address match the rejected call. This guards model and address changes (A5, A5b and A5c killed).

## The known limitation the coder left

During a tier test through the real `ModelClient`, the runtime handler ports can still flag a tier when the provider rejects a field, because the mapping has not changed.

- **Verdict: acceptable.** The rejection is a real observation of the current mapping. It is what the port is for.
- The remapped-model and changed-address cases are guarded. A change of only the secret, headers, omit fields or timeout during a test can still let the port write one flag from a call made with the old settings. The Admin can re-enable the flag, which clears the memory.
- It is the same behaviour as outside a test, so I do not count it.

## Regression checks

- **Lock order:** the handler-port SQL reads the provider by join without locking. `persist` locks providers `FOR NO KEY UPDATE`, then tiers, in the same order as the tier PUT. Tier-only writers (the ports) hold one lock, so no cycle is possible. The mutation test for descending order is killed.
- **No network call inside a transaction:** the tests run first and `persist` runs afterwards. The `memory` list is rebuilt on each `withTx` retry.
- **Secret echo:** the response paths no longer carry record keys. The scrub, malformed-body and credential-in-URL tests still hold.
- **Archived providers:** a tier mapping to one still gets 409, and testing one gets 409 before any decrypt or outbound call.

## Findings

### N1 (LOW) The credential-key rule rejects legitimate non-secret `extra_body` keys that end in `key` or `token`

- **Where:** `src/shared/providers.ts`, `looksLikeCredentialKey` (the `LAST_WORDS` rule).
- **Evidence:** I ran the function against about 70 keys of known providers. These are refused:
  - `prompt_cache_key` (an OpenAI request parameter);
  - `cache_key`, `partition_key`, `routing_key` and `idempotency_key`;
  - `stop_token`, `eos_token`, `bos_token` and `pad_token`.
- `max_tokens`, `max_completion_tokens`, `top_k`, `keep_alive`, `num_ctx`, `chat_template_kwargs`, `thinking`, `enable_thinking`, `thinking_config`, `stop_token_ids`, `logit_bias`, `response_format`, `service_tier`, `session_id` and `safety_identifier` all pass.
- `extra_body` is the only way to send an optional parameter like `prompt_cache_key`, so there is no workaround today.
- **Fix (optional):** a small allow-list of known non-secret names, checked first (`prompt_cache_key`, `cache_key`, `partition_key`, `routing_key`, `idempotency_key`, `stop_token`, `eos_token`, `bos_token`, `pad_token`). Alternatively keep the rule and add the names to the form help text.

### L-a (LOW, carried over, unchanged) Capabilities merge per call

- A later single-model provider test overwrites the three capability fields that an earlier tier test merged conservatively. Documented in the decisions file. The tier rows keep exact per-tier values.

### L-b (LOW, carried over, unchanged) No rate limit on the test routes

- The test routes have only the global rate limit and the 5-minute budget. Accepted in decisions.

## Approval

Approved: 0 HIGH, 0 MEDIUM. N1 is worth a follow-up but does not block.
