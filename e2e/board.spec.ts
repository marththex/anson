import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { expectFocusRing } from './support/a11y.js';
import { BOARD, openAs, seededUrl } from './support/auth.js';
import { axeBothSchemes } from './support/axe.js';
import { makeShot } from './support/shot.js';

// Board, item drawer and board Settings (design 16.7, 16.8). Runs against the seeded DEMO
// instance; earlier specs may have changed the sprint, so nothing here names a fixed card.
const shotBoard = makeShot('board');
const shotDrawer = makeShot('drawer');
const shotSettings = makeShot('settings');
const shotHome = makeShot('home');
const BOARD_PATH = `/b/${BOARD}/board`;

test.describe.configure({ mode: 'serial' });
test.use({ baseURL: process.env.ANSON_E2E_SEEDED_URL });

let context: BrowserContext;
let page: Page;

test.beforeAll(async ({ browser }) => {
  seededUrl();
  ({ context, page } = await openAs(browser));
});
test.afterAll(async () => {
  await context.close();
});

function column(name: string): ReturnType<Page['getByRole']> {
  return page.getByRole('region', { name, exact: true });
}

test('the Board shows the columns and cards, with no serious axe violations', async () => {
  await page.goto(BOARD_PATH);
  await expect(page.getByRole('heading', { name: 'Board', level: 1 })).toBeVisible();
  for (const name of ['To Do', 'In Progress', 'Review', 'Done']) {
    await expect(column(name)).toBeVisible();
  }
  await expect(page.getByRole('link', { name: /^DEMO-\d+ / }).first()).toBeVisible();
  await axeBothSchemes(page, 'board');
  await shotBoard(page, 'columns');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shotBoard(page, 'columns-dark');
  await page.emulateMedia({ colorScheme: 'light' });
});

test('Home shows the chat, the Anson status and the top bar, with no serious axe violations', async () => {
  await page.goto(`/b/${BOARD}`);
  await expect(page.getByRole('heading', { name: 'Home', level: 1 })).toBeVisible();
  await expect(page.getByRole('log', { name: 'Conversation with Anson' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Message Anson' })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Mic/ })).toBeDisabled();
  await expect(page.getByRole('button', { name: /Search or ask Anson/ })).toBeVisible();
  // The sidebar block: mode, pause state and the daily budget as text.
  await expect(page.getByText(/^Mode: /)).toBeVisible();
  await expect(page.getByText(/% of today's budget$/)).toBeVisible();
  // The right panel (P3-34): both sections beside the chat from 1100 px, a tab list under it below.
  await expect(page.getByRole('heading', { name: /^Needs you/, level: 2 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'What Anson did', level: 2 })).toBeVisible();
  await axeBothSchemes(page, 'home');
  await shotHome(page, 'chat');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shotHome(page, 'chat-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  const size = page.viewportSize();
  await page.setViewportSize({ width: 900, height: size?.height ?? 800 });
  try {
    await expect(page.getByRole('tab', { name: /^Needs you/ })).toBeVisible();
    await page.getByRole('tab', { name: 'What Anson did' }).click();
    await expect(page.getByRole('heading', { name: 'What Anson did', level: 2 })).toBeVisible();
    await axeBothSchemes(page, 'home-narrow');
  } finally {
    if (size) await page.setViewportSize(size);
  }
});

test('filters round-trip through the URL', async () => {
  await page.goto(BOARD_PATH);
  const filters = page.getByRole('form', { name: 'Filter cards' });
  const cards = page.getByRole('link', { name: /^DEMO-\d+ / });
  await expect(cards.first()).toBeVisible();
  const total = await cards.count();

  await filters.getByLabel('Type').selectOption('bug');
  await expect(page).toHaveURL(/[?&]type=bug(&|$)/);
  await expect.poll(() => cards.count()).toBeLessThan(total);
  const filtered = await cards.count();
  expect(filtered).toBeGreaterThan(0);

  await page.reload();
  await expect(filters.getByLabel('Type')).toHaveValue('bug');
  await expect.poll(() => cards.count()).toBe(filtered);

  await filters.getByLabel('Type').selectOption('');
  await expect(page).not.toHaveURL(/type=/);
  await expect.poll(() => cards.count()).toBe(total);

  await page.goto(`${BOARD_PATH}?blocked=true`);
  await expect(filters.getByLabel('Blocked only')).toBeChecked();
});

test('keyboard only: move a card with the Move to select', async () => {
  await page.goto(BOARD_PATH);
  await expect(page.getByRole('link', { name: /^DEMO-\d+ / }).first()).toBeVisible();
  // The first card of the first column that has one; it moves to the next column.
  const names = ['To Do', 'In Progress', 'Review', 'Done'];
  let from = '';
  let key = '';
  for (const name of names.slice(0, -1)) {
    const link = column(name)
      .getByRole('link', { name: /^DEMO-\d+ / })
      .first();
    if ((await link.count()) > 0) {
      from = name;
      key = /^(DEMO-\d+)/.exec(await link.innerText())?.[1] ?? '';
      break;
    }
  }
  expect(key).not.toBe('');
  const to = names[names.indexOf(from) + 1] as string;

  const select = page.getByRole('combobox', { name: `Move ${key} to`, exact: true });
  const move = page.getByRole('button', { name: `Move ${key}`, exact: true });
  await select.focus();
  await expectFocusRing(select);
  await expect(select).toHaveValue(/.+/);
  await expect(move).toBeDisabled(); // nothing chosen yet
  // ArrowDown picks the next option (the next column) on a closed select.
  await page.keyboard.press('ArrowDown');
  await expect(select.locator('option:checked')).toHaveText(to);
  await page.keyboard.press('Tab');
  await expectFocusRing(move);
  await expect(move).toBeEnabled();
  await page.keyboard.press('Enter');

  await expect(column(to).getByRole('link', { name: new RegExp(`^${key} `) })).toBeVisible();
  await expect(column(from).getByRole('link', { name: new RegExp(`^${key} `) })).toHaveCount(0);
  await shotBoard(page, 'after-move');
});

test('the item drawer opens from a card, passes axe, and closes with Escape', async () => {
  await page.goto(BOARD_PATH);
  const card = page.getByRole('link', { name: /^DEMO-\d+ / }).first();
  await expect(card).toBeVisible();
  const key = /^(DEMO-\d+)/.exec(await card.innerText())?.[1] as string;
  await card.click();

  const drawer = page.getByRole('dialog', { name: new RegExp(`^${key} `) });
  await expect(drawer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/b/${BOARD}/items/${key}$`));
  await expect(drawer.getByLabel('Title')).not.toHaveValue('');
  await expect(drawer.getByRole('heading', { name: 'History' })).toBeVisible();
  await axeBothSchemes(page, `item drawer ${key}`);
  await shotDrawer(page, 'item');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shotDrawer(page, 'item-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  const close = drawer.getByRole('button', { name: 'Close' });
  // A key press first: after a mouse click, script focus does not count as :focus-visible.
  await page.keyboard.press('Shift');
  await close.focus();
  await expectFocusRing(close);
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
  await expect(page).toHaveURL(new RegExp(`${BOARD_PATH}$`));
  // Focus returns to the card that opened the drawer.
  await expect(card).toBeFocused();
});

test('board Settings: Board and Members tabs pass axe', async () => {
  await page.goto(`/b/${BOARD}/settings/board`);
  await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  await expect(page.getByLabel('Board name')).toHaveValue('Demo board');
  await axeBothSchemes(page, 'board settings');
  await shotSettings(page, 'board');

  await page.getByRole('link', { name: 'Members', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/b/${BOARD}/settings/members$`));
  await expect(page.getByRole('heading', { name: 'Members', level: 2 })).toBeVisible();
  await axeBothSchemes(page, 'board settings members');
  await shotSettings(page, 'members');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shotSettings(page, 'members-dark');
  await page.emulateMedia({ colorScheme: 'light' });
});
