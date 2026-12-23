import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { axeBothSchemes } from './support/axe.js';
import { makeShot } from './support/shot.js';

// First-run setup wizard (design 2.6, Phase 1). Runs against the throwaway server in project
// `chromium` and against ANSON_BASE_URL in project `smoke` (the Docker Compose app).
const shot = makeShot('setup-wizard');
const CODE_PATTERN = /Anson setup code: ([A-Z0-9]{4}-[A-Z0-9]{4})/;
const baseURL = process.env.ANSON_BASE_URL || process.env.ANSON_E2E_BASE_URL;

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
  const match = CODE_PATTERN.exec(logs);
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
  expect(await needsSetup(page)).toBe(true);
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

test('setup, settings, sign out and sign in again', async ({ page }) => {
  await page.goto('/setup');
  await fillAdminForm(page, setupCode());
  await page.getByRole('button', { name: 'Create admin account' }).click();

  // Phase 2 added the board and invite steps after the account; this path skips them.
  await expect(page.getByRole('heading', { name: 'Create the first board' })).toBeVisible();
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await expect(page.getByRole('heading', { name: 'Setup complete' })).toBeVisible();
  await axeBothSchemes(page, 'setup complete');
  await shot(page, 'setup-complete');

  await page.getByRole('link', { name: 'Account settings' }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);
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
  // Signing in lands on the home page (there is no board yet); Settings shows the same account.
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await page.getByRole('link', { name: 'Settings' }).click();
  await expect(page).toHaveURL(/\/settings\/account$/);
  await expect(page.getByLabel('Display name')).toHaveValue(USER.displayName);
  expect(await needsSetup(page)).toBe(false);
});
