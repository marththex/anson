import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { BOARD, openAs } from './support/auth.js';
import { axeBothSchemes } from './support/axe.js';
import {
  apiFor,
  beforeChatMessage,
  connectFakeModel,
  ensureRunning,
  fakeRequests,
  makeItem,
  scriptFake,
  setMode,
} from './support/fake-llm-setup.js';
import type { Api } from './support/fake-llm-setup.js';
import { makeShot } from './support/shot.js';

// Home chat with the fake model server (P3-38; REQ-CHAT-01, REQ-CHAT-06, REQ-UI-02, REQ-TEST-03).
// The "llm" instance has the fake model connected; the plain seeded one never gets a model, so its
// "Anson is off" state is real. Every test makes its own item and thread, and sets its own scripts.
const shotHome = makeShot('home');
const HOME = `/b/${BOARD}`;

let context: BrowserContext;
let page: Page;
let api: Api;

test.beforeAll(async ({ browser }) => {
  ({ context, page } = await openAs(browser, undefined, 'llm'));
  api = await apiFor(page);
  await connectFakeModel(api);
  await setMode(api, 'supervised');
});
test.afterAll(async () => {
  await context.close();
});
test.beforeEach(async () => {
  await scriptFake([]);
  await ensureRunning(api);
});

/** Opens Home on a new, empty thread (so no earlier test's messages are in the log). */
async function openNewThread(): Promise<void> {
  await page.goto(HOME);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  const fresh = page.getByRole('button', { name: 'New thread', exact: true });
  await expect(page.getByRole('textbox', { name: 'Message Anson' })).toBeEnabled();
  if (await fresh.isEnabled()) await fresh.click();
  await expect(page.getByText('This thread is new')).toBeVisible();
}

const log = (): ReturnType<Page['getByRole']> =>
  page.getByRole('log', { name: 'Conversation with Anson' });

async function ask(text: string): Promise<void> {
  await beforeChatMessage();
  const box = page.getByRole('textbox', { name: 'Message Anson' });
  await box.fill(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
}

test('an answer streams in, shows a tool line, and the thread survives a reload', async () => {
  const item = await makeItem(api, 'Chat question');
  const answer = `${item.key} is a task waiting in the first column of the board.`;
  await scriptFake([
    {
      name: 'tool',
      match: { lastUser: 'Where is', hasToolResults: false },
      reply: { toolCalls: [{ name: 'get_item', arguments: { key: item.key } }] },
    },
    {
      name: 'answer',
      match: { lastUser: 'Where is', hasToolResults: true },
      // Small, slow pieces so the draft is on screen for a while.
      reply: { text: answer, chunkSize: 5, chunkDelayMs: 120 },
    },
  ]);
  await openNewThread();
  await ask(`Where is ${item.key}?`);

  await expect(log().getByText(`Where is ${item.key}?`)).toBeVisible();
  // The text arrives as a draft first, then the stored answer replaces it.
  await expect(log().getByText('(draft, may change)')).toBeVisible();
  await expect(log().getByText(answer)).toBeVisible();
  await expect(log().getByText('(draft, may change)')).toHaveCount(0);
  // The tool line is a disclosure that opens to the stored result.
  const tool = log().getByRole('button', { name: /item/i });
  await expect(tool).toBeVisible();
  await tool.click();
  await expect(tool).toHaveAttribute('aria-expanded', 'true');
  await shotHome(page, 'chat-answer');

  // The run is over, the box is free again, and nothing needed a model that was not scripted.
  await expect(page.getByRole('button', { name: 'Send', exact: true })).toBeDisabled(); // empty draft
  const seen = await fakeRequests();
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.some((r) => r.toolNames.includes('get_item'))).toBe(true);
  expect(seen.every((r) => r.matched)).toBe(true);

  await page.reload();
  await expect(log().getByText(`Where is ${item.key}?`)).toBeVisible();
  await expect(log().getByText(answer)).toBeVisible();
  await expect(log().getByRole('button', { name: /item/i })).toBeVisible();
});

test('a suggested prompt is sent as typed', async () => {
  await openNewThread();
  const prompts = page.getByRole('list', { name: 'Suggested prompts' }).getByRole('button');
  await expect(prompts.first()).toBeVisible();
  const text = (await prompts.first().textContent()) ?? '';
  expect(text).not.toBe('');
  await scriptFake([{ match: { lastUser: text }, reply: { text: 'Prompt received.' } }]);
  await beforeChatMessage();
  await prompts.first().click();
  await expect(log().getByText('Prompt received.')).toBeVisible();
});

test('a paused board says so, and a message gets no answer', async () => {
  await scriptFake([{ reply: { text: 'This must never be shown.' } }]);
  await openNewThread();
  const banner = page
    .getByRole('status')
    .filter({ hasText: /^Anson is paused on this board\. Messages get no answer/ });
  await page.getByRole('button', { name: 'Pause Anson' }).click();
  await expect(banner).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume Anson' })).toBeVisible();
  await shotHome(page, 'paused');

  await ask('Anyone there?');
  // The refusal is said in the log and announced, and the model is never called.
  await expect(log().getByText(/paused on this board, so no model was called/)).toBeVisible();
  await expect(log().getByText('This must never be shown.')).toHaveCount(0);
  expect(await fakeRequests()).toEqual([]);

  await page.getByRole('button', { name: 'Resume Anson' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Pause Anson' })).toBeVisible();
});

test('Home, light and dark, has no serious axe violations', async () => {
  await scriptFake([{ match: { lastUser: 'axe' }, reply: { text: 'Checked for a11y.' } }]);
  await openNewThread();
  await ask('axe check');
  await expect(log().getByText('Checked for a11y.')).toBeVisible();
  await axeBothSchemes(page, 'home with a model');
  await shotHome(page, 'model-light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shotHome(page, 'model-dark');
  await page.emulateMedia({ colorScheme: 'light' });
});

test.describe('with no model connected', () => {
  let plain: BrowserContext;
  let plainPage: Page;

  test.beforeAll(async ({ browser }) => {
    ({ context: plain, page: plainPage } = await openAs(browser));
  });
  test.afterAll(async () => {
    await plain.close();
  });

  test('Anson says it is off, the box is disabled, and the board still works', async () => {
    await plainPage.goto(HOME);
    await expect(plainPage.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
    await expect(
      plainPage.getByText(/Chat, suggested prompts and voice input are off/),
    ).toBeVisible();
    await expect(plainPage.getByRole('link', { name: 'Connect a model' }).first()).toBeVisible();
    await expect(plainPage.getByRole('textbox', { name: 'Message Anson' })).toBeDisabled();
    await expect(plainPage.getByRole('button', { name: 'Send', exact: true })).toBeDisabled();
    await shotHome(plainPage, 'no-model-light');
    await axeBothSchemes(plainPage, 'home with no model');
    await plainPage.goto(`${HOME}/board`);
    await expect(plainPage.getByRole('region', { name: 'To Do', exact: true })).toBeVisible();
  });

  test('Ctrl+K opens the palette, runs a direct command with no model, and returns focus', async () => {
    const title = `Palette task ${Math.random().toString(36).slice(2, 7)}`;
    await plainPage.goto(HOME);
    const opener = plainPage.getByRole('button', { name: /Search or ask Anson/ });
    await expect(opener).toBeVisible();
    await opener.focus();
    await plainPage.keyboard.press('Control+K');
    const dialog = plainPage.getByRole('dialog', { name: 'Search, run a command or ask Anson' });
    await expect(dialog).toBeVisible();
    const input = dialog.getByRole('combobox', { name: 'Search, run a command or ask Anson' });
    await expect(input).toBeFocused();
    await axeBothSchemes(plainPage, 'command palette');

    await input.fill(`create task ${title}`);
    await expect(dialog.getByText(new RegExp(`create.*${title}`, 'i')).first()).toBeVisible();
    await plainPage.keyboard.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
    // The command ran without a model: the task is on the board.
    await plainPage.goto(`${HOME}/backlog`);
    await expect(plainPage.getByText(title).first()).toBeVisible();

    // Escape closes it too, and focus returns again.
    await opener.focus();
    await plainPage.keyboard.press('Control+K');
    await expect(dialog).toBeVisible();
    await plainPage.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });
});
