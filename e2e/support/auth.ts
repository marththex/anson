import { randomInt } from 'node:crypto';
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { expect } from '@playwright/test';

/** The seeded demo instance (see e2e/global-setup.ts): the DEMO board and six demo people. */
export const BOARD = 'DEMO';
export const OWNER = 'demo-alex';
/** A second board member, for the second browser context of the live-update spec. */
export const MEMBER = 'demo-priya';

export function seededUrl(): string {
  const url = process.env.ANSON_E2E_SEEDED_URL;
  if (!url) throw new Error('ANSON_E2E_SEEDED_URL is not set: run through `npm run e2e`.');
  return url;
}

/** The seeded instance that has the fake model server connected (see e2e/global-setup.ts). */
export function llmUrl(): string {
  const url = process.env.ANSON_E2E_LLM_URL;
  if (!url) throw new Error('ANSON_E2E_LLM_URL is not set: run through `npm run e2e`.');
  return url;
}

/** The seeded instance of the Ollama project (e2e/ollama/global-setup.ts). */
export function ollamaAppUrl(): string {
  const url = process.env.ANSON_E2E_OLLAMA_APP_URL;
  if (!url)
    throw new Error('ANSON_E2E_OLLAMA_APP_URL is not set: run through `npm run test:e2e:ollama`.');
  return url;
}

export type Instance = 'seeded' | 'llm' | 'ollama';

/** The demo password comes from the environment that global setup filled; it is never printed. */
function demoPassword(instance: Instance): string {
  const name =
    instance === 'llm'
      ? 'ANSON_E2E_LLM_PASSWORD'
      : instance === 'ollama'
        ? 'ANSON_E2E_OLLAMA_PASSWORD'
        : 'ANSON_E2E_DEMO_PASSWORD';
  const password = process.env[name];
  if (!password) throw new Error(`${name} is not set: run through \`npm run e2e\`.`);
  return password;
}

/**
 * A new browser context signed in as `username` through the login form (the real path). The
 * session cookie lives in the context, and the app reads its CSRF token from
 * `GET /api/auth/session` itself, so specs never handle a token. Every context has its own
 * address (X-Forwarded-For) because the API rate limit (design 5.3) counts requests per address,
 * and one shared address would spend a single budget across every spec. The caller closes the context.
 */
export async function openAs(
  browser: Browser,
  username: string = OWNER,
  instance: Instance = 'seeded',
): Promise<{ context: BrowserContext; page: Page }> {
  // The seeded server trusts this header from loopback (see scripts/e2e-server.ts): a context of
  // its own address has a rate-limit budget of its own.
  const address = `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`;
  const context = await browser.newContext({
    baseURL: instance === 'llm' ? llmUrl() : instance === 'ollama' ? ollamaAppUrl() : seededUrl(),
    extraHTTPHeaders: { 'X-Forwarded-For': address },
  });
  const page = await context.newPage();
  await page.goto('/login');
  await page.getByLabel('Username or email').fill(username);
  await page.getByLabel('Password', { exact: true }).fill(demoPassword(instance));
  await page.getByRole('button', { name: 'Sign in' }).click();
  // The session exists once the app leaves /login and shows the signed-in header.
  await expect(page).not.toHaveURL(/\/login/);
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  return { context, page };
}
