/** WCAG 2.1 A/AA rules checked by axe on the pages and forms staff live in. */
import { seedCustomer, seedOrder, seedQuote } from "../support/data";
import { HYDRATION_BUG, a11yViolations, expect, open, test } from "../support/fixtures";
import { dialog } from "../support/ui";

/**
 * Violations that exist today, as "page: rule". Anything not listed fails.
 * When you fix one, delete it here; do not add one to make a change pass.
 */
const BASELINE = [
  // No page sets a <title>, so every browser tab is nameless.
  "login: document-title",
  "dashboard: document-title",
  "quotes: document-title",
  "orders: document-title",
  "quote: document-title",
  "customer: document-title",
  "new customer form: document-title",
  "settings: document-title",
  "feature flags: document-title",
  // Status badges and placeholder text are too faint.
  "dashboard: color-contrast",
  "quotes: color-contrast",
  "orders: color-contrast",
  "quote: color-contrast",
  "customer: color-contrast",
  "quotes: select-name",
  "customer: label-content-name-mismatch",
  // The shared form fields do not tie their label to the input.
  "new customer form: label",
  // The switches have no name.
  "feature flags: button-name",
];

/** On every page, but only while an email has failed or an action item waits. */
const UNREAD_BADGE = /: label-content-name-mismatch .* a\[aria-label="[A-Z][A-Za-z ]+, \d+ unread items?"\]$/;

type Records = { quote: string; customer: string };
const PAGES: Array<{
  name: string;
  path: string | ((records: Records) => string);
  role?: "admin" | null;
  prepare?: (page: Parameters<typeof open>[0]) => Promise<void>;
}> = [
  { name: "login", path: "/login", role: null },
  { name: "dashboard", path: "/" },
  { name: "quotes", path: "/quotes" },
  { name: "orders", path: "/orders" },
  { name: "quote", path: (records) => records.quote },
  { name: "customer", path: (records) => records.customer },
  {
    name: "new customer form",
    path: "/customers",
    async prepare(page) {
      await page.getByRole("button", { name: "Add Customer" }).click();
      await expect(dialog(page, "Add Customer")).toBeVisible();
    },
  },
  { name: "settings", path: "/settings" },
  {
    name: "feature flags",
    path: "/settings",
    role: "admin",
    async prepare(page) {
      await page.getByRole("button", { name: "Admin", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Feature Flags" })).toBeVisible();
    },
  },
];

for (const { name, path, role = "user", prepare } of PAGES) {
  test.describe(name, () => {
    test.use({ role, allowedErrors: [HYDRATION_BUG] });

    test(`${name}: no accessibility violations beyond the known ones`, async ({ page, sql, unique }) => {
      const customer = await seedCustomer(sql, { name: unique("Axe Works") });
      const quote = await seedQuote(sql, { customer });
      await seedOrder(sql, { customer });
      const records = { quote: `/quotes/${quote.id}`, customer: `/customers/${customer.accountId}` };
      await open(page, typeof path === "string" ? path : path(records));
      await prepare?.(page);

      const violations = (await a11yViolations(page)).map((violation) => `${name}: ${violation}`);
      const known = (violation: string) =>
        UNREAD_BADGE.test(violation) || BASELINE.some((entry) => violation.startsWith(`${entry} (`));
      expect(violations.filter((violation) => !known(violation))).toEqual([]);

      for (const entry of BASELINE.filter((item) => item.startsWith(`${name}: `))) {
        if (!violations.some((violation) => violation.startsWith(`${entry} (`))) {
          test.info().annotations.push({ type: "fixed", description: `Remove "${entry}" from the baseline` });
        }
      }
    });
  });
}
