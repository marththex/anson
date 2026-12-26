import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaConfig, ollamaSkipReason } from './config.js';
import { openOwner } from './support.js';

// Scenario 1 (REQ-TEST-04#2, REQ-PROV-09; design 2.5): the Admin creates the provider and the three
// tiers through the Models settings form, presses Test connection for the provider and for the tier
// mapping, and the report the UI shows equals what POST /api/admin/providers/:id/test says. It asserts
// structure and API state, never wording of model output.
test.skip(ollamaSkipReason() !== undefined, ollamaSkipReason() ?? '');
// Overrides the project's 180 s: three real test runs (UI provider, API provider, tier mapping) can
// each take minutes on a CPU-bound host (they took about 6 s on this one).
test.setTimeout(900_000);

let context: BrowserContext;
let page: Page;
let api: Api;

test.beforeAll(async ({ browser }) => {
  ({ context, page, api } = await openOwner(browser));
});
test.afterAll(async () => {
  await context.close();
});

const TIERS = ['Triage', 'Writer', 'Planner'] as const;
const TEST_BUDGET_MS = 420_000;

interface Check {
  ok: boolean;
  ms: number;
  error?: string;
  skipped?: true;
}
interface Report {
  plain: Check;
  toolCall: Check & { passed: number; of: number; warn?: 'unreliable'; inconclusive?: true };
  jsonSchema: Check & { mode: 'native' | 'prompt_only' | 'failed' };
  streaming: Check & { detected?: 'sse' | 'ndjson' | 'none' };
  warnings: string[];
}
interface ProviderTest {
  report: Report;
  stored: boolean;
}
interface TierTest {
  results: { tier: string; sharedWith?: string[]; report?: Report; stored: boolean }[];
  tiers: { tier: string; jsonSchemaMode: string | null }[];
}

const SCHEMA_TEXT = {
  native: /Mode: native/,
  prompt_only: /Mode: prompt only/,
  failed: /Mode: failed/,
} as const;
const STREAM_TEXT = {
  sse: /Format: server-sent events/,
  ndjson: /Format: newline-delimited JSON/,
  none: /Format: no streaming/,
} as const;
const UNRELIABLE = /does not make tool calls reliably/;

/** What the report block must show for `report` (the rendering rules of ConnectionReport). */
async function expectReportShown(block: Locator, report: Report): Promise<void> {
  // Structure of the verdict first: the four checks pass and the values are in the allowed sets.
  expect(report.plain.ok).toBe(true);
  expect(report.toolCall.of).toBe(3);
  expect(report.toolCall.passed).toBeGreaterThanOrEqual(1);
  expect(report.toolCall.passed).toBeLessThanOrEqual(3);
  expect(report.toolCall.ok).toBe(true);
  expect(['native', 'prompt_only']).toContain(report.jsonSchema.mode);
  expect(['sse', 'ndjson']).toContain(report.streaming.detected);
  expect(report.streaming.ok).toBe(true);

  await expect(block.getByText(/Plain call:\s+Passed/)).toBeVisible();
  await expect(
    block.getByText(
      new RegExp(`Tool call:\\s+Passed.*${report.toolCall.passed} of 3 trials passed`),
    ),
  ).toBeVisible();
  // The warning shows when fewer than 3 trials passed, in the Tool call row and again in the Warnings
  // list (the server sets `toolCall.warn` and also pushes the sentence into `warnings`); it is absent
  // for 3 of 3. ConnectionReport.test.tsx pins the n < 3 rendering, since real runs are usually 3 of 3.
  const toolRow = block.locator('li', { hasText: 'Tool call:' });
  const warningList = block.getByRole('list', { name: 'Warnings' });
  if (report.toolCall.passed < 3) {
    await expect(toolRow.getByText(UNRELIABLE)).toBeVisible();
    await expect(warningList.getByText(UNRELIABLE)).toBeVisible();
    expect(report.warnings.some((w) => UNRELIABLE.test(w))).toBe(true);
  } else {
    await expect(block.getByText(UNRELIABLE)).toHaveCount(0);
  }
  expect(report.toolCall.warn).toBe(report.toolCall.passed < 3 ? 'unreliable' : undefined);
  await expect(
    block
      .getByText(/JSON schema:\s+Passed/)
      .filter({ hasText: SCHEMA_TEXT[report.jsonSchema.mode] }),
  ).toBeVisible();
  await expect(
    block.getByText(/Streaming:\s+Passed/).filter({
      hasText: STREAM_TEXT[report.streaming.detected ?? 'none'],
    }),
  ).toBeVisible();
}

test('the Admin sets up Ollama in the UI and Test connection matches the API', async () => {
  const config = ollamaConfig();
  const name = `Ollama UI ${Math.random().toString(36).slice(2, 7)}`;

  // 1. The provider, through the form (the Ollama preset fills the fields; nothing is saved until Save).
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Models', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Add a provider' }).click();
  await page.getByRole('button', { name: 'Fill in the Ollama preset' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Base URL').fill(config.url);
  // A 16k prompt on a CPU host can take minutes (the spec timeout of 900 s, raised from the project's 180 s, is the real limit).
  await page.getByLabel('Timeout (seconds)').fill('170');
  await page.getByLabel('Retries').fill('0');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name, level: 4 })).toBeVisible();
  const providers = await api.get<{ providers: { id: string; name: string }[] }>(
    '/api/admin/providers',
  );
  const providerId = providers.providers.find((p) => p.name === name)?.id;
  expect(providerId).toBeDefined();

  // 2. The three tiers, through the form, with the values of the env.
  const tierForm = page.getByRole('form', { name: 'Model tiers' });
  for (const tier of TIERS) {
    await tierForm.getByLabel(`${tier} provider`).selectOption({ label: name });
    await tierForm.getByLabel(`${tier} model`).fill(config.model);
    await tierForm.getByLabel(`${tier} reasoning effort`).selectOption('none');
    await tierForm.getByLabel(`${tier} max output tokens`).fill('2048');
    await tierForm.getByLabel(`${tier} context window (tokens)`).fill(String(config.contextWindow));
  }
  await tierForm.getByRole('button', { name: 'Save tiers' }).click();
  await expect(tierForm.getByText('Tiers saved.')).toBeVisible();
  const saved = await api.get<{
    tiers: { tier: string; providerId: string; model: string; contextWindow: number }[];
    modelConnected: boolean;
  }>('/api/admin/tiers');
  expect(saved.modelConnected).toBe(true);
  expect(saved.tiers.map((t) => t.tier).sort()).toEqual(['planner', 'triage', 'writer']);
  for (const t of saved.tiers) {
    expect(t).toMatchObject({
      providerId,
      model: config.model,
      contextWindow: config.contextWindow,
    });
  }

  // 3. Test connection for the provider, in the UI. The response the UI got is the one the report shows.
  await page.getByRole('button', { name: `Test connection for ${name}` }).click();
  const panel = page.getByRole('region', { name: `Test connection: ${name}` });
  await panel.getByLabel('Model to test').fill(config.model);
  await panel.getByLabel('Reasoning effort').selectOption('none');
  const providerResponse = page.waitForResponse(
    (r) =>
      r.url().endsWith(`/api/admin/providers/${providerId}/test`) &&
      r.request().method() === 'POST',
    { timeout: TEST_BUDGET_MS },
  );
  await panel.getByRole('button', { name: 'Test connection', exact: true }).click();
  const uiProvider = (await (await providerResponse).json()) as ProviderTest;
  await expectReportShown(panel.locator('.connection-report'), uiProvider.report);

  // 4. The same test through the API (cookie, CSRF token and Origin as the UI sends them). A second
  // call to a real model may differ in how many of the 3 tool trials pass, so the comparison is on
  // what the verdicts guarantee: every check's ok flag, the trial count (`of`), the schema mode and
  // the stream format; `passed` only has to be in 1..3 and agree with its own warning.
  const apiProvider = await api.send<ProviderTest>(
    'POST',
    `/api/admin/providers/${providerId}/test`,
    { model: config.model, reasoningEffort: 'none' },
  );
  const shape = (r: Report): unknown => ({
    keys: Object.keys(r).sort(),
    plain: r.plain.ok,
    toolOk: r.toolCall.ok,
    toolOf: r.toolCall.of,
    schemaOk: r.jsonSchema.ok,
    schemaMode: r.jsonSchema.mode,
    streamOk: r.streaming.ok,
    streamFormat: r.streaming.detected,
  });
  expect(shape(apiProvider.report)).toEqual(shape(uiProvider.report));
  expect(apiProvider.report.toolCall.passed).toBeGreaterThanOrEqual(1);
  expect(apiProvider.report.toolCall.passed).toBeLessThanOrEqual(3);
  expect(apiProvider.report.toolCall.warn).toBe(
    apiProvider.report.toolCall.passed < 3 ? 'unreliable' : undefined,
  );
  expect(apiProvider.stored).toBe(true);

  // 5. Test connection for the tier mapping, in the UI. All three tiers share one provider and model,
  // so the server tests once and every tier's result carries that report and names the tiers that share it.
  const tierResponse = page.waitForResponse(
    (r) => r.url().endsWith('/api/admin/tiers/test') && r.request().method() === 'POST',
    { timeout: TEST_BUDGET_MS },
  );
  await tierForm.getByRole('button', { name: 'Test connection for triage' }).click();
  const uiTiers = (await (await tierResponse).json()) as TierTest;
  expect(uiTiers.results.map((r) => r.tier).sort()).toEqual(['planner', 'triage', 'writer']);
  const reports = uiTiers.results.map((r) => r.report);
  const tierReport = reports[0];
  if (tierReport === undefined) throw new Error('the tier test returned no report');
  for (const r of uiTiers.results) {
    expect([...(r.sharedWith ?? [])].sort()).toEqual(['planner', 'triage', 'writer']);
    expect(r.report).toBeDefined();
  }
  const tierBlocks = tierForm.locator('.connection-report');
  await expect(tierBlocks).toHaveCount(3);
  // The form lists the tiers as triage, writer, planner.
  for (const [i, tier] of (['triage', 'writer', 'planner'] as const).entries()) {
    const report = uiTiers.results.find((r) => r.tier === tier)?.report;
    if (report === undefined) throw new Error(`the tier test returned no report for ${tier}`);
    await expectReportShown(tierBlocks.nth(i), report);
  }
  // The tier report has the same shape as the provider report from the API.
  expect(shape(tierReport)).toEqual(shape(apiProvider.report));
  // What the test learned is on the saved tiers, and it is the mode the report shows.
  for (const t of uiTiers.tiers) expect(t.jsonSchemaMode).toBe(tierReport.jsonSchema.mode);
});
