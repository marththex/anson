# P3-04 review B, round 2: migration 0005 (model providers and tiers)

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 2 LOW (neither blocks).

## Evidence

| Check | Result |
|---|---|
| `npx jest test/integration/migration-0005 test/integration/grants test/integration/migrate test/integration/isolation`, run twice | 4 suites, 137 tests passed both times |
| `npm run check:test-leftovers` | "No test leftovers." |
| `npm run lint`, `npm run typecheck` | clean |
| Scratch probe `probe2.mts` (throwaway embedded Postgres): the path regex on 25 candidate paths, and the `\x76313a` bytea comparison | results below |

## Round 1 findings, re-checked

- **MEDIUM-1 (`created_at`): fixed.** Both tables now have `created_at timestamptz not null default now()` (`0005_providers.sql`, before `updated_at` in each). The exact column-set tests include it, and the 137 tests pass.
- **MEDIUM-2 (Azure `api-version`): fixed.** `path` allows `?` and rejects `#` and credential-like parameter names. The tests accept `/chat/completions?api-version=2024-02-01`, `/openai/deployments/x/chat/completions?api-version=2024-10-21` and `...?api-version=...&deployment=gpt`. They reject a long list of key, token, secret, signature, sig, auth and code forms in mixed case. `base_url` still bans `?` and `#`, which is fine because the query belongs in `path`.
- **LOW-1 (poll bound): fixed.** `waitUntilBlocked` uses a 10 s deadline (`test/integration/migration-0005.int.test.ts:622-624`).
- **LOW-2 (envelope check): fixed and correct.**
  - `substring(col from 1 for 3) = '\x76313a'` is a bytea comparison against the bytes `v1:`. My probe shows `substring('v1:abc'::bytea from 1 for 3) = '\x76313a'` is true, and the constraint rejects plaintext, `v2:`, 48 bytes, more than 64 KiB and random bytes in the tests.
  - The minimum of 49 is right for `encrypt()` in `src/server/security/crypto.ts`: `v1:` (3) + IV 12 bytes as base64 (16, no padding) + `:` (1) + a 1-byte ciphertext as base64 (4) + `:` (1) + 16-byte tag as base64 (24) = 49. The test asserts `encrypt('x')` is exactly 49 bytes and is accepted.
  - An empty plaintext (45 bytes) is rejected, which matches "an empty value is not stored".
  - The only coupling is that a future `v2:` envelope needs a migration that loosens the check. That is the documented trade-off and acceptable.
- **Trigger race tests: no regression.** The 4 two-connection tests pass in both runs, as do the grants and isolation suites.

## The `path` rule against real provider parameters

The rule is `path !~* '[?&]([^=&]*(key|token|secret|passw|pwd|signature|auth|credential)[^=&]*|sig|code)='`. Probe results:

| Parameter | Result | Verdict |
|---|---|---|
| `api-version`, `api-version=1&deployment=g` (Azure OpenAI, Azure AI Foundry) | accepted | right |
| `alt=sse` (Gemini and Vertex streaming) | accepted | right |
| `encoding`, `code_interpreter` | accepted | right |
| `key` (Gemini), `subscription-key`, `x-goog-api-key`, `Ocp-Apim-Subscription-Key`, `apikey`, `sv=...&sig=` (Azure SAS) | rejected | right, these are credentials |
| `code` (Azure Functions host key) | rejected | the exact `code` match is justified: it is a real credential parameter and `code` is an unlikely config parameter |
| `max_tokens`, `keyword`, `oauth_version`, `tokenizer` | rejected | false positives, but no real provider takes them as query parameters (they are body fields, and `extra_body` carries them). Substring matching is deliberately wide, and the cost of a rare false positive is one field error. Judged sensible. |

OpenRouter, Ollama, LM Studio and Cloudflare AI Gateway use no query parameters, so none is affected. Vertex and Azure AI Foundry use a bearer or `api-key` header, which goes in the encrypted columns.

## Remaining findings (LOW)

- **LOW-A. The path rule is a guard against accidents, not against evasion.**
  - It is accepted for a percent-encoded name (`?%6Bey=abc`), a `;` separator (`?a=1;key=2`), and names such as `jwt`, `sas`, `bearer`, `session`. A valueless `?key` is also accepted, but it holds no secret.
  - This is not a security hole: the admin could equally type the key anywhere, and the aim is to stop a pasted `...?key=` URL.
  - Optional hardening for P3-11, to add to its URL validation: parse the path with `URLSearchParams` (it decodes names) and apply the same name test to each decoded name, and also reject `jwt|bearer|session|sas`. The migration needs no change.
- **LOW-B. Carried to P3-11 (round 1 LOW-3 and LOW-4).** Lock provider rows in ascending id order before writing tiers or providers (I reproduced a `40P01` between a tier insert and a provider edit; `withTx` retries it), and add it to the lock-order notes. Lowercase the scheme and trim the trailing slash of `base_url` before storing. The coordinator reports these are in P3-11.
