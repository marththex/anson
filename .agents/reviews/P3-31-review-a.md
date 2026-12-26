# P3-31 review A (round 1)

Verdict: NOT approved. 0 HIGH, 1 MEDIUM, 7 LOW.

Ran: `npm run verify` (exit 0, 198 suites, 6827 passed, 2 skipped, 96.2% lines), the touched unit tests alone, `npm run check:test-leftovers` (clean), and a real-browser pass (below).

Browser pass (throwaway script in the scratchpad, repo untouched, server stopped): seeded e2e server with fake model server, Edge, signed in as demo-alex. axe on the empty tab, the add form, the provider test panel, the provider report, the per-tier report and the edit form, in light and dark: zero violations. The API key typed in the form is not in the page after save. The only console message was the 401 of the pre-login session check.

## MEDIUM

### M1. Focus falls to `<body>` when "Add a provider" is activated
`src/web/features/settings/ModelsTab.tsx:245-250` renders the "Add a provider" button only while no create form is open. Pressing it removes the focused button and nothing moves focus into the new form (`ProviderForm.tsx` has no focus handling on mount). In the browser run: Enter on the button gives `document.activeElement` = `BODY`. A keyboard or screen-reader user has to tab from the top of the page to find the form. This is the same class of defect the P2-28 carry-over fixed with aria-disabled, and the task's "keyboard operable" line covers it. Closing the form is handled (focus returns to `add-provider`), so only the opening half is missing.
Fix: on mount of a user-opened form, focus its heading (`tabIndex={-1}`) or the Name field; or keep the button rendered and aria-disabled while the form is open. Add an RTL test that the form heading/Name has focus after the click.

## LOW

### L1. Cancel during a pending save drops the list refresh
`ProviderForm.tsx:354` (`if (!current()) return;`) and `:650` (Cancel is not inactive while `busy`). Click Save, then Cancel before the answer: the form unmounts, the request still finishes on the server, `onSaved` never runs, and the provider list (staleTime 30 s) does not show the new or changed provider. Adding it again then fails with "name taken". Fix: make Cancel aria-disabled while busy, or run the list refresh from the parent regardless of the form (call `refresh()` in a `finally`-style path).

### L2. TierMapping is remounted whenever the set of providers changes
`ModelsTab.tsx:254` uses `key={list.map(p => p.id).join(',')}`. Adding a provider while the tier form has unsaved edits silently discards the drafts and the shown test results, and aborts a running tier test (unmount cleanup). The remount exists to recompute the default provider of an empty tier. Fix: keep the component mounted and only fill empty `providerId` drafts when a first usable provider appears.

### L3. Saving tiers while a tier test runs lets stale results come back
`TierMapping.tsx:273` clears results on save, but the running test is neither aborted nor made stale; its answer then re-sets `results` (`:304`) for a mapping that is no longer the saved one. Fix: on save success call `controller.current?.abort(); testToken(); setRunning(undefined)`, or keep Save aria-disabled while a test runs.

### L4. A failed background refetch replaces the whole tab with the error
`ModelsTab.tsx:91`: `providers.isError || tiers.isError` is true when a refetch fails although data is held. After a save, a network blip in the invalidate-refetch swaps the page for "Could not load" and unmounts the tier form with its drafts. Fix: only show the error when `data === undefined`.

### L5. Per-tier "Probe again for <tier>" costs up to three probes, and its description understates it
`TierMapping.tsx:505-523`: the button is named per tier but runs `?probe=only` for all three tiers (deduplicated only when provider, model and window match). Its `aria-describedby` points at `PROBE_COST_WARNING`, which describes the cost of one window. The "runs on all three tiers" sentence is a separate paragraph (`:531`) that is not tied to the buttons. On a paid provider with three different models that is three full-window probes for one click. Acceptable against design 16.9 / REQ-PROV-09#5 because the API has no single-tier test and the page says so, but make the honesty part of the control: add the all-tiers sentence to the buttons' description (or label them "Probe all tiers"). Per-tier results and the "tested once" note are shown correctly.

### L6. Test gaps (behavior is right by reading; nothing pins it)
- No test that unmounting aborts a running test (`ConnectionTest.tsx:62-67`, `TierMapping.tsx:200-205`). Deleting both cleanups keeps the suite green. REQ-UI-10 asks for cleanup to be tested.
- No test that a second submit while `busy` sends one request for Save (provider form, tier form), Archive, or the provider "Test connection" button. Only the tier test button and "Create invite link" are covered.
- `test/integration/providers-api.int.test.ts` (~1219): the repeat test asserts `again >= first`. Removing `&& !applied.stamped` at `src/server/providers/service.ts:858` (so a time-only change is not stored) leaves `again === first` and the test still passes. The unit test covers `stamped` in `applyCapabilities`, but not the service branch. Use a fake clock or assert strictly greater.
- `subtask-tools.int.test.ts` (new case): the `naive` and `safe` run sums are computed by SQL written in the test, so they pin the test's own query, not product code. The only product assertion is `loadGuardInputs` day spend and `runUsed`. Fine as a guard for the stated rule, but say so in the test name or add the check where a real figure appears.

### L7. "From the latest test" can overstate what the time covers
`capabilities.ts` `applyCapabilities` moves `testedAt` for any test that learned at least one field, while fields it did not learn keep their older values (carry-over). The page then prints, for example, "tool calls reliable (3 of 3), ... Last tested <now>" although the tool-call value came from an earlier test. Rare (a test that skips a check), and the carry-over semantics are otherwise intact (single-model test replaces learned fields; unlearned fields stay). Consider wording "Last tested" as "Last test that stored results" or storing no time when fewer than all three fields were learned.

### L8. Smaller notes
- Extra headers textarea shows typed header values in clear text while typing (`ProviderForm.tsx:527`); the key field is masked. Acceptable (multi-line `Name: value`), mention in the field hint or mask with CSS.
- `modelTypes.ts` re-states the server report shapes by hand. I compared them with `test-connection.ts` (`inconclusive`, `bySetting`, `skipped`, `detected`): they match today, but nothing links them at compile time.
- Switching from one provider's Edit to another provider's Edit (or Test) closes the first panel and drops what was typed without a warning (`ModelsTab.tsx:60`, one `panel` state).

## Checked and fine

1. Secrets: key and extra headers are uncontrolled inputs read on submit and emptied after every attempt (`ProviderForm.tsx:357-358`); `autoComplete="new-password"` on the key, `off` elsewhere; stored values show only "set"/"not set"; no `console` use in the new files; field paths are cut at the first segment, unknown paths are dropped (`:137-146`), server messages are fixed texts; tests assert no secret in `document.body` after save, validation error and a 500 whose message contains it. The key does sit in the request body object until the call returns (unavoidable).
2. Admin only: `Settings.tsx` redirects a non-admin before `ModelsTab` mounts, so no provider or tier request is made; link hidden; a 403 shows "Only an admin can manage models." (test for both).
3. Server: `testedAt` is stored inside `capabilities` with a plain `UPDATE ... SET capabilities` (no `updated_at`, which is also what the provider-changed guard compares), and a time-only change writes no audit row (`service.ts:858-866`). Lock order is unchanged by the diff (providers ascending id, then tiers by name). Unknown jsonb keys were already kept. Budget: `BUDGET_RUN_TOKENS.max` 2,000,000 and day 200,000,000 already exist in `budgetSetInput`; the guard stops before a step once the committed total reaches the budget and tool calls run one at a time, so one crossing call (at most 2 x `MAX_CHARGED_TOKENS`) can overshoot: about 202M, far below 2,147,483,647 (the test's 8-call margin is generous). Day spend sums `model_calls` into a bigint. Nothing else sums `anson_runs` tokens (grep).
4. React: effects clean up, aborts on cancel and unmount, `useLatest` makes cancelled or older answers stale (tested by racing two tests), aria-disabled buttons plus early-return guards prevent double submission, edit form compares against the saved row and sends only changed fields, TanStack data is invalidated after save, archive, and test.
5. Accessibility: every control has a label, errors are linked with aria-describedby and aria-invalid, first problem gets focus, the summary links to fields, results use words (Passed, Failed, Inconclusive, Skipped), headings are ordered, axe clean (see above). Only M1 found.
7. "Use one model" and the Ollama buttons fill drafts only (tests assert no PUT before "Save tiers"); Ollama values come from `OLLAMA_PRESET` (none, 32768, 4096); the provider preset fills name (only if empty), format, base URL and path and is create-only.
8. Tests: RTL by role and label, fetch mocked at the boundary, no snapshots, no fixed sleeps, no internal mocks.

All ten acceptance lines are implemented; the one open item that blocks approval is M1.

---

# Round 2

Verdict: APPROVED. 0 HIGH, 0 MEDIUM, 2 LOW (new, minor).

Ran: `npm run verify` (exit 0, 198 suites, 6839 passed, 2 skipped, 96.25% lines), `npm run check:test-leftovers` (clean), and a second real-browser pass (Edge, seeded e2e server with fake model server, stopped afterwards; scripts in the scratchpad, repo untouched apart from rebuilding the gitignored `dist/`).

## Round 1 findings re-checked

- **M1 fixed.** Browser: Enter on "Add a provider" puts focus on the form heading (`H3 ... Add a provider`); Cancel returns focus to `add-provider`; Save returns it to `add-provider`. Edit puts focus on the "Edit Ollama" heading; Cancel returns it to the Edit button; opening Test keeps focus on the Test button; Close test returns to it. RTL tests cover open, Cancel and Save.
- **L1 fixed.** Cancel is `aria-disabled` and does nothing while a save runs (`ProviderForm.tsx:661-664`); test covers double Save, Cancel while busy, and the refresh afterwards.
- **L2 fixed.** `TierMapping` is no longer keyed. Browser: typed Triage model "typed-model" survived adding a provider, and the Triage provider select then showed the new provider.
- **L3 fixed.** Save aborts the running tier test and makes its answer stale (`TierMapping.tsx:283-285`); test "a late tier test answer after Save does not bring old results back".
- **L4 fixed.** Browser: with the providers GET blocked, a Test connection that triggers a refresh leaves the tier form visible and shows an inline `role="alert"` "The latest refresh failed ... Retry". Full-page error only when there is no data.
- **L5 fixed.** The per-tier probe buttons have two description ids (cost warning plus the all-tiers sentence); test asserts it.
- **L6 fixed.** New tests: unmount aborts a provider test and a tier test (asserts the real `AbortSignal`s), double submit for provider Save, tier Save, Archive and provider Test; the repeat provider test ages the stored time to 2020 first, so dropping `&& !applied.stamped` fails it; the subtask usage test now calls `loadGuardInputs` and is named for what it pins. (I checked the new tests by reading them, not by mutation.)
- **L7 fixed.** Wording is "Last test that saved results: <time>".
- **L8 fixed.** Headers textarea is masked (`-webkit-text-security: disc`; computed style confirmed in Edge); Edit and Test are `aria-disabled` while a panel is open, and a test shows nothing typed is lost when clicking another Edit. `modelTypes.ts` stays hand-written (shapes compared with the server last round).

## Regression checks

- **Default provider after unkeying:** `withDefaults` only fills a tier whose draft `providerId` is empty, with the first active LLM provider at render time. The form renders and saves from `shown` (`TierMapping.tsx:227`, `:381`), so what the select shows is exactly what the PUT sends; a tier that already has a saved provider is never changed. A save with an empty model is refused client-side, so a default provider alone cannot save a tier. Acceptable: it equals the previous first-render behavior and is visible. Minor consequence: if that first provider is later archived while the tier still has an empty draft provider, the shown default moves to the next provider; it stays visible.
- **Masked textarea:** `-webkit-text-security` is visual only; the textarea keeps its label, hint and value for screen readers (they read the real text, which is what a user typing headers wants). Chromium and Safari mask it; support elsewhere (Firefox) is not something I could test here, and the hint says "hidden in most browsers", so a user is told. Acceptable; the key field is a real password input.
- **Inline alert:** `role="alert"` announces once when it appears, sits above the page content, has a Retry button, and does not steal focus (good: the user may be typing). axe clean in light and dark.
- **axe, light and dark, all clean:** add form, edit panel open with masked textarea and aria-disabled Edit/Test, test panel, inline refetch alert.

## New findings

### L9 (LOW). "Add a provider" is still active while an Edit or Test panel is open
`ModelsTab.tsx` (Add button `onClick`): the Edit and Test buttons were made inactive while a panel is open so typed input is not dropped, but "Add a provider" is not, and it replaces the open panel (`setPanel({ kind: 'create' })`), dropping typed edit fields. Fix: apply the same `panel !== undefined` guard and `aria-disabled` to it.

### L10 (LOW). Inactive Edit/Test buttons give no reason
While a panel is open the other Edit/Test buttons are `aria-disabled` with no description; a screen-reader user hears "dimmed" without why. Add `aria-describedby` to a short hint ("Close the open panel first") or a visible note.

Neither blocks approval.
