import { defineConfig, devices } from '@playwright/test';

/** Desktop projects skip the phone-only spec. */
const DESKTOP_IGNORE = 'mobile-trade.spec.ts';

export default defineConfig({
  testDir: './e2e',
  // Deterministic live-shell smoke coverage; signing suites use separate configs.
  testMatch: ['live-shell.spec.ts', 'mobile-trade.spec.ts'],
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? 'github' : 'list',
  timeout: 30_000,
  use: {
    baseURL: 'http://localhost:3019',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore: DESKTOP_IGNORE,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'firefox',
      testIgnore: DESKTOP_IGNORE,
      use: { ...devices['Desktop Firefox'] },
    },
    {
      name: 'webkit',
      testIgnore: DESKTOP_IGNORE,
      use: { ...devices['Desktop Safari'] },
    },
    {
      // 390x844 phone; the trade page switches to its phone layout here.
      name: 'mobile-chromium',
      testMatch: 'mobile-trade.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
        deviceScaleFactor: 3,
      },
    },
  ],
  webServer: {
    command: 'pnpm dev --port 3019',
    url: 'http://localhost:3019',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
