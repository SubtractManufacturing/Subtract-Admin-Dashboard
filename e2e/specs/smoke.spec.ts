/** Every top-level page opens for the roles that may see it, with nothing broken in the browser. */
import { seedCustomer, seedOrder, seedQuote, seedVendor } from "../support/data";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";

const STAFF_PAGES = [
  "/",
  "/ActionItems",
  "/quotes",
  "/orders",
  "/customers",
  "/vendors",
  "/events",
  "/email",
  "/crm",
  "/settings",
];
const RECORD_PAGES = ["quote", "order", "customer", "vendor"] as const;
const ADMIN_PAGES = [
  "/customers/merge",
  "/cutover",
  "/admin",
  "/admin/users",
  "/admin/rfq-intake",
  "/admin/job-board",
  "/admin/data-retention",
  "/admin/stripe",
  "/admin/email",
];

type Records = Record<(typeof RECORD_PAGES)[number], string>;
/** One of everything, so lists have a row to draw. */
const smoke = test.extend<{ records: Records }>({
  records: async ({ sql, unique }, use) => {
    const customer = await seedCustomer(sql, { name: unique("Smoke Customer") });
    const vendor = await seedVendor(sql, { name: unique("Smoke Vendor") });
    const quote = await seedQuote(sql, { customer, status: "Sent" });
    const order = await seedOrder(sql, { customer, vendor });
    await use({
      quote: `/quotes/${quote.id}`,
      order: `/orders/${order.number}`,
      customer: `/customers/${customer.accountId}`,
      vendor: `/vendors/${vendor.accountId}`,
    });
  },
});

for (const role of ["user", "admin", "dev"] as const) {
  smoke.describe(`as ${role}`, () => {
    smoke.use({ role, allowedErrors: [HYDRATION_BUG] });

    for (const path of role === "user" ? STAFF_PAGES : [...STAFF_PAGES, ...ADMIN_PAGES]) {
      smoke(`${path} opens`, async ({ page, records }) => {
        expect(records.quote).toBeTruthy();
        const response = await open(page, path);
        expect(response?.status()).toBe(200);
        expect(new URL(page.url()).pathname).toBe(path);
        await expect(page.getByRole("main")).toBeVisible();
        await expect(page.getByRole("main").getByText(/unexpected|went wrong|application error/i)).toBeHidden();
      });
    }

    for (const kind of RECORD_PAGES) {
      smoke(`a ${kind} page opens`, async ({ page, records }) => {
        const response = await open(page, records[kind]);
        expect(response?.status()).toBe(200);
        await expect(page.getByRole("main").getByRole("heading").first()).toBeVisible();
      });
    }
  });
}

/** 9 pm on 9 March for the shop, already 10 March for the server. */
const EVENING = "2026-03-10 01:00:00";

smoke.describe("times and dates", () => {
  smoke.use({ allowedErrors: [HYDRATION_BUG] });

  for (const { page: name, path } of [
    { page: "a quote", path: (records: Records) => records.quote },
    { page: "a vendor added in the evening", path: (records: Records) => records.vendor },
    { page: "the event list", path: () => "/events" },
  ]) {
    smoke(`BUG: ${name} is drawn twice because the server uses its own time zone`, async ({ page, sql, records }) => {
      smoke.fail();
      await sql`update accounts set created_at = ${EVENING} where id = ${records.vendor.split("/").pop()!}`;
      await sql`insert into event_logs ${sql({
        entity_type: "order",
        entity_id: "0",
        event_type: "e2e",
        event_category: "system",
        title: "Time zone check",
      })}`;
      const mismatches: string[] = [];
      page.on("pageerror", (error) => mismatches.push(error.message));
      await open(page, path(records));
      if (mismatches.length === 0) await page.waitForEvent("pageerror", { timeout: 5_000 }).catch(() => {});
      expect(mismatches).toEqual([]);
    });
  }
});

test.describe("moving around", () => {
  test.use({ allowedErrors: [HYDRATION_BUG] });

  test("the sidebar leads to every section @mobile", async ({ page }) => {
    await open(page, "/");
    const sidebar = page.getByRole("complementary");
    for (const [name, path] of [
      ["Quotes", "/quotes"],
      ["Orders", "/orders"],
      ["Customers", "/customers"],
      ["Vendors", "/vendors"],
      ["Email", "/email"],
    ]) {
      const menu = page.getByRole("button", { name: "Open menu" });
      if (await menu.isVisible()) await menu.click();
      await sidebar.getByRole("link", { name: new RegExp(`^${name}`) }).click();
      await expect(page).toHaveURL(new RegExp(`${path}$`));
      await expect(page.getByRole("main")).toBeVisible();
    }
  });
});
