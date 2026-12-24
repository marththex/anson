# P3-09 review A (strict schemas, schema fallback, length retry)

Verdict: **approved** (0 HIGH, 0 MEDIUM, 8 LOW).

Run: `npx jest src/server/providers` passes (10 suites, 969 tests). ESLint, Prettier and `tsc -p tsconfig.server.json` are clean on the changed files. Probes ran from the OS temp/scratch dir and are deleted.

## Acceptance
1. `toStrictSchema`: met. Probed (Zod 4 `z.toJSONSchema`, `io:'input'`): all properties required, `additionalProperties:false` on root, `$defs`, array items, union branches, nested objects; optional/defaulted primitives `type:[T,'null']` with `null` added to `enum`; objects/arrays/refs/consts wrapped as `anyOf:[x,{type:'null'}]` with the description outside; a union gets a null branch; `default`, lengths, ranges, `pattern`, `email` etc. stripped; `date-time` kept; `$ref:'#'` recursion and shared `$defs` work; `description` kept; transforms/coerce are fine on the input side. `""`/`null` are removed only for non-required properties. A required `''` or `null` is left alone (probed: `{a:'',b:null}` passes), and a `null` the property's own schema accepts is kept. Defaults apply (also nested `.default({...})`). A `__proto__` key is harmless (it only changes the local copy's prototype and Zod strips it).
2. Fallback: met. One 400 that names the schema field gives one prompt-only retry, the tier is recorded through `onJsonSchemaUnsupported`, and the reply is parsed and Zod-validated in both modes. `prompt_only` sends no native field (`promptOnlyRequest`). A stored `prompt_only` is honoured and `native` does not override the memory. The effort and schema fallbacks compose: each field is dropped at most once, so a call makes at most 3 requests and the loop terminates. The memory is set before the handler is awaited, so parallel calls record once. A throwing handler is ignored. `clearSchemaMemory` shares `clearMemos` with the effort memory, and tests cover it.
3. Length retry: met (`isEmptyLength`: finish length, `text.trim()===''`, no tool calls). The doubling goes through each adapter's own limit field (the contract tests assert `tokenLimit` on both formats). The second empty reply is `provider_bad_output` with a fixed message, and in stream mode an `error` event with `streamFormat`.

## Findings (no HIGH, no MEDIUM)

### LOW-1 `omit_fields` / `extra_body` can leave a schema request with no schema anywhere
`model-client.ts:359-381`. If a provider row has `response_format` in `omit_fields`, the native field is removed after the build, and `promptOnlyRequest` is not applied because `sendSchema` is still true. The model then gets no format instruction, and the failure is `provider_bad_output` or a retry loop in the agent. The same happens for Responses when `extra_body.text` (for example `{verbosity}`) is merged: `schemaKey in extraBody` makes `schemaSent` false. Fix: when `request.responseSchema` is defined and the schema key is omitted by the provider settings, build the request with `promptOnlyRequest` (without recording the tier). Add one test.

### LOW-2 Shutdown between the two length attempts is not reported as cancelled, and no test covers a cancel or close during the retry
`model-client.ts:442` (`withFallbacks` returns a plain `provider_error` CLOSED_MESSAGE) with `complete()` at 525-527 and `stream()` at 605-623. If `shutdown()` runs after a first empty-length reply, the second `completeOnce` or `streamOnce` returns the "closed" error with no `cancelled: true`, although the call was in flight (design: in-flight calls end as cancelled). A caller abort between attempts is fine (`http` returns cancelled). Fix: before the second attempt, if `signalFor(request).aborted`, return the cancelled error (as `client.ts` builds it). Add tests for abort and `shutdown()` during the retry, in complete and stream.

### LOW-3 The first attempt's usage is lost
`model-client.ts:522-535, 598-628`. A length retry returns only the second reply's `usage`, and on the final `provider_bad_output` no usage at all. The first call spent up to `maxOutputTokens` (the whole reason it was empty). The agent loop's per-run budget (REQ-TOOL-08#3) therefore under-counts. Fix: add the first usage to the second response (or carry it on the error), or record it as a P3-20 carry-over.

### LOW-4 The "nothing was shown twice" claim ignores whitespace-only text events
`model-client.ts:593-597`. `isEmptyLength` trims, so a stream that sent `"\n\n"` as a `text` event and then ended `length` is retried, and the consumer has already shown that whitespace. The type contract (`done.response.text` is authoritative) covers the result, but the comment's "sent no text event" is wrong. Fix: change the comment, or retry only when no text event was sent.

### LOW-5 Mention recall, and an unvalidated schema `name` that can wrongly pin the tier
`schema.ts:307-316`. The precision choices are good (bare "schema" and "strict" excluded, error fields only, echoes ignored). Recall misses llama.cpp-style wording that says only "JSON schema conversion failed" or "Unrecognized schema" (a bare "json schema" is excluded), so those servers get no fallback. Also `completeStructured` documents `name` as letters, digits, `_`, `-` but does not validate it. An invalid name makes OpenAI return a 400 that names `response_format`, and that records `prompt_only` for the tier. Fix: validate `name` against `/^[A-Za-z0-9_-]{1,64}$/` (and throw as a bug), and consider the phrases `json schema conversion` and `unrecognized schema`.

### LOW-6 `extractJson` limits
`structured.ts:101-121`. Safe: linear, at most 8 `{` starts, no regex backtracking (probed 8 MiB of `{`, quotes, backticks and fences in 0 to 150 ms; the whole reply is capped at 32 MiB by the HTTP layer). Gaps: prose with 8 or more earlier brace groups hides the real JSON, and a top-level array reply is parsed but never unwrapped. There is no explicit size cap in the function itself (it relies on `MAX_REPLY_BYTES`). Optional: cap the text length passed to the scan.

### LOW-7 `z.unknown()` / `z.any()` produce an invalid strict schema instead of throwing
`schema.ts:94-117`, `164`. An optional `z.unknown()` gives `anyOf:[{},{type:'null'}]` and an array of `z.unknown()` gives `items:{}`. Strict providers reject a schema node without a type, and that comes back as a 400 that names `response_format`, which pins the tier to `prompt_only`. Fix: `fail(path, 'an untyped value')` for a node with no `type`, `anyOf`, `$ref`, `enum` or `const`.

### LOW-8 Error message paths can carry short model-chosen identifiers
`structured.ts:43-58`. Segments are masked unless they are plain identifiers of at most 40 characters. For `z.record` and similar, a model-chosen key such as `ignoreprevious` would appear. Records are refused by `toStrictSchema`, so this cannot happen for native schemas today. Fine as is.

## Test quality
Tests assert request counts, handler call counts, sent bodies and per-format limits via the shared contract (both formats, stream and complete). I found no timing dependence. The gaps are in LOW-1, LOW-2 and LOW-4. AGENTS.md rules: named exports, `interface`, no `any`, `.js` specifiers, no `import.meta`, no logging, and Result for expected failures all hold.
