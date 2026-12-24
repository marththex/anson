# P3-09 review B, round 2 (after fix round 1)

Verdict: **approved**. 0 HIGH, 0 MEDIUM, 3 LOW (all new and minor).

Checks run:
- `npx jest src/server/providers`: 10 suites, 1043 tests pass.
- `npx eslint src/server/providers test/support/format-contract.ts` and `tsc -p tsconfig.server.json --noEmit`: clean.
- Probes against the real `ModelClient` over the fake server, deleted afterwards.

## Verification of the fixes
| Finding | Result |
|---|---|
| **M1** | Fixed. With `omitFields:['response_format']` one request goes out natively-free with the `OUTPUT FORMAT` block in the system prompt, `schemaMode:'prompt_only'`, nothing recorded or remembered (`model-client.ts:526-535`). The same covers `extra_body` replacing `text` through `schemaKey in extraBody`. |
| **M2** | Fixed. A bad-JSON reply returns an error with `discardedUsage:[{input:10,output:5,…}]`. A cut partial JSON adds `finish:'length'` and "The reply was cut off at the output limit." Both length-cut replies are on the final `provider_bad_output` (probe: `du` holds the first cut reply's usage). `usage` is never summed, so overflow rules and calibration are untouched. The `ModelError` type carries the new fields and `modelError` copies them. |
| **L1** | Fixed, see "whitespace hold" below. |
| **L2** | Fixed. OpenAI "Invalid schema for response_format … In context=()…" retries in prompt mode with nothing recorded. "…not supported with this model", Groq's "does not support response format `json_schema`" and LM Studio "'response_format.type' must be…" are recorded. xgrammar "contains features not supported" retries without recording. A tool-parameter 400 ("Invalid schema for function…") does not trigger anything. `assertSchemaName` throws. |
| **L3** | Fixed. `z.unknown()`/`z.any()` as a property or array item throw at conversion. |
| **L4** | Fixed. `setOwn` uses `defineProperty`: the output keeps an own `__proto__` key and `Object.getPrototypeOf(r) === Object.prototype`. |
| **L6** | Fixed. A 4xx to the doubled limit becomes `provider_bad_output` with `finish:'length'` and the first usage in `discardedUsage` (probe `lenfail`). |
| **L7** | Fixed. The new anchored mentions are in `SCHEMA_MENTIONS`. xgrammar/guided_json and "unrecognized schema" now retry. |
| **L8** | Fixed, see M2. |
| **L9** | Fixed in code: `signalFor(request).aborted` is checked before the second attempt in `complete()` and `stream()`, and the error carries `cancelled:true` plus the spent usage. A test exists at `model-client.test.ts:1063`. |
| **L10** | Fixed. `ModelResponse.schemaMode` is stamped per attempt, so a fallback result reads `prompt_only`. `forceNativeSchema` skips both the memory and a stored `prompt_only`, and settings still win. |
| **L11** | Fixed (design 9.3 sentence and doc comment). |

## The whitespace hold (L1)
`model-client.ts:703-760` cannot reorder, drop or delay a terminal event:
- Whitespace-only `text` events are pushed to `held` only while nothing has been released.
- Real text, a tool call, an `error`, or a `done` that is not an empty cut flush `held` first with `yield* held`, then pass the event in order.
- An empty cut `done` drops the held whitespace and retries, or turns into the error on attempt 2.
- `done` and `error` are never held, so they are never delayed.
- The only case where held text is dropped without a terminal is a reader that ends with neither `done` nor `error`. Every reader ends with one, so this is dead code, and nothing is lost that a consumer was promised.

Contract tests cover all three paths: silent retry, leading whitespace passed in order, and a normal end with only whitespace.

## Retry bound
Every fallback iteration flips a flag that was true (effort or schema), so `withFallbacks` makes at most 3 requests per attempt. A length retry runs `withFallbacks` once more, so at most 6 in the worst case, with the memory (effort, `parameter` schema outcomes) already applied to the second round. A `value` schema outcome (schema refused, nothing remembered) is re-sent natively in the second round, which costs one extra 400 but stays inside the 6. Cancel or shutdown between attempts ends as one `cancelled` terminal.

## Ollama's "invalid JSON schema in format"
I disagree with the coder's call. The probe confirms it is recorded (`rec:['writer']`, tier pinned to `prompt_only`). Ollama raises this when its own schema-to-grammar conversion fails for the schema in the request, which is a schema-content problem like OpenAI's "Invalid schema…". Ollama is the dev and e2e default (REQ-PROV-12) and does support native mode, so one unsupported construct would pin the default tier to `prompt_only` in the database until someone retests. See L-1.

## LOW
### L-1. Ollama's "invalid JSON schema in format" should be a content cue
`schema.ts` `SCHEMA_CONTENT_CUES`. Add `'invalid json schema'` (it also covers "invalid JSON schema in format"). The prompt retry still happens, so only the permanent record changes. Add a contract or unit case with that wording and assert nothing is recorded. If Ollama also answers old versions with `invalid format: "…"; expected "json"`, that wording is not in `SCHEMA_MENTIONS`, so there is no fallback there. This is acceptable for the supported Ollama range, but worth one line in the docs.

### L-2. Inherited keys are looked up on plain objects in the reply normaliser
`schema.ts` `normalizeValue` (`properties[key]`) and `pickBranch` (`k in b.properties`). A model key such as `constructor` or `toString` is treated as a known property of the schema, so `""` or `null` for it is silently dropped, and the "knows every key" test is trivially true. It is harmless today, because Zod strips unknown keys and the value is never used as a schema. Fix: use `Object.hasOwn(properties, key)` in both places. A `.strict()` Zod schema would otherwise see one fewer unknown key than the model sent.

### L-3. `assertSchemaName` throws from `complete()` and `stream()`
`model-client.ts:512`. For a bug in the caller this is consistent with AGENTS.md, but `ModelClient.complete` otherwise never rejects. A P3-10 or P3-20 caller that builds the name from data would see an unhandled rejection or generator throw. Fine as is. Note it in the `ModelClient` doc comment, or convert the throw into a `provider_error` Result at that point.
