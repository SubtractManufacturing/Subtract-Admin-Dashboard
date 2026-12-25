import { letEmailLimitsPass, seedCustomer, seedQuote } from "../support/data";
import { pdf } from "../support/files";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";
import { addLineItem, card, confirming, dialog, editCell, field, lineItem, searchList, sendQuote } from "../support/ui";

test.use({ allowedErrors: [HYDRATION_BUG] });

type Email = { To: string; Subject: string; TextBody: string; Attachments: { Name: string; Content: string }[] };

test("a new customer's request is quoted, emailed, accepted and becomes an order", async ({
  page,
  sql,
  outbox,
  unique,
}) => {
  test.slow();
  await letEmailLimitsPass(sql);
  const customer = unique("Orbit Robotics");
  const email = `${unique("ana").replace(" ", "-")}@orbit.example`;

  await open(page, "/quotes");
  await page.getByRole("button", { name: "New Quote" }).click();
  await page.getByRole("button", { name: "Skip - Create Empty Quote" }).click();
  await page.getByRole("radio", { name: "Create New Customer" }).check();
  await field(page, "Company/Name").fill(customer);
  await field(page, "Email").fill(email);
  await page.getByRole("button", { name: "Review Quote" }).click();
  const review = dialog(page, "New Quote - Review & Submit");
  await expect(review).toContainText(customer);
  await review.getByRole("button", { name: /^(Create|Submit)/ }).click();
  await expect(review).toBeHidden();

  const received = (await outbox.waitFor("postmark", email)).body as Email;
  const quoteNumber = /Q\d{4}-\w+/.exec(received.Subject)![0];
  expect(received.Subject).toContain("We received your RFQ");

  await searchList(page, "/quotes", quoteNumber);
  await page.getByRole("cell", { name: quoteNumber }).click();
  await expect(card(page, "Quote Status")).toContainText("RFQ");

  await addLineItem(page, { name: "Mounting plate", quantity: "3", unitPrice: "19.99" });
  await expect(card(page, "Quote Value")).toContainText("$59.97");
  await expect(card(page, "Quote Status")).toContainText("Draft");

  await editCell(page, "Mounting plate", "$19.99", "25.50");
  await expect(lineItem(page, "Mounting plate")).toContainText("$76.50");
  await addLineItem(page, { name: "Deburring", quantity: "1", unitPrice: "10.05" });
  await expect(card(page, "Quote Value")).toContainText("$86.55");

  await sendQuote(page);
  const sent = (await outbox.waitFor("postmark", `Your Quote ${quoteNumber}`)).body as Email;
  expect(sent.To).toBe(email);
  expect(sent.TextBody).toContain("$86.55");
  expect(sent.Attachments.map((file) => file.Name)).toEqual([`Quote-${quoteNumber}.pdf`]);
  expect(Buffer.from(sent.Attachments[0].Content, "base64").subarray(0, 5).toString()).toBe("%PDF-");

  const links = outbox
    .all("stripe", "paymentLinks.create")
    .map((call) => call.body as Record<string, string>)
    .filter((body) => JSON.stringify(body).includes(quoteNumber));
  expect(links).toHaveLength(1);
  expect(links[0]).toMatchObject({
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": "8655",
    "line_items[0][quantity]": "1",
  });
  expect(sent.TextBody).toMatch(/https:\/\/buy\.stripe\.com\/plink_test_\d+/);

  // The page notices by itself that the worker has sent the email.
  await expect(card(page, "Quote Status")).toContainText("Sent");

  expect(
    await confirming(page, () => page.getByRole("button", { name: "Mark as Accepted" }).click()),
  ).toContain("convert the quote to an order");
  await expect(page).toHaveURL(/\/orders\/\w+$/);
  for (const visit of ["after accepting", "after a reload"]) {
    await test.step(visit, async () => {
      await expect(card(page, "Order Value")).toContainText("$86.55");
      await expect(card(page, "Order Status")).toContainText("Pending");
      await expect(lineItem(page, "Mounting plate")).toContainText("$76.50");
      await expect(lineItem(page, "Deburring")).toContainText("$10.05");
      await expect(page.getByRole("main")).toContainText(customer);
    });
    await open(page, page.url());
  }

  await page.getByRole("link", { name: quoteNumber }).click();
  await expect(card(page, "Quote Status")).toContainText("Accepted");
  await expect(page.getByRole("button", { name: "Add Line Item" })).toBeHidden();
});

test("a customer is quoted from an uploaded drawing @mobile", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Drawn Parts") });

  await open(page, "/quotes");
  await page.getByRole("button", { name: "New Quote" }).click();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Select Files" }).click();
  await (await chooser).setFiles({
    name: "flange.pdf",
    mimeType: "application/pdf",
    buffer: pdf("Flange"),
  });
  await page.getByRole("dialog").getByRole("button", { name: /^(Next|Continue)/ }).click();
  await field(page, "Customer").fill(customer.name);
  await page.getByRole("button", { name: customer.name }).click();
  await page.getByRole("button", { name: "Review Quote" }).click();
  const review = dialog(page, "New Quote - Review & Submit");
  await expect(review).toContainText(customer.name);
  await review.getByRole("button", { name: /^(Create|Submit)/ }).click();
  await expect(review).toBeHidden();

  const [quote] = await sql`select id from quotes where customer_account_id = ${customer.accountId}`;
  await open(page, `/quotes/${quote.id}`);
  await expect(page.getByRole("button", { name: "flange", exact: true })).toBeVisible();
  await expect(page.getByTitle("View drawing")).toBeVisible();
});

test("changing the price of a draft updates the totals and survives a reload @mobile", async ({
  page,
  sql,
  unique,
}) => {
  const customer = await seedCustomer(sql, { name: unique("Price Check") });
  const quote = await seedQuote(sql, {
    customer,
    lines: [
      { name: "Bracket", quantity: 3, unitPrice: "33.35" },
      { name: "Spacer", quantity: 1, unitPrice: "0.10" },
    ],
  });

  await open(page, `/quotes/${quote.id}`);
  await expect(card(page, "Quote Value")).toContainText("$100.15");

  await editCell(page, "Bracket", "3", "10");
  await expect(lineItem(page, "Bracket")).toContainText("$333.50");
  await expect(card(page, "Quote Value")).toContainText("$333.60");
  await expect(lineItem(page, "Subtotal")).toContainText("$333.60");

  await open(page, `/quotes/${quote.id}`);
  await expect(card(page, "Quote Value")).toContainText("$333.60");
  await expect(lineItem(page, "Bracket").getByRole("button", { name: "10", exact: true })).toBeVisible();
});

test("a removed line item leaves the total and can be brought back", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Second Thoughts") });
  const quote = await seedQuote(sql, {
    customer,
    lines: [
      { name: "Bracket", quantity: 1, unitPrice: "80.00" },
      { name: "Rush fee", quantity: 1, unitPrice: "20.00" },
    ],
  });

  await open(page, `/quotes/${quote.id}`);
  await confirming(page, () =>
    lineItem(page, "Rush fee").getByRole("button", { name: "Delete line item" }).click(),
  );
  await expect(lineItem(page, "Rush fee")).toBeHidden();
  await expect(card(page, "Quote Value")).toContainText("$80.00");

  await page.getByRole("button", { name: "Archived" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Restore" }).click();
  await expect(card(page, "Quote Value")).toContainText("$100.00");
});

test("revising a sent quote kills the old payment link and charges the new price", async ({
  page,
  sql,
  outbox,
  unique,
}) => {
  test.slow();
  const customer = await seedCustomer(sql, { name: unique("Second Round") });
  const quote = await seedQuote(sql, { customer, lines: [{ name: "Shaft", quantity: 2, unitPrice: "50.00" }] });
  const priced = () =>
    outbox
      .all("stripe", "paymentLinks.create")
      .map((call) => call.body as Record<string, string>)
      .filter((body) => JSON.stringify(body).includes(quote.number))
      .map((body) => body["line_items[0][price_data][unit_amount]"]);

  await letEmailLimitsPass(sql);
  await open(page, `/quotes/${quote.id}`);
  await sendQuote(page);
  await expect(card(page, "Quote Status")).toContainText("Sent");
  await expect(page.getByRole("button", { name: "Add Line Item" })).toBeHidden();
  expect(priced()).toEqual(["10000"]);
  const [{ link }] = await sql`select stripe_payment_link_id as link from quotes where id = ${quote.id}`;

  await page.getByRole("button", { name: "Actions" }).click();
  await confirming(page, () => page.getByRole("button", { name: "Revise Quote" }).click());
  await expect(card(page, "Quote Status")).toContainText("Draft");
  await expect
    .poll(() =>
      outbox
        .all("stripe", "paymentLinks.update")
        .filter((call) => call.url.endsWith(`/${link}`))
        .map((call) => (call.body as { active?: string }).active),
    )
    .toContain("false");

  await editCell(page, "Shaft", "$50.00", "65");
  await expect(card(page, "Quote Value")).toContainText("$130.00");
  await letEmailLimitsPass(sql);
  await sendQuote(page, "Regenerate");
  await expect(card(page, "Quote Status")).toContainText("Sent");
  expect(priced()).toEqual(["10000", "13000"]);
});

test("a rejected quote keeps the reason and creates no order", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Too Expensive") });
  const quote = await seedQuote(sql, { customer, status: "Sent" });

  await open(page, `/quotes/${quote.id}`);
  await page.getByRole("button", { name: "Reject Quote" }).click();
  const reject = dialog(page, "Reject Quote");
  await reject.getByRole("textbox").fill("Went with a local shop");
  await reject.getByRole("button", { name: "Reject Quote" }).click();

  await expect(card(page, "Quote Status")).toContainText("Rejected");
  await open(page, `/quotes/${quote.id}`);
  await expect(page.getByText("Went with a local shop").first()).toBeVisible();
  expect(await sql`select id from orders where customer_account_id = ${customer.accountId}`).toHaveLength(0);
});
