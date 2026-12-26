import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { BOARD } from '../support/auth.js';
import type { Api } from '../support/fake-llm-setup.js';
import { ollamaSkipReason } from './config.js';
import { openOwner } from './support.js';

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

interface Message {
  id: string;
  role: string;
  text?: string;
  partial?: true;
  runId: string | null;
}

/** Every stored assistant message that belongs to a run, in any of the user's threads. */
async function assistantMessages(): Promise<Message[]> {
  const list = await api.get<{ items: { id: string }[] }>(
    `/api/boards/${BOARD}/anson/conversations`,
  );
  const found: Message[] = [];
  for (const item of list.items) {
    const thread = await api.get<{ messages: Message[] }>(
      `/api/boards/${BOARD}/anson/conversations/${item.id}`,
    );
    found.push(...thread.messages.filter((m) => m.role === 'assistant' && m.runId !== null));
  }
  return found;
}

async function usedTokens(): Promise<number> {
  const status = await api.get<{ budget: { usedTokens: number } }>(
    `/api/boards/${BOARD}/anson/status`,
  );
  return status.budget.usedTokens;
}

test('Anson answers a trivial question on DEMO through the real model', async () => {
  const tiers = await api.get<{ modelConnected: boolean }>('/api/admin/tiers');
  expect(tiers.modelConnected).toBe(true);

  // Snapshot first, so a retry cannot pass on what an earlier attempt left behind.
  const knownIds = new Set((await assistantMessages()).map((m) => m.id));
  const tokensBefore = await usedTokens();

  await page.goto(`/b/${BOARD}`);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  const box = page.getByRole('textbox', { name: 'Message Anson' });
  await expect(box).toBeEnabled();
  await box.fill('Say hello in one short sentence.');
  await page.getByRole('button', { name: 'Send', exact: true }).click();

  const log = page.getByRole('log', { name: 'Conversation with Anson' });
  await expect(log.getByText('Say hello in one short sentence.')).toBeVisible();

  // A new stored assistant message appears (the API is the source of truth). A CPU host can take
  // a minute or two.
  let answer: Message | undefined;
  await expect
    .poll(
      async () => {
        answer = (await assistantMessages()).find((m) => !knownIds.has(m.id));
        return answer !== undefined;
      },
      { timeout: 150_000, intervals: [2_000] },
    )
    .toBe(true);
  expect((answer?.text ?? '').trim().length).toBeGreaterThan(0);
  expect(answer?.partial).toBeUndefined();

  // The message is stored before the run row closes. The chat UI shows Stop while a run is in
  // flight and drops it on the run-end event, so no Stop button means the run has ended. (Reading
  // the run through POST .../runs/:id/cancel would cancel it, so that is not used.)
  await expect(page.getByRole('button', { name: 'Stop', exact: true })).toHaveCount(0);
  await expect(log.getByText('(draft, may change)')).toHaveCount(0);

  // The model call was recorded against the board's daily budget, more than before this attempt.
  expect(await usedTokens()).toBeGreaterThan(tokensBefore);
});
