import path from 'node:path';
import type { Page } from '@playwright/test';

/** Returns `shot(page, name)`, which saves `.agents/screenshots/<spec>-<name>.png` (design 2.4). */
export function makeShot(spec: string): (page: Page, name: string) => Promise<string> {
  return async (page, name) => {
    const file = path.join(process.cwd(), '.agents', 'screenshots', `${spec}-${name}.png`);
    await page.screenshot({ path: file, fullPage: true });
    return file;
  };
}
