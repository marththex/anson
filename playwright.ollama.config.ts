import { defineConfig, devices } from '@playwright/test';
import { browserLaunchOptions } from './e2e/support/browser-launch.js';

// The `ollama` project (design 2.5, REQ-TEST-04): specs in e2e/ollama/ against a real local Ollama.
// It has its own config file because Playwright's `globalSetup` is per config, not per project: the
// main config's global setup starts three chromium servers and must not run for this project (and
// this project's preflight must never run for `npm run e2e`). `npm run test:e2e:ollama` selects this
// file; it is never part of `verify` or CI. The app is started by e2e/ollama/global-setup.ts
// (never use the `webServer` option, see playwright.config.ts).
export default defineConfig({
  testDir: 'e2e/ollama',
  globalSetup: './e2e/ollama/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  retries: 2,
  timeout: 180_000,
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'retain-on-failure', launchOptions: browserLaunchOptions() },
  projects: [{ name: 'ollama', use: { ...devices['Desktop Chrome'] } }],
});
