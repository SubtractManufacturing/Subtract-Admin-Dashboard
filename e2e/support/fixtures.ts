/**
 * Import `test` and `expect` from here, not from @playwright/test.
 *
 * - `page` is signed in as `role` (default "user"); set it per file or describe
 *   with `test.use({ role: "admin" })`, or `role: null` for a signed-out visitor.
 * - Every uncaught page error, console error, failed request and 5xx fails the
 *   test, unless the test expects it: `test.use({ allowedErrors: [/…/] })`.
 *   One pattern only: Playwright reads a second one as fixture options.
 * - `sql` is a connection to the app's database, for seeding and asserting.
 * - `outbox` reads what the app sent to the mocked third parties.
 * - `unique("Acme")` gives a name no other test uses. Specs share one database
 *   and run in parallel, so never assert on totals or on "the first row".
 */
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { AxeBuilder } from "@axe-core/playwright";
import { test as base, expect, type Page } from "@playwright/test";
import postgres from "postgres";

import type { RecordedCall } from "../../app/test/mocks/recorder";
import { SESSION_COOKIE, TEST_USERS, sessionCookieValue } from "../../app/test/mocks/users";
import { BASE_URL, DATABASE_URL, OUTBOX } from "./env";

type Outbox = {
  all(service: RecordedCall["service"], operation?: string): RecordedCall[];
  /** Waits for a call whose recorded JSON contains `text` (use a unique value). */
  waitFor(service: RecordedCall["service"], text: string): Promise<RecordedCall>;
};

type Fixtures = {
  role: keyof typeof TEST_USERS | null;
  allowedErrors: RegExp[];
  sql: postgres.Sql;
  outbox: Outbox;
  unique: (label: string) => string;
};

/**
 * Known bug: pages that print a time or date render it in the server's time
 * zone (UTC), so React finds different text in the browser and throws the
 * server's page away. `smoke.spec.ts` keeps a failing test for it; specs that
 * open those pages allow it with `test.use({ allowedErrors: [HYDRATION_BUG] })`.
 */
export const HYDRATION_BUG = /Minified React error #(418|423|425)/;

const outbox: Outbox = {
  all: (service, operation) =>
    readFileSync(OUTBOX, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as RecordedCall)
      .filter((call) => call.service === service && (!operation || call.operation === operation)),
  async waitFor(service, text) {
    let found: RecordedCall | undefined;
    await expect
      .poll(
        () => {
          found = outbox.all(service).find((call) => JSON.stringify(call).includes(text));
          return found !== undefined;
        },
        { message: `a ${service} call containing "${text}"`, timeout: 30_000 },
      )
      .toBe(true);
    return found!;
  },
};

export const test = base.extend<Fixtures, { workerSql: postgres.Sql }>({
  role: ["user", { option: true }],
  allowedErrors: [[], { option: true }],

  workerSql: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      const sql = postgres(DATABASE_URL, { max: 2, onnotice: () => {} });
      await use(sql);
      await sql.end();
    },
    { scope: "worker" },
  ],
  sql: async ({ workerSql }, use) => use(workerSql),
  // eslint-disable-next-line no-empty-pattern
  outbox: async ({}, use) => use(outbox),
  // eslint-disable-next-line no-empty-pattern
  unique: async ({}, use) => use((label) => `${label} ${randomUUID().slice(0, 8)}`),

  page: async ({ page, context, role, allowedErrors }, use) => {
    if (role) {
      await context.addCookies([
        { name: SESSION_COOKIE, value: sessionCookieValue(TEST_USERS[role]), url: BASE_URL },
      ]);
    }
    const problems: string[] = [];
    page.on("pageerror", (error) => problems.push(`page error: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") problems.push(`console: ${message.text()}`);
    });
    page.on("requestfailed", (request) => {
      // Navigating away cancels requests in flight; each engine words it differently.
      const reason = request.failure()?.errorText ?? "";
      if (!/ERR_ABORTED|NS_BINDING_ABORTED|cancelled|canceled/i.test(reason)) {
        problems.push(`request failed: ${request.method()} ${request.url()} ${reason}`);
      }
    });
    page.on("response", (response) => {
      if (response.status() >= 500) problems.push(`${response.status()} from ${response.url()}`);
    });

    await use(page);

    expect(
      problems.filter((problem) => !allowedErrors.some((pattern) => pattern.test(problem))),
      "errors in the browser during this test",
    ).toEqual([]);
  },
});

/** Remix must have hydrated before a click does anything but a full page load. */
export async function open(page: Page, path: string) {
  const response = await page.goto(path);
  await page.waitForLoadState("networkidle");
  if (!response?.ok()) return response; // error pages are plain HTML
  await page.waitForFunction(() => {
    const element = document.querySelector("main, form") ?? document.body;
    return Object.keys(element).some((key) => key.startsWith("__reactFiber"));
  });
  return response;
}

/** WCAG A/AA violations as `rule: selector` lines, for readable diffs. */
export async function a11yViolations(page: Page, options: { exclude?: string[] } = {}) {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]);
  for (const selector of options.exclude ?? []) builder = builder.exclude(selector);
  const { violations } = await builder.analyze();
  return violations.flatMap((violation) =>
    violation.nodes.map((node) => `${violation.id} (${violation.impact}): ${node.target.join(" ")}`),
  );
}

export { expect };
