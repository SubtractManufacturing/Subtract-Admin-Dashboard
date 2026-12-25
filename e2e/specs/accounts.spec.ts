import { seedCustomer, seedOrder, seedQuote } from "../support/data";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";
import { confirming, dialog, field, searchList } from "../support/ui";

test.use({ allowedErrors: [HYDRATION_BUG] });

for (const kind of [
  { type: "Customer", path: "/customers" },
  { type: "Vendor", path: "/vendors" },
]) {
  test(`a ${kind.type.toLowerCase()} is created, edited, found and archived @mobile`, async ({ page, unique }) => {
    const name = unique(`New ${kind.type}`);
    const renamed = unique(`Renamed ${kind.type}`);
    const email = `${unique("rene").replace(" ", "-")}@account.example`;

    await open(page, kind.path);
    await page.getByRole("button", { name: `Add ${kind.type}` }).click();
    const form = dialog(page, `Add ${kind.type}`);
    await field(form, "Company Name").fill(name);
    await field(form, "Contact Person").fill("Rene Abara");
    await field(form, "Email").fill(email);
    await form.getByRole("button", { name: `Create ${kind.type}` }).click();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();

    const organization = page.getByRole("heading", { name: "Organization", exact: true }).locator("xpath=../..");
    await organization.getByRole("button", { name: "Edit" }).click();
    await field(organization, "Name").fill(renamed);
    await field(organization, "Payment Terms").fill("Net 45");
    await organization.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("heading", { level: 1, name: renamed })).toBeVisible();
    await page.reload();
    await expect(organization).toContainText("Net 45");
    await expect(page.getByRole("main")).toContainText("Rene Abara");

    await searchList(page, kind.path, email);
    const entry = page.getByText(renamed).first();
    await expect(entry).toBeVisible();
    await confirming(page, () => page.getByRole("button", { name: "Archive", exact: true }).click());
    await expect(entry).toBeHidden();
    await searchList(page, kind.path, email);
    await expect(page.getByText(/^No (customers|vendors) found/)).toBeVisible();
  });
}

test("BUG: a customer is saved without the required company name", async ({ page }) => {
  test.fail();
  await open(page, "/customers");
  await page.getByRole("button", { name: "Add Customer" }).click();
  const form = dialog(page, "Add Customer");
  await expect(form).toContainText("Company Name *");
  await form.getByRole("button", { name: "Create Customer" }).click();
  const created = await page.waitForURL(/\/customers\/.+/, { timeout: 20_000 }).then(() => true, () => false);
  expect(created).toBe(false);
});

test.describe("merging duplicates", () => {
  test.use({ role: "admin" });

  test("an admin merges a duplicate; its quotes and orders move to the kept customer", async ({
    page,
    sql,
    unique,
  }) => {
    const tag = unique("Twin").split(" ")[1];
    const email = `buyer@twin-${tag}.example`;
    const kept = await seedCustomer(sql, { name: `Keepwell ${tag}`, email });
    const duplicate = await seedCustomer(sql, { name: `Dupont ${tag}`, email });
    await seedQuote(sql, { customer: kept });
    const quote = await seedQuote(sql, { customer: duplicate });
    const order = await seedOrder(sql, { customer: duplicate });

    await open(page, "/customers/merge");
    await page.getByRole("button", { name: "Custom merge" }).click();
    const pick = dialog(page, "Custom merge");
    for (const [side, account] of [["First Customer", kept], ["Second Customer", duplicate]] as const) {
      const region = pick.getByRole("region", { name: side });
      await region.getByRole("searchbox").fill(account.name);
      await region.getByRole("button", { name: new RegExp(account.name) }).click();
    }
    await pick.getByRole("button", { name: "Review merge" }).click();

    const review = dialog(page, "Review merge");
    await expect(review).toContainText(`${duplicate.name} will be merged into ${kept.name}`);
    await expect(review.getByRole("list", { name: "Records that will move" })).toContainText("1 Quote");
    await review.getByRole("button", { name: "Merge", exact: true }).click();
    await expect(review).toBeHidden();

    await open(page, `/customers/${kept.accountId}`);
    await expect(page.getByRole("main")).toContainText(quote.number);
    await expect(page.getByRole("main")).toContainText(order.number);
    await searchList(page, "/customers", tag);
    await expect(page.getByRole("link", { name: kept.name })).toBeVisible();
    await expect(page.getByRole("link", { name: duplicate.name })).toBeHidden();
  });
});

test.describe("staff without the Admin role", () => {
  test.use({ allowedErrors: [new RegExp(`${HYDRATION_BUG.source}|status of 403`)] });

  test("cannot open the merge page and are not offered it", async ({ page }) => {
    await open(page, "/customers");
    await expect(page.getByRole("button", { name: "Add Customer" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Find duplicates" })).toBeHidden();
    expect((await open(page, "/customers/merge"))?.status()).toBe(403);
  });
});
