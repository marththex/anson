import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { BOARD, openAs } from './support/auth.js';
import { axeBothSchemes } from './support/axe.js';
import {
  apiFor,
  connectFakeModel,
  fakeLlmBaseUrl,
  fakeRequests,
  scriptFake,
} from './support/fake-llm-setup.js';
import type { Api } from './support/fake-llm-setup.js';
import { makeShot } from './support/shot.js';

// Settings with the fake model (P3-38; REQ-PROV-01, REQ-PROV-09, REQ-UI-07, REQ-TEST-03): add an
// Ollama-style provider that points at the fake server, run Test connection, and check the
// Models, Autonomy and Memory tabs with axe in light and dark.
const shotModels = makeShot('settings-models');
const shotTab = makeShot('settings');

let context: BrowserContext;
let page: Page;
let api: Api;

test.beforeAll(async ({ browser }) => {
  ({ context, page } = await openAs(browser, undefined, 'llm'));
  api = await apiFor(page);
  await connectFakeModel(api);
});
test.afterAll(async () => {
  await context.close();
});
// What a healthy provider says to the fixed prompts of Test connection (the same shapes as
// test/integration/providers-api.int.test.ts); the catch-all answers the plain and streaming calls.
test.beforeEach(async () => {
  await scriptFake([
    {
      name: 'tool-result',
      match: { tool: 'record_number', hasToolResults: true },
      reply: { text: 'Recorded.' },
    },
    {
      name: 'tool-call',
      match: { tool: 'record_number', hasToolResults: false },
      reply: { toolCalls: [{ name: 'record_number', arguments: { n: 42 } }] },
    },
    {
      name: 'schema',
      match: { lastUser: 'Return a JSON object' },
      reply: { json: { title: 'Connection test', count: 3, note: null } },
    },
  ]);
});

function reportOf(name: string): Locator {
  return page
    .getByRole('region', { name: `Test connection: ${name}` })
    .locator('.connection-report');
}

/** Opens the provider's test panel, types the model and runs the test. */
async function runConnectionTest(name: string): Promise<void> {
  await page.getByRole('button', { name: `Test connection for ${name}` }).click();
  const panel = page.getByRole('region', { name: `Test connection: ${name}` });
  await panel.getByLabel('Model to test').fill('e2e-model');
  await panel.getByRole('button', { name: 'Test connection', exact: true }).click();
}

test('add an Ollama-style provider and run Test connection', async () => {
  const name = `Ollama (fake) ${Math.random().toString(36).slice(2, 7)}`;
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Models', level: 2 })).toBeVisible();
  await expect(page.getByText(/^A model is connected/)).toBeVisible();

  await page.getByRole('button', { name: 'Add a provider' }).click();
  // The preset fills the Ollama fields; the base URL is then pointed at the fake server.
  await page.getByRole('button', { name: 'Fill in the Ollama preset' }).click();
  await page.getByLabel('Name', { exact: true }).fill(name);
  await page.getByLabel('Base URL').fill(fakeLlmBaseUrl());
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('heading', { name, level: 4 })).toBeVisible();

  await runConnectionTest(name);
  const report = reportOf(name);
  await expect(report.getByText(/Plain call:\s+Passed/)).toBeVisible();
  await expect(report.getByText(/Tool call:\s+Passed.*3 of 3 trials passed/)).toBeVisible();
  await expect(report.getByText(/JSON schema:\s+Passed.*Mode: native/)).toBeVisible();
  await expect(report.getByText(/Streaming:\s+Passed.*server-sent events/)).toBeVisible();
  // The tool-call check really offered the tool to the model.
  expect((await fakeRequests()).some((r) => r.toolNames.includes('record_number'))).toBe(true);
  await shotModels(page, 'test-report');
});

test('a provider that cannot call tools or return JSON shows those checks as Failed', async () => {
  const name = `Weak model ${Math.random().toString(36).slice(2, 7)}`;
  await api.send('POST', '/api/admin/providers', {
    name,
    apiFormat: 'chat_completions',
    baseUrl: fakeLlmBaseUrl(),
    path: '/chat/completions',
    timeoutMs: 20_000,
    maxRetries: 0,
  });
  // Only the catch-all text answers: plain and streaming work, the other two checks cannot.
  await scriptFake([]);
  await page.goto('/settings/models');
  await runConnectionTest(name);
  const report = reportOf(name);
  await expect(report.getByText(/Plain call:\s+Passed/)).toBeVisible();
  await expect(
    report.getByText(/Tool call:\s+Failed.*The model did not call the tool/),
  ).toBeVisible();
  await expect(
    report.getByText(/JSON schema:\s+Failed.*The model reply is not valid JSON/),
  ).toBeVisible();
  await expect(report.getByText(/Streaming:\s+Passed/)).toBeVisible();
});

test('Models, Autonomy and Memory have no serious axe violations in light and dark', async () => {
  await page.goto('/settings/models');
  await expect(page.getByRole('heading', { name: 'Models', level: 2 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Model tiers' })).toBeVisible();
  await axeBothSchemes(page, 'settings models');
  await shotModels(page, 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shotModels(page, 'dark');
  await page.emulateMedia({ colorScheme: 'light' });

  await page.goto(`/b/${BOARD}/settings/autonomy`);
  await expect(page.getByRole('heading', { name: 'What Anson may do on its own' })).toBeVisible();
  await axeBothSchemes(page, 'settings autonomy');
  await shotTab(page, 'autonomy-light');

  await page.goto(`/b/${BOARD}/settings/memory`);
  await expect(page.getByRole('navigation', { name: 'Settings sections' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: /Loading/ })).toHaveCount(0);
  await axeBothSchemes(page, 'settings memory');
  await shotTab(page, 'memory-light');
});
