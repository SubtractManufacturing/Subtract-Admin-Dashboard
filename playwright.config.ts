import { defineConfig, devices } from "@playwright/test";

import { BASE_URL, READY_PORT } from "./e2e/support/env";

const CI = Boolean(process.env.CI);
/** Nightly runs every spec in every browser; pull requests run Chromium only. */
const ALL_BROWSERS = process.env.E2E_ALL_BROWSERS === "1";

export default defineConfig({
  testDir: "./e2e/specs",
  outputDir: "./e2e/.run/results",
  fullyParallel: true,
  forbidOnly: CI,
  // A retry is reported as "flaky", so it is visible, but does not block a pull request.
  retries: CI ? 1 : 0,
  workers: CI ? 2 : undefined,
  // Generous: a busy machine takes long to start the PDF browser, and failures are rare.
  timeout: 90_000,
  expect: { timeout: 20_000 },
  reporter: CI
    ? [["github"], ["html", { open: "never", outputFolder: "e2e/.run/report" }]]
    : [["list"], ["html", { open: "never", outputFolder: "e2e/.run/report" }]],
  use: {
    baseURL: BASE_URL,
    actionTimeout: 20_000,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    timezoneId: "America/New_York",
    locale: "en-US",
  },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    ...(ALL_BROWSERS
      ? [
          { name: "firefox", use: devices["Desktop Firefox"] },
          { name: "webkit", use: devices["Desktop Safari"] },
        ]
      : []),
    { name: "mobile", use: devices["Pixel 7"], grep: /@mobile/ },
  ],
  webServer: {
    command: "npx tsx e2e/support/stack.ts",
    url: `http://localhost:${READY_PORT}`,
    timeout: 180_000,
    reuseExistingServer: !CI,
    stdout: process.env.E2E_VERBOSE ? "pipe" : "ignore",
    stderr: "pipe",
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 },
  },
});
