# P3-06 review B, round 3

Verdict: **approved**: 0 HIGH, 0 MEDIUM, 2 LOW.
`npx jest src/server/providers`: 6 suites, 416 tests pass. No DB tests, no verify. The probes ran against a local `http` server and were deleted.

## b2 findings

- **M2 (OpenRouter `metadata.raw`): fixed.** I probed every shape through the real client (400 with `reasoning_effort: 'none'`; "retried" means a second request without the field):

  | Body | Result |
  |---|---|
  | `raw` as a JSON string | retried, recorded |
  | `raw` as plain text | retried, recorded |
  | `raw` as an object | retried, recorded |
  | `metadata` on the body instead of on `error` | retried, recorded |
  | `raw` that only echoes the request | not retried |
  | `raw` nested twice | not read at the second level, so not retried |

- **L-i (vLLM pydantic):** `extra_forbidden … input_value='none'` is now recorded (strong cue wins).
- **L-ii (Groq):** "`reasoning_effort` `none` is not supported" is a value rejection (retried, not recorded). "is not supported with this model" is recorded. "must be one of" is a value rejection.
- **Unchanged and still right:**
  - OpenAI `unsupported_value`: not recorded.
  - Azure/OpenAI "Unrecognized request argument": recorded.
  - FastAPI/Mistral `detail` lists: recorded.
- **L-iv (docs): done.** The design 9.5 paragraph describes the ordered rule, the error-fields-only reading and the memory.
- **L-iii (memo reset):** `clearEffortMemory` exists and works when the scope matches the stored strings exactly. Scope normalisation is not done; see LOW-1.

## `providerErrorText` robustness
- Recursion is bounded: `read` returns at depth 1, and a second-level `metadata.raw` is ignored (probed).
- Hostile input, timed:
  - a 60,000-deep nested array as the body, and as `raw`: 3–5 ms, no throw. Deep input is caught and falls back to the text.
  - a 5 MB plain `raw`: 8 ms, output capped at 4096.
  - a 300,000-entry `detail` list: 220 ms, capped.
- A `__proto__` key inside `raw` is read as data: only `message` came through, and nothing was polluted.
- The error text is derived only from the error fields. The body itself is never copied into an error: `bodyPrefix` is the redacted, 4 KiB-capped error text, and for a successful-reply error it comes from `providerErrorText`.
- No regression in the earlier matrix. An echoed request in an unrelated 400 still does not trigger the retry.

## LOW
1. **`clearEffortMemory` scope matches strings exactly, with no URL normalisation.** Probed, with the row stored as the memo saw it:

   | Memo entry | Scope passed | Cleared? |
   |---|---|---|
   | exact `baseUrl` | same | yes |
   | `http://h/v1/` | `http://h/v1` | no |
   | `http://h/v1` | `http://h/v1/` | no |
   | row `path ''` | scope `path '/chat/completions'` | no |
   | host `LOCALHOST` | `localhost` | no |
   | any | tier mismatch | no (correct) |
   | any | no argument | all cleared |

   A caller that passes anything but the row's exact stored strings silently leaves the memo active, so the field stays dropped until restart. P3-11 must pass the row's own `baseUrl` and `path`: add that sentence to its carry-over. Better, normalise both the memo key and the scope with `buildUrl`-style trimming and a lower-cased host, and treat an empty path as the format default.
2. **A weak cue or an incidental token can still flip a verdict.** An example is a space-delimited effort word such as ` low ` in an unrelated sentence, which makes a parameter message read as a value rejection (tier not recorded). The failure is safe: the retry still happens, and the memo covers the process. No action needed.
