import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { BOARD, openAs } from './support/auth.js';
import {
  apiFor,
  beforeChatMessage,
  connectFakeModel,
  ensureRunning,
  makeItem,
  scriptFake,
  setMode,
} from './support/fake-llm-setup.js';
import type { Api, MadeItem } from './support/fake-llm-setup.js';
import { makeShot } from './support/shot.js';

// What Anson does with the autonomy mode (P3-38; REQ-AUTO-05, REQ-AUTO-06, REQ-TEST-03): Autopilot
// applies and can be undone; Supervised proposes and a person decides; a proposal whose item changed
// meanwhile shows "Changed since". The model is the fake server, scripted per test. Every test makes
// its own item and looks only at cards that mention its own title.
const shotPanel = makeShot('panel');
const HOME = `/b/${BOARD}`;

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
test.beforeEach(async () => {
  await scriptFake([]);
  await ensureRunning(api);
});

interface ItemView {
  item: { title: string; version: number };
}

async function titleOf(item: MadeItem): Promise<string> {
  const view = await api.get<ItemView>(`/api/boards/${BOARD}/items/${item.key}`);
  return view.item.title;
}

/** Scripts a chat in which the model renames `item` once (a tool call), then says it is done. */
async function scriptRename(item: MadeItem, title: string): Promise<void> {
  await scriptFake([
    {
      name: 'rename',
      match: { lastUser: 'Rename', hasToolResults: false },
      reply: {
        toolCalls: [
          {
            name: 'update_item',
            arguments: {
              key: item.key,
              expectedVersion: item.version,
              title,
              reason: 'The new title says what the work is',
            },
          },
        ],
      },
    },
    { name: 'done', match: { lastUser: 'Rename', hasToolResults: true }, reply: { text: 'Done.' } },
  ]);
}

async function sendRename(item: MadeItem): Promise<void> {
  await page.goto(HOME);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  const fresh = page.getByRole('button', { name: 'New thread', exact: true });
  await expect(page.getByRole('textbox', { name: 'Message Anson' })).toBeEnabled();
  if (await fresh.isEnabled()) await fresh.click();
  await beforeChatMessage();
  await page.getByRole('textbox', { name: 'Message Anson' }).fill(`Rename ${item.key} please`);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(
    page.getByRole('log', { name: 'Conversation with Anson' }).getByText('Done.'),
  ).toBeVisible();
}

// A run card names its changes by item key ("Updated title (DEMO-12)"), not by the new title.
const runCard = (key: string): Locator => page.locator('.run-card').filter({ hasText: `(${key})` });
const proposalCard = (title: string): Locator =>
  page.locator('.proposal-card').filter({ hasText: title });

test('Autopilot: the change shows in What Anson did and Undo run puts it back', async () => {
  await setMode(api, 'autopilot');
  const item = await makeItem(api, 'Autopilot original');
  const original = await titleOf(item);
  const renamed = `Autopilot renamed ${item.key}`;
  await scriptRename(item, renamed);
  await sendRename(item);

  // Applied at once, no proposal.
  await expect.poll(() => titleOf(item)).toBe(renamed);
  const card = runCard(item.key);
  await expect(card).toBeVisible();
  await expect(card.getByText('The new title says what the work is')).toBeVisible();
  await expect(proposalCard(renamed)).toHaveCount(0);
  await shotPanel(page, 'autopilot-did');

  await card.getByRole('button', { name: 'Undo run' }).click();
  await expect.poll(() => titleOf(item)).toBe(original);
  await expect(card.getByText(/all undone/)).toBeVisible();
  await expect(card.getByRole('button', { name: 'Undo run' })).toHaveCount(0);
});

test('Supervised: the change waits in Needs you, and Accept applies it', async () => {
  await setMode(api, 'supervised');
  const item = await makeItem(api, 'Supervised original');
  const original = await titleOf(item);
  const renamed = `Supervised renamed ${item.key}`;
  await scriptRename(item, renamed);
  await sendRename(item);

  const card = proposalCard(renamed);
  await expect(card).toBeVisible();
  // Nothing was applied yet.
  expect(await titleOf(item)).toBe(original);
  await shotPanel(page, 'supervised-needs-you');

  await card.getByRole('button', { name: /^Accept/ }).click();
  await expect.poll(() => titleOf(item)).toBe(renamed);
  await expect(proposalCard(renamed)).toHaveCount(0);
});

test('Supervised: a proposal for an item that changed since shows "Changed since"', async () => {
  await setMode(api, 'supervised');
  const item = await makeItem(api, 'Conflict original');
  const renamed = `Anson wants ${item.key}`;
  const theirs = `Someone else renamed ${item.key}`;
  await scriptRename(item, renamed);
  await sendRename(item);
  await expect(proposalCard(renamed)).toBeVisible();

  // A person edits the same field before the proposal is decided.
  await api.command('item.update', {
    itemId: item.itemId,
    expectedVersion: item.version,
    changes: { title: theirs },
  });
  await page.reload();
  const card = proposalCard(renamed);
  await expect(card.getByRole('heading', { name: 'Changed since' })).toBeVisible();
  await expect(card.getByText(theirs)).toBeVisible();
  await shotPanel(page, 'changed-since');

  // Overwrite is the explicit way to apply Anson's version over the newer one.
  await card.getByRole('button', { name: /^Overwrite/ }).click();
  await expect.poll(() => titleOf(item)).toBe(renamed);
});
