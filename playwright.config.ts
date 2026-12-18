import { existsSync } from 'node:fs';
import path from 'node:path';
import { chromium, defineConfig, devices } from '@playwright/test';

// The app is started by e2e/global-setup.ts through startE2eServer() and stopped by
// e2e/global-teardown.ts. Never use the `webServer` option: it force-kills the process tree and
// leaves e2e and pg-test dirs behind.
// Browser choice (design 2.4): Playwright's own Chromium when its expected build is installed
// (CI runs `npx playwright install --with-deps chromium`); else CHROMIUM_PATH; else on Windows
// the always-present Microsoft Edge (`channel: 'msedge'`). Nothing is ever downloaded here.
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
const executablePath = process.env.CHROMIUM_PATH || undefined;
const launch: { executablePath?: string; channel?: string } = {};
if (!ownChromiumInstalled()) {
  if (executablePath) launch.executablePath = executablePath;
  else if (process.platform === 'win32') launch.channel = 'msedge';
}

export default defineConfig({
  testDir: 'e2e',
  testIgnore: ['ollama/**'],
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'retain-on-failure', launchOptions: launch },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      // Runs against ANSON_BASE_URL (the Docker smoke test); the spec reads the URL itself.
      name: 'smoke',
      testMatch: 'setup-wizard.spec.ts',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
