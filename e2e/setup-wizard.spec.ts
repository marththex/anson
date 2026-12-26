import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { axeBothSchemes } from './support/axe.js';
import { makeShot } from './support/shot.js';

// First-run setup wizard (design 2.6, Phases 1 and 2). Runs against the throwaway server in project
// `chromium` and against ANSON_BASE_URL in project `smoke` (the Docker Compose app).
const shot = makeShot('setup-wizard');
const CODE_PATTERN = /Anson setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/;
const baseURL = process.env.ANSON_BASE_URL || process.env.ANSON_E2E_BASE_URL;

const BOARD = { name: 'Wizard Team', key: 'WIZ', extraColumn: 'QA' };
const GUEST = {
  displayName: 'Gus Guest',
  username: 'gus',
  password: 'another long passphrase here',
};

const USER = {
  displayName: 'Una Tester',
  username: 'una',
  email: 'una@example.com',
  password: 'correct horse battery staple',
};

test.use({ baseURL });
test.beforeAll(() => {
  if (!baseURL) throw new Error('Set ANSON_BASE_URL, or run through `npm run e2e`.');
});
test.describe.configure({ mode: 'serial' });

/** ANSON_SETUP_CODE, else the file in ANSON_SETUP_CODE_FILE, else `docker compose logs anson`. */
function setupCode(): string {
  const direct = process.env.ANSON_SETUP_CODE?.trim();
  if (direct) return direct;
  const file = process.env.ANSON_SETUP_CODE_FILE;
  if (file) return readFileSync(file, 'utf8').trim();
  const logs = execFileSync('docker', ['compose', 'logs', 'anson'], { encoding: 'utf8' });
  // A restarted container prints a new code: the last one is the live one (docker-smoke.sh: tail -1).
  const match = [...logs.matchAll(new RegExp(CODE_PATTERN, 'g'))].at(-1);
  if (!match?.[1]) throw new Error('No setup code: set ANSON_SETUP_CODE or ANSON_SETUP_CODE_FILE.');
  return match[1];
}

async function needsSetup(page: Page): Promise<boolean> {
  const res = await page.request.get('/api/setup/status');
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { needsSetup: boolean }).needsSetup;
}

async function fillAdminForm(page: Page, code: string): Promise<void> {
  await page.getByLabel('Setup code').fill(code);
  await page.getByLabel('Display name').fill(USER.displayName);
  await page.getByLabel('Username', { exact: true }).fill(USER.username);
  await page.getByLabel('Email (optional)').fill(USER.email);
  await page.getByLabel('Password', { exact: true }).fill(USER.password);
}

test('a wrong setup code shows an error and creates no user', async ({ page }) => {
  expect(
    await needsSetup(page),
    'this spec needs a fresh instance (needsSetup is false): start a new one',
  ).toBe(true);
  await page.goto('/setup');
  await expect(page.getByRole('heading', { name: 'Set up Anson' })).toBeVisible();
  await axeBothSchemes(page, '/setup');
  await shot(page, 'setup');

  await fillAdminForm(page, 'ZZZZ-ZZZZ');
  await page.getByRole('button', { name: 'Create admin account' }).click();
  await expect(page.getByText('The setup code is not correct.').first()).toBeVisible();
  await expect(page).toHaveURL(/\/setup$/);
  await shot(page, 'setup-wrong-code');
  expect(await needsSetup(page)).toBe(true);
});

/** A fresh browser context (no cookies, no sessionStorage) for the same instance. */
async function newPage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL });
  return { context, page: await context.newPage() };
}

test('setup creates the admin and the first board, then the browser is closed', async ({
  browser,
}) => {
  const { context, page } = await newPage(browser);
  try {
    await page.goto('/setup');
    await fillAdminForm(page, setupCode());
    await page.getByRole('button', { name: 'Create admin account' }).click();

    // Step 2 (connect a model) is skipped here: the model step against the fake model server is a
    // later e2e. Skipping leaves Anson visibly off with a "Connect a model" link.
    await expect(page.getByRole('heading', { name: 'Connect a model' })).toBeVisible();
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await expect(page.getByRole('heading', { name: 'Create the first board' })).toBeVisible();
    await expect(page.getByText('Step 3 of 5: Create the first board')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Connect a model' })).toBeVisible();
    await axeBothSchemes(page, 'wizard board step');
    await shot(page, 'board-step');

    await page.getByLabel('Board name').fill(BOARD.name);
    await page.getByLabel('Board key').fill(BOARD.key);
    await page.getByRole('button', { name: 'Add column' }).click();
    await page.getByLabel('Column 5 name').fill(BOARD.extraColumn);
    await page.getByRole('button', { name: 'Create board' }).click();

    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeVisible();
    await expect(page.getByText('Create the first board (done)')).toBeVisible();
    await axeBothSchemes(page, 'wizard invite step');
    await shot(page, 'invite-step');
  } finally {
    // Closing the context drops the cookie and the tab's sessionStorage: the browser is gone.
    await context.close();
  }
});

test('returning resumes at the invite step, an invite is accepted, and setup finishes on the board', async ({
  browser,
}) => {
  const { context, page } = await newPage(browser);
  const guest = await newPage(browser);
  try {
    // A new browser: sign in, then open /setup. Progress is the server's, so it resumes at step 3.
    await page.goto('/login');
    await page.getByLabel('Username or email').fill(USER.username);
    await page.getByLabel('Password', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    // The server saved the progress: the admin and board steps are done.
    const saved = await page.request.get('/api/setup/wizard');
    expect(saved.ok()).toBe(true);
    const progress = (await saved.json()) as { done: string[] };
    expect(progress.done).toEqual(expect.arrayContaining(['admin', 'board']));
    await page.goto('/setup');
    await expect(page.getByRole('heading', { name: 'Invite people' })).toBeVisible();
    await expect(page.getByText('Step 4 of 5: Invite people')).toBeVisible();
    await expect(page.getByText('Create the first board (done)')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Create the first board' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Create invite link' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await axeBothSchemes(page, 'wizard invite link dialog');
    await shot(page, 'invite-link');
    const link = await dialog.getByLabel('Link').inputValue();
    expect(link).toContain('/invite/');
    await dialog.getByRole('button', { name: 'Close' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('button', { name: 'Finish setup' })).toBeVisible();

    // The second browser context accepts the link, picks a username and password, and is signed in.
    const invitePath = new URL(link).pathname;
    await guest.page.goto(invitePath);
    await expect(
      guest.page.getByRole('heading', { name: /Join|Accept|Create/ }).first(),
    ).toBeVisible();
    await axeBothSchemes(guest.page, 'invite accept');
    await shot(guest.page, 'invite-accept');
    await guest.page.getByLabel('Display name').fill(GUEST.displayName);
    await guest.page.getByLabel('Username', { exact: true }).fill(GUEST.username);
    await guest.page.getByLabel('Password', { exact: true }).fill(GUEST.password);
    await guest.page.getByRole('button', { name: 'Create account' }).click();
    await expect(guest.page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    // Home sends a person with one board to it.
    await expect(guest.page).toHaveURL(new RegExp(`/b/${BOARD.key}(/board)?$`));

    // The admin finishes: the flow ends on the board, never on "Setup complete".
    await page.getByRole('button', { name: 'Finish setup' }).click();
    await expect(page).toHaveURL(new RegExp(`/b/${BOARD.key}/board$`));
    await expect(page.getByRole('heading', { name: 'Board', level: 1 })).toBeVisible();
    await expect(page.getByText(BOARD.name, { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Setup complete' })).toHaveCount(0);
    await axeBothSchemes(page, 'board after setup');
    await shot(page, 'board');

    // The invited guest is a member of the board: it loads for them too.
    await guest.page.goto(`/b/${BOARD.key}/board`);
    await expect(guest.page.getByRole('heading', { name: 'Board', level: 1 })).toBeVisible();
    await expect(guest.page.getByText(BOARD.name, { exact: true }).first()).toBeVisible();
    // The column added in the wizard was saved with the board.
    await page.goto(`/b/${BOARD.key}/settings/board`);
    await expect(page.getByLabel('Column 5 name')).toHaveValue(BOARD.extraColumn);
    expect(await needsSetup(page)).toBe(false);
  } finally {
    await guest.context.close();
    await context.close();
  }
});

test('settings, sign out and sign in again', async ({ browser }) => {
  const { context, page } = await newPage(browser);
  try {
    await page.goto('/login');
    await page.getByLabel('Username or email').fill(USER.username);
    await page.getByLabel('Password', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();

    await page.goto('/settings/account');
    await expect(page.getByLabel('Display name')).toHaveValue(USER.displayName);
    await axeBothSchemes(page, '/settings/account');
    await shot(page, 'settings-account');

    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await axeBothSchemes(page, '/login');
    await shot(page, 'login');

    await page.getByLabel('Username or email').fill(USER.username);
    await page.getByLabel('Password', { exact: true }).fill(USER.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
    await page.goto('/settings/account');
    await expect(page.getByLabel('Display name')).toHaveValue(USER.displayName);
  } finally {
    await context.close();
  }
});
