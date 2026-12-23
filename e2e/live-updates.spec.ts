import { expect, test } from '@playwright/test';
import type { BrowserContext, Page } from '@playwright/test';
import { politeRegion } from './support/a11y.js';
import { BOARD, MEMBER, OWNER, openAs, seededUrl } from './support/auth.js';

// Live updates (REQ-LIVE-01, REQ-LIVE-03): two people on the same board in two browser contexts.
// The change of one reaches the other over the board stream and is announced in the polite
// live region (a person's own changes are not announced to themselves).
const BOARD_PATH = `/b/${BOARD}/board`;
const COLUMNS = ['To Do', 'In Progress', 'Review', 'Done'];
/** "A few seconds": the announcer joins messages that arrive within 2 s, so allow a margin. */
const FEW_SECONDS = 5_000;

test.use({ baseURL: process.env.ANSON_E2E_SEEDED_URL });

let watcherContext: BrowserContext;
let actorContext: BrowserContext;
let watcher: Page;
let actor: Page;

test.beforeAll(async ({ browser }) => {
  seededUrl();
  ({ context: watcherContext, page: watcher } = await openAs(browser, OWNER));
  ({ context: actorContext, page: actor } = await openAs(browser, MEMBER));
});
test.afterAll(async () => {
  await watcherContext.close();
  await actorContext.close();
});

test('a card moved in one browser appears in the other and is announced', async () => {
  await watcher.goto(BOARD_PATH);
  await actor.goto(BOARD_PATH);
  const cardOf = (page: Page, column: string, key: string) =>
    page
      .getByRole('region', { name: column, exact: true })
      .getByRole('link', { name: new RegExp(`^${key} `) });

  // Any card that is not in the last column moves one column to the right.
  let from = '';
  let key = '';
  for (const name of COLUMNS.slice(0, -1)) {
    const link = watcher
      .getByRole('region', { name, exact: true })
      .getByRole('link', { name: /^DEMO-\d+ / })
      .first();
    await expect(watcher.getByRole('heading', { name, level: 2 })).toBeVisible();
    if ((await link.count()) > 0) {
      from = name;
      key = /^(DEMO-\d+)/.exec(await link.innerText())?.[1] ?? '';
      break;
    }
  }
  expect(key).not.toBe('');
  const to = COLUMNS[COLUMNS.indexOf(from) + 1] as string;
  await expect(cardOf(actor, from, key)).toBeVisible();
  await expect(politeRegion(watcher)).toHaveText('');

  // The second person moves it with the keyboard-friendly Move to select.
  await actor.getByRole('combobox', { name: `Move ${key} to`, exact: true }).selectOption(to);
  await actor.getByRole('button', { name: `Move ${key}`, exact: true }).click();
  await expect(cardOf(actor, to, key)).toBeVisible();

  // The first browser follows without a reload ...
  await expect(cardOf(watcher, to, key)).toBeVisible({ timeout: FEW_SECONDS });
  await expect(cardOf(watcher, from, key)).toHaveCount(0);
  // ... and says so politely (not in the assertive alert region).
  await expect(politeRegion(watcher)).toContainText(new RegExp(`${key} moved to ${to}`), {
    timeout: FEW_SECONDS,
  });
  await expect(watcher.getByRole('alert')).toHaveText('');
  // The watcher has now been told (after the 2 s joining delay), so a message to the mover about
  // their own move would have arrived by now: it must not be there.
  await expect(politeRegion(actor)).not.toContainText(`${key} moved`);
});

test('a filter in the URL survives a live update', async () => {
  await watcher.goto(`${BOARD_PATH}?type=bug`);
  await actor.goto(BOARD_PATH);
  const filter = watcher.getByRole('form', { name: 'Filter cards' }).getByLabel('Type');
  await expect(filter).toHaveValue('bug');

  // A change by the other person (any card) refreshes the board; the filter stays.
  const target = actor.getByRole('link', { name: /^DEMO-\d+ / }).first();
  const key = /^(DEMO-\d+)/.exec(await target.innerText())?.[1] as string;
  const select = actor.getByRole('combobox', { name: `Move ${key} to`, exact: true });
  const current = await select.locator('option:checked').innerText();
  const next = COLUMNS[(COLUMNS.indexOf(current) + 1) % COLUMNS.length] as string;
  await select.selectOption(next);
  await actor.getByRole('button', { name: `Move ${key}`, exact: true }).click();
  await expect(
    actor
      .getByRole('region', { name: next, exact: true })
      .getByRole('link', { name: new RegExp(`^${key} `) }),
  ).toBeVisible();

  await expect(politeRegion(watcher)).toContainText(/moved/, { timeout: FEW_SECONDS });
  await expect(watcher).toHaveURL(/[?&]type=bug(&|$)/);
  await expect(filter).toHaveValue('bug');
  await watcher.reload();
  await expect(filter).toHaveValue('bug');
});
