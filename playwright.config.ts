import { defineConfig, devices } from '@playwright/test';
import { browserLaunchOptions } from './e2e/support/browser-launch.js';

// The app is started by e2e/global-setup.ts through startE2eServer() and stopped by
// e2e/global-teardown.ts. Never use the `webServer` option: it force-kills the process tree and
// leaves e2e and pg-test dirs behind.
// Browser choice (design 2.4): see e2e/support/browser-launch.ts.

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
  use: { trace: 'retain-on-failure', launchOptions: browserLaunchOptions() },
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
