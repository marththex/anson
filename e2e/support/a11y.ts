import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** Presses Tab until `target` has the focus (a real keyboard path); fails after `max` presses. */
export async function tabTo(page: Page, target: Locator, max = 40): Promise<void> {
  for (let i = 0; i < max; i += 1) {
    if (await target.evaluate((el) => el === document.activeElement)) return;
    await page.keyboard.press('Tab');
  }
  await expect(target).toBeFocused({ timeout: 1000 });
}

/** The app-wide polite live region (design 16.8): the one `aria-live="polite"` element. */
export function politeRegion(page: Page): Locator {
  return page.locator('[aria-live="polite"]').first();
}

interface Ring {
  style: string;
  width: number;
  /** WCAG contrast ratio of the outline colour against the background behind the element. */
  contrast: number | string;
}

/**
 * The control has keyboard focus and the app's focus ring (REQ-UI-07#1): a solid outline of at
 * least 2 px whose colour has at least 3:1 contrast against the background behind it. The
 * browser's own ring computes as `auto` and 1 px, so it cannot pass this: the check fails when
 * the app's `:focus-visible` rule (global.css) is missing or overridden.
 */
export async function expectFocusRing(locator: Locator): Promise<void> {
  await expect(locator).toBeFocused();
  const ring = await locator.evaluate((el): Ring => {
    const parse = (value: string): [number, number, number, number] | undefined => {
      const m = /^rgba?\(([^)]+)\)$/.exec(value.trim());
      if (!m?.[1]) return undefined;
      const parts = m[1]
        .split(/[\s,/]+/)
        .filter(Boolean)
        .map(Number);
      const [r, g, b, a] = parts;
      if (r === undefined || g === undefined || b === undefined) return undefined;
      return [r, g, b, a ?? 1];
    };
    const luminance = ([r, g, b]: [number, number, number, number]): number => {
      const lin = (c: number): number => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
    };
    const style = getComputedStyle(el);
    const outline = parse(style.outlineColor);
    // The ring sits outside the element (outline-offset), so the background behind it is the
    // first opaque one among the ancestors, else the page canvas.
    let background: [number, number, number, number] | undefined;
    for (let node = el.parentElement; node && !background; node = node.parentElement) {
      const bg = parse(getComputedStyle(node).backgroundColor);
      if (bg && bg[3] === 1) background = bg;
    }
    background ??= getComputedStyle(document.documentElement).colorScheme.includes('dark')
      ? [0, 0, 0, 1]
      : [255, 255, 255, 1];
    let contrast: number | string = 'unparsable outline colour';
    if (outline) {
      const a = luminance(outline) + 0.05;
      const b = luminance(background) + 0.05;
      contrast = Math.max(a, b) / Math.min(a, b);
    }
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth), contrast };
  });
  expect(ring.style, 'outline-style').toBe('solid');
  expect(ring.width, 'outline-width').toBeGreaterThanOrEqual(2);
  expect(
    typeof ring.contrast === 'number' ? ring.contrast : 0,
    'outline contrast',
  ).toBeGreaterThanOrEqual(3);
}
