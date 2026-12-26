import AxeBuilder from '@axe-core/playwright';
import { expect } from '@playwright/test';
import type { Page } from '@playwright/test';

export type Scheme = 'light' | 'dark';

/** Fails the test on any serious or critical axe violation (REQ-ACC accessibility checks). */
export async function expectNoSeriousViolations(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(' ')).join('; ')}`);
  // Moderate and minor findings do not fail the test; they are printed so they are not lost.
  for (const v of results.violations) {
    if (v.impact === 'serious' || v.impact === 'critical') continue;
    console.log(`axe ${v.impact ?? 'unknown'} on ${label}: ${v.id} (${v.nodes.length} node(s))`);
  }
  expect(serious, `axe violations on ${label}`).toEqual([]);
}

/** Runs axe on the current page in light and dark, then restores the light scheme. */
export async function axeBothSchemes(page: Page, label: string): Promise<void> {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await expectNoSeriousViolations(page, `${label} (${scheme})`);
  }
  await page.emulateMedia({ colorScheme: 'light' });
}
