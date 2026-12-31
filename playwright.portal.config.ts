import { defineConfig, devices } from "@playwright/test";

import { databaseUrl, localUrl, staffOrigin, supabase } from "./e2e/portal/env";

// Without a local inbox, the portal would send recovery emails for real.
localUrl("PORTAL_DEV_MAILBOX_URL");
// Refuse to start, rather than fail test by test, unless all of these are local.
staffOrigin();
supabase();
databaseUrl();

/** Runs against a portal that is already running on this computer. */
export default defineConfig({
  testDir: "./e2e/portal",
  outputDir: "./e2e/portal/.run",
  // Failure output can include page content and sign-in details.
  preserveOutput: "never",
  reporter: "list",
  forbidOnly: Boolean(process.env.CI),
  workers: 1,
  // Generous: the dev server compiles each page on its first visit.
  timeout: 90_000,
  expect: { timeout: 20_000 },
  use: {
    baseURL: localUrl("PORTAL_ORIGIN"),
    actionTimeout: 20_000,
    trace: "off",
    screenshot: "off",
    video: "off",
    timezoneId: "America/New_York",
    locale: "en-US",
  },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    { name: "mobile", use: devices["Pixel 7"], grep: /@mobile/ },
  ],
});
