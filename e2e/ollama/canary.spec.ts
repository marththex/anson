import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { BOARD } from '../support/auth.js';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaSkipReason } from './config.js';
import { knownAssistantIds, openOwner, usedTokens, waitForFinishedRun } from './support.js';

// Canary of the Ollama e2e setup (P3-40): one trivial question to Anson on DEMO proves the preflight,
// the app, the provider and tier mapping, the sign-in, and a streamed answer from the real model.
// It asserts structure and API state, never wording.
test.skip(ollamaSkipReason() !== undefined, ollamaSkipReason() ?? '');

let context: BrowserContext;
let page: Page;
let api: Api;

test.beforeAll(async ({ browser }) => {
  ({ context, page, api } = await openOwner(browser));
});
test.afterAll(async () => {
  await context.close();
});

test('Anson answers a trivial question on DEMO through the real model', async () => {
  const tiers = await api.get<{ modelConnected: boolean }>('/api/admin/tiers');
  expect(tiers.modelConnected).toBe(true);

  // Snapshot first, so a retry cannot pass on what an earlier attempt left behind.
  const known = await knownAssistantIds(api, BOARD);
  const tokensBefore = await usedTokens(api, BOARD);

  await page.goto(`/b/${BOARD}`);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message Anson' });
  await expect(box).toBeEnabled();
  await box.fill('Say hello in one short sentence.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();

  const log = page.getByRole('log', { name: 'Conversation with Anson' });
  await expect(log.getByText('Say hello in one short sentence.')).toBeVisible();

  // A new stored assistant message appears and the run ends (no Stop button, no draft marker).
  const [answer] = await waitForFinishedRun(page, api, BOARD, known, 150_000);
  expect((answer?.text ?? '').trim().length).toBeGreaterThan(0);
  expect(answer?.partial).toBeUndefined();

  // The model call was recorded against the board's daily budget, more than before this attempt.
  expect(await usedTokens(api, BOARD)).toBeGreaterThan(tokensBefore);
});
