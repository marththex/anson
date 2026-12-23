import { expect, test } from '@playwright/test';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { expectFocusRing, tabTo } from './support/a11y.js';
import { BOARD, openAs, seededUrl } from './support/auth.js';
import { axeBothSchemes } from './support/axe.js';
import { makeShot } from './support/shot.js';

// Backlog (design 16.7): sections, filters in the URL, keyboard ranking, and the sprint cycle
// (complete with carry-over, then start the next). Runs against the seeded DEMO instance.
const shot = makeShot('backlog');
const BACKLOG = `/b/${BOARD}/backlog`;

// Serial, and it changes the sprints (Sprint 6 completed, Sprint 7 started): not safe under
// retries or --repeat-each (config: retries 0).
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

/** The item keys of a section, in the order shown. */
async function keysIn(section: Locator): Promise<string[]> {
  const links = section.getByRole('listitem').getByRole('link', { name: /^DEMO-\d+ / });
  const names = await links.allTextContents();
  return names.map((n) => /^(DEMO-\d+)/.exec(n)?.[1] ?? n);
}

test('the Backlog page shows the sprints and the backlog, with no serious axe violations', async () => {
  await page.goto(BACKLOG);
  await expect(page.getByRole('heading', { name: 'Backlog', level: 1 })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Sprint 6 (Active)' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Sprint 7 (Planned)' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Backlog', exact: true })).toBeVisible();
  await axeBothSchemes(page, 'backlog');
  await shot(page, 'sections');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot(page, 'sections-dark');
  await page.emulateMedia({ colorScheme: 'light' });
});

test('filters round-trip through the URL', async () => {
  await page.goto(BACKLOG);
  const filters = page.getByRole('form', { name: 'Filter items' });
  const section = page.getByRole('region', { name: 'Backlog', exact: true });
  await expect(section.getByRole('listitem').first()).toBeVisible();
  const before = await keysIn(section);

  await filters.getByLabel('Type').selectOption('bug');
  await expect(page).toHaveURL(/[?&]type=bug(&|$)/);
  await expect.poll(async () => (await keysIn(section)).length).toBeLessThan(before.length);
  const filtered = await keysIn(section);
  await shot(page, 'filtered');

  // A reload (or a shared link) restores the same filter and the same rows.
  await page.reload();
  await expect(filters.getByLabel('Type')).toHaveValue('bug');
  await expect.poll(() => keysIn(section)).toEqual(filtered);

  // Back to no filter: the parameter leaves the URL.
  await filters.getByLabel('Type').selectOption('');
  await expect(page).not.toHaveURL(/type=/);
  await expect.poll(() => keysIn(section)).toEqual(before);

  await page.goto(`${BACKLOG}?q=password&priority=high`);
  await expect(filters.getByLabel('Search')).toHaveValue('password');
  await expect(filters.getByLabel('Priority')).toHaveValue('high');
});

test('keyboard only: rank an item with the Rank menu', async () => {
  await page.goto(BACKLOG);
  const section = page.getByRole('region', { name: 'Backlog', exact: true });
  await expect(section.getByRole('listitem').first()).toBeVisible();
  const [first, second] = await keysIn(section);
  expect(first).toBeDefined();
  expect(second).toBeDefined();

  // Start on the Rank button of the first row; the rest is keys only.
  const trigger = page.getByRole('button', { name: `Rank ${first}`, exact: true });
  await trigger.focus();
  await expectFocusRing(trigger);
  await page.keyboard.press('Enter');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
  // The menu opens on its first enabled action. The first row cannot go up: "Move down" is first.
  const moveDown = page.getByRole('button', { name: `Move down ${first}`, exact: true });
  await expectFocusRing(moveDown);
  await page.keyboard.press('Enter');

  await expect.poll(async () => (await keysIn(section)).slice(0, 2)).toEqual([second, first]);
  // The menu closed and focus is back on the row's Rank button, with a visible ring.
  await expect(trigger).toHaveAttribute('aria-expanded', 'false');
  await expectFocusRing(trigger);
  await expect(page.getByRole('status').filter({ hasText: `${first} moved.` })).toBeVisible();

  // Put it back with "Move up", again from the keyboard.
  await page.keyboard.press('Enter');
  const moveUp = page.getByRole('button', { name: `Move up ${first}`, exact: true });
  await expectFocusRing(moveUp);
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await keysIn(section)).slice(0, 2)).toEqual([first, second]);
});

test('keyboard only: complete the active sprint with carry-over, then start the next', async () => {
  await page.goto(BACKLOG);
  const active = page.getByRole('region', { name: 'Sprint 6 (Active)' });
  const planned = page.getByRole('region', { name: 'Sprint 7 (Planned)' });
  await expect(active).toBeVisible();
  const carried = (await keysIn(active)).length;
  expect(carried).toBeGreaterThan(0);

  const complete = active.getByRole('button', { name: 'Complete sprint' });
  await complete.focus();
  await expectFocusRing(complete);
  await page.keyboard.press('Enter');

  const completeDialog = page.getByRole('dialog', { name: 'Complete Sprint 6' });
  await expect(completeDialog).toBeVisible();
  await expect(completeDialog).toContainText('will carry over');
  await axeBothSchemes(page, 'complete sprint dialog');
  // The carry-over select has the focus. Choose the option with the keys: Backlog, then back
  // to the next sprint, which is what this test carries over to.
  const carryTo = completeDialog.getByLabel('Carry unfinished items to');
  await expectFocusRing(carryTo);
  await page.keyboard.press('ArrowDown');
  await expect(carryTo).toHaveValue('backlog');
  await page.keyboard.press('ArrowUp');
  await expect(carryTo).toHaveValue('next_sprint');
  await shot(page, 'complete-sprint');
  // Tab through the per-item selects and Cancel to the confirm button.
  const confirm = completeDialog.getByRole('button', { name: 'Complete sprint' });
  await tabTo(page, confirm, 60);
  await expectFocusRing(confirm);
  await page.keyboard.press('Enter');

  await expect(completeDialog).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: 'Sprint 6 completed.' })).toBeVisible();
  await expect(active).toBeHidden();
  // Everything unfinished is now in Sprint 7.
  await expect.poll(async () => (await keysIn(planned)).length).toBeGreaterThan(0);

  const start = planned.getByRole('button', { name: 'Start sprint' });
  await expect(start).toBeEnabled();
  await start.focus();
  await expectFocusRing(start);
  await page.keyboard.press('Enter');
  const startDialog = page.getByRole('dialog', { name: 'Start Sprint 7' });
  await expect(startDialog).toBeVisible();
  await axeBothSchemes(page, 'start sprint dialog');
  await shot(page, 'start-sprint');
  // Cancel has the first focus; Tab moves on through the list to the confirm button.
  const go = startDialog.getByRole('button', { name: 'Start sprint' });
  await tabTo(page, go, 10);
  await expectFocusRing(go);
  await page.keyboard.press('Enter');

  await expect(startDialog).toBeHidden();
  await expect(page.getByRole('region', { name: 'Sprint 7 (Active)' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Sprint 7 started.' })).toBeVisible();
});
