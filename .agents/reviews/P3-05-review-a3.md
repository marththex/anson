# P3-05 review A, round 3

Verdict: **approved** (0 HIGH, 0 MEDIUM, 3 LOW). N1, N2 and N4 are fixed; N3 and N5 are carried. No file was modified; probes ran from the scratchpad.

## Test results

| Command | Result |
|---|---|
| `npm test -- src/server/providers test/support/test-pki`, run 1 | 4 suites, 205 tests passed |
| same, run 2 | 4 suites, 205 tests passed |
| provider-http int file, temp config without DB globalSetup, `--detectOpenHandles`, run 1 | 18 passed, no open handle report |
| same, run 2 | 18 passed; no `DEP0123` warning any more |
| `eslint`, `prettier --check` on the 9 files | clean |
| `npm run typecheck`, `npm run build` | exit 0 |

No `npm run verify` and no DB suite was run.

## N1 (overflow vs rate limit): fixed

`errors.ts:76-120`. 408 and 429 are never overflow; a body with throttling wording is never overflow; the 10 overflow patterns are unchanged. Probe (`classifyHttpError`) with realistic bodies:

| Status | Body (shortened) | Result |
|---|---|---|
| 400 | OpenAI "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens. Please reduce the length of the messages." (code `context_length_exceeded`) | overflow |
| 400 | OpenAI gpt-4o form "...128000 tokens. However, you requested 129000 tokens (100000 in the messages, 29000 in the completion). Please reduce the length of the messages or completion." | overflow |
| 400 | Groq "Please reduce the length of the messages or completion. Current length is 9000 while limit is 8192" | overflow |
| 400 | Responses "Your input exceeds the context window of this model..." | overflow |
| 400 | OpenRouter "This endpoint's maximum context length ... Please reduce the length of either one, or use the middle-out transform" | overflow |
| 400 | Anthropic "prompt is too long: 250000 tokens > 200000 maximum" | overflow |
| 500 | Ollama "prompt too long; exceeded max context length by 1234 tokens" | overflow |
| 429 | OpenAI's exact TPM text "Request too large for gpt-4 in organization org-abc on tokens per min (TPM): Limit 10000, Requested 12000. ... Visit https://platform.openai.com/account/rate-limits to learn more." | `provider_error` |
| 413 | Groq "Request too large for model ... on tokens per minute (TPM): Limit 6000, Requested 8000" | `provider_error` |
| 429 | "too many tokens in the current window" | `provider_error` |
| 400 | "Rate limit reached: too many tokens per minute" | `provider_error` |
| 502 | "upstream: too many tokens per minute rate limit" | `provider_error` |
| 429 | "Quota exceeded: input is too long for your plan quota" | `provider_error` |
| 503 | "Too many tokens being processed per day" | `provider_error` |

Through the client, a 429 "Request too large ... tokens per min (TPM)" followed by a 200 is retried (`ok`, one recorded delay of 632 ms), so the REQ-PROV-11.1 retry rule holds again.

Wrongly-excluded real overflows: none of the real context-length wordings above contains `per min/second/hour/day`, `tpm`, `rate limit`, `quota`, `too many requests` or `in the current window`. The one exclusion that could bite is a context error that carries a URL with `rate-limits` in it (my made-up case `...maximum context length 4096. See https://docs.example.com/rate-limits` stays `provider_error`); no provider I know sends that on a context error, and the failure mode is a generic error with the 300-character body prefix, so I leave it as is. Groq's 413 TPM message is now a plain `provider_error` (not retried, not overflow), which is right: the limit is not the model window.

## N2 (short header values): fixed, trade-off accepted

`client.ts:166-210`. Probe: headers `x-flag: true`, `anthropic-version: 2023-06-01`, `x-fmt: json`, `x-tenant-key: SECRETKEYVALUE123`, `x-auth: abcd1234`, `x-other: short`; the error body echoing all of them comes back as `stream is true format json version 2023-06-01 key [redacted] short [redacted]`... exactly: `true`, `json`, the date and `short` stay readable and the two real secrets are masked (auth-like names are always registered, whatever the value looks like). `x-weird: CustomSecretOpaque99` (not trivial) is masked.

The coder's stated consequence: a raw key under 8 characters in a header whose name is not auth-like is not masked. I accept it: no real API key is that short, and an auth-like name still registers it. One narrower case is worth a follow-up: a digits-only value of 16 digits in a non-auth-named header is also skipped (probe: `x-num: 1234567890123456` stays readable) because the "digits and dates" rule has no length bound. A date or time is at most about 25 characters of that alphabet, so a digits-only value of 12 or more characters with no `-`, `:` or `T` is far more likely an identifier or key. P3-06 should in any case pass the decrypted auth and extra-header values in `ProviderRequest.secrets`, which closes this regardless of the header name.

## N4: fixed

The test now uses `localhost`; the int run prints no `DEP0123`. Production code unchanged.

## Remaining (all LOW, none blocks)

- **R1.** The digits-only trivial rule above (`client.ts:185-189`): require the value to be under 12 characters, or to contain a date separator, before treating digits as trivial. P3-06 must also pass decrypted secrets in `secrets`.
- **R2 (N3, carried to P3-30).** Guard gaps: an aliased `node:net` namespace (`import n from 'node:net'; n.connect()`), only `.ts`/`.tsx` scanned, `typeof fetch` false positive.
- **R3 (N5, carried).** The int file stays in the DB-starting Jest project; the design 9.1 `client.ts`/`ModelClient` naming is for P3-06.

## Overall

Round 1: H1 (key echo through a custom-named header), M1 (undici 300 s timers) and M2 (PKI serial flake) are fixed and verified. Round 2: N1 (rate limits as overflow) is fixed and verified with the exact OpenAI wording. Tests are stable (205 unit, 18 int, run twice each, plus the five loops of round 2), lint, typecheck and build are clean. Approve.
