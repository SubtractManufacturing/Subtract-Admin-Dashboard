import { randomUUID } from "node:crypto";

import { seedCustomer } from "../support/data";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";
import { callRfqWebhook, putRfqPackage } from "../support/intake";
import { card, searchList } from "../support/ui";

test.use({ allowedErrors: [HYDRATION_BUG] });

test("a request from the website becomes one quote and is acknowledged", async ({ page, sql, outbox, unique }) => {
  const company = unique("Webform Works");
  const email = `${unique("jane").replace(" ", "-")}@webform.example`;
  const rfq = await putRfqPackage({ firstName: "Jane", lastName: "Smith", company, email });

  expect((await callRfqWebhook(rfq.receiptKey)).status).toBe(202);
  const received = (await outbox.waitFor("postmark", email)).body as { Subject: string };
  // The website retries; the second call must not create a second quote.
  expect((await callRfqWebhook(rfq.receiptKey)).status).toBe(202);

  const [quote] = await sql`select id, quote_number from quotes where source_receipt_number = ${rfq.receiptNumber}`;
  expect(received.Subject).toContain(quote.quote_number);

  await searchList(page, "/quotes", quote.quote_number);
  await page.getByRole("cell", { name: quote.quote_number }).click();
  await expect(card(page, "Quote Status")).toContainText("RFQ");
  await expect(page.getByRole("main")).toContainText(company);
  await expect(page.getByRole("row").filter({ hasText: "bracket" })).toContainText("10");
  await expect(page.getByTitle("View drawing")).toBeVisible();
  await page.getByRole("button", { name: "Specs" }).click();
  await expect(page.getByText("6061-T6 Aluminum").first()).toBeVisible();
});

test("a request from a known customer lands on that customer", async ({ sql, page, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Regular") });
  const rfq = await putRfqPackage({
    firstName: "Casey",
    lastName: "Contact",
    company: customer.name,
    email: customer.email.toUpperCase(),
  });
  expect((await callRfqWebhook(rfq.receiptKey)).status).toBe(202);
  const imported = () =>
    sql`select quote_number, customer_account_id from quotes where source_receipt_number = ${rfq.receiptNumber}`;
  await expect.poll(async () => (await imported()).length).toBe(1);
  const [quote] = await imported();
  expect(quote.customer_account_id).toBe(customer.accountId);

  await open(page, `/customers/${customer.accountId}`);
  await expect(page.getByRole("main")).toContainText(quote.quote_number);
});

test("a call with the wrong secret is refused and queues nothing", async ({ sql }) => {
  const receiptKey = `intake/${randomUUID()}/meta/receipt.json`;
  expect((await callRfqWebhook(receiptKey, "not-the-secret")).status).toBe(401);
  expect(await sql`select 1 from pgboss.job where data->>'receiptKey' = ${receiptKey}`).toHaveLength(0);
});
