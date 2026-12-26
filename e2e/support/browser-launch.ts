import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';

// Browser choice (design 2.4), shared by playwright.config.ts and playwright.ollama.config.ts:
// Playwright's own Chromium when its expected build is installed (CI runs
// `npx playwright install --with-deps chromium`); else CHROMIUM_PATH; else on Windows the
// always-present Microsoft Edge (`channel: 'msedge'`). Nothing is ever downloaded here.
function ownChromiumInstalled(): boolean {
  try {
    // Headless runs launch the headless shell, a sibling build directory with the same number.
    const full = chromium.executablePath();
    const build = /chromium-(\d+)/.exec(full)?.[1];
    const shell = full.replace(/chromium-\d+/, `chromium_headless_shell-${build ?? ''}`);
    return existsSync(full) && existsSync(path.dirname(path.dirname(shell)));
  } catch {
    return false;
  }
}

export function browserLaunchOptions(): { executablePath?: string; channel?: string } {
  const executablePath = process.env.CHROMIUM_PATH || undefined;
  const launch: { executablePath?: string; channel?: string } = {};
  if (!ownChromiumInstalled()) {
    if (executablePath) launch.executablePath = executablePath;
    else if (process.platform === 'win32') launch.channel = 'msedge';
  }
  return launch;
}
