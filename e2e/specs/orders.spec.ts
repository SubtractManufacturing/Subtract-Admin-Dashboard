import type { Locator, Page, Request } from "@playwright/test";

import { TEST_USERS } from "../../app/test/mocks/users";
import { letEmailLimitsPass, seedCustomer, seedOrder, seedVendor } from "../support/data";
import { HYDRATION_BUG, expect, open, test } from "../support/fixtures";
import {
  attachment,
  card,
  confirming,
  dialog,
  downloadAttachment,
  pdfText,
  uploadAttachment,
} from "../support/ui";

test.use({ allowedErrors: [HYDRATION_BUG] });

test("an order goes from a shop through inspection and shipping to completed", async ({ page, sql, unique }) => {
  test.slow();
  const customer = await seedCustomer(sql, { name: unique("Flow Dynamics") });
  const vendor = await seedVendor(sql, { name: unique("Ridge Precision") });
  const order = await seedOrder(sql, { customer });
  const status = card(page, "Order Status");
  const tracking = `1Z999AA1${order.id.toString().padStart(10, "0")}`;

  await open(page, `/orders/${order.number}`);
  await expect(status).toContainText("Pending");

  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("button", { name: "Vendor", exact: true }).click();
  await page.getByLabel(/Vendor/).selectOption({ label: vendor.name });
  await page.getByRole("button", { name: "Update Vendor" }).click();
  await expect(page.getByText(vendor.name).first()).toBeVisible();

  await confirming(page, () => page.getByRole("button", { name: "Start Production" }).click());
  await expect(status).toContainText("In Production");
  await confirming(page, () => page.getByRole("button", { name: "Start Inspection" }).click());
  await expect(status).toContainText("In Inspection");

  await page.getByRole("button", { name: "Ship Order" }).click();
  const shipping = dialog(page, "Ship Order");
  await expect(shipping.getByRole("button", { name: "Ship Order" })).toBeDisabled();
  await shipping.getByRole("button", { name: "Add tracking number" }).click();
  await shipping.getByPlaceholder("Enter tracking number").fill(tracking);
  await shipping.getByRole("button", { name: "Ship Order" }).click();
  await expect(status).toContainText("Shipped");
  await expect(page.getByText(tracking).first()).toBeVisible();

  await confirming(page, () => page.getByRole("button", { name: "Mark as Delivered" }).click());
  await expect(status).toContainText("Delivered");
  await confirming(page, () => page.getByRole("button", { name: "Complete Order" }).click());
  await expect(status).toContainText("Completed");

  await open(page, `/orders/${order.number}`);
  await expect(status).toContainText("Completed");
  await expect(page.getByRole("button", { name: "Complete Order" })).toBeHidden();
  await expect(page.getByText(tracking).first()).toBeVisible();
});

test("declining the confirmation leaves the order where it was @mobile", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Not Yet") });
  const vendor = await seedVendor(sql, { name: unique("Not Yet Shop") });
  const order = await seedOrder(sql, { customer, vendor, status: "In_Production" });

  await open(page, `/orders/${order.number}`);
  page.once("dialog", (prompt) => prompt.dismiss());
  await page.getByRole("button", { name: "Start Inspection" }).click();
  await expect(card(page, "Order Status")).toContainText("In Production");

  await confirming(page, () => page.getByRole("button", { name: "Start Inspection" }).click());
  await expect(card(page, "Order Status")).toContainText("In Inspection");
});

test("tracking numbers are added and removed outside the shipping step", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Two Boxes") });
  const order = await seedOrder(sql, { customer, status: "Shipped" });

  await open(page, `/orders/${order.number}`);
  await page.getByRole("button", { name: "Manage" }).click();
  const modal = dialog(page, "Tracking Numbers");
  for (const number of ["1Z999AA10123456784", "1Z999AA10123456785"]) {
    await modal.getByRole("button", { name: "Add tracking number" }).click();
    await modal.getByPlaceholder("Enter tracking number").last().fill(number);
  }
  await modal.getByRole("button", { name: "Save" }).click();
  await expect(modal).toBeHidden();
  await expect(page.getByText("1Z999AA10123456784").first()).toBeVisible();
  await expect(page.getByText("1Z999AA10123456785").first()).toBeVisible();

  // The window drops unsaved changes when the page refreshes its data after a save.
  await open(page, `/orders/${order.number}`);
  await page.getByRole("button", { name: "Manage" }).click();
  await modal.getByRole("button", { name: "Remove tracking number" }).first().click();
  await modal.getByRole("button", { name: "Save" }).click();
  await expect(modal).toBeHidden();
  await expect
    .poll(async () =>
      (await sql`select tracking_number as n from order_tracking_numbers where order_id = ${order.id}`).length,
    )
    .toBe(1);
});

test("the customer gets one order confirmation, and it cannot be sent twice", async ({
  page,
  sql,
  outbox,
  unique,
}) => {
  const customer = await seedCustomer(sql, { name: unique("Confirmed") });
  const order = await seedOrder(sql, { customer });

  await letEmailLimitsPass(sql);
  await open(page, `/orders/${order.number}`);
  await page.getByRole("button", { name: "Send customer confirmation" }).click();
  const send = dialog(page, "Send order confirmation");
  await expect(send.getByTitle("Email preview").contentFrame().getByText(order.number)).toBeVisible();
  await send.getByRole("button", { name: "Send confirmation email" }).click();
  await expect(send).toBeHidden();

  const email = (await outbox.waitFor("postmark", order.number)).body as Record<string, string>;
  expect(email).toMatchObject({ To: customer.email, Subject: `Order ${order.number} confirmed` });
  expect(email.TextBody).toContain(`work on order ${order.number}`);

  await open(page, `/orders/${order.number}`);
  await expect(page.getByRole("button", { name: "Send customer confirmation" })).toBeHidden();
});

async function generateInvoice(page: Page, orderNumber: string): Promise<string> {
  await open(page, `/orders/${orderNumber}`);
  await page.getByRole("button", { name: "Actions" }).click();
  await page.getByRole("button", { name: "Invoice", exact: true }).click();
  const modal = dialog(page, "Generate Invoice PDF");
  await modal.getByRole("button", { name: "Generate PDF" }).click();
  await expect(modal).toBeHidden({ timeout: 40_000 });
  return pdfText(await downloadAttachment(page, `Invoice-${orderNumber}.pdf`));
}

test("staff generate an invoice PDF and download it from the order", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Invoice Me") });
  const order = await seedOrder(sql, {
    customer,
    lines: [
      { name: "Manifold", quantity: 4, unitPrice: "112.25" },
      { name: "Crating", quantity: 1, unitPrice: "35.50" },
    ],
  });

  const invoice = await generateInvoice(page, order.number);
  expect(invoice).toContain(customer.name);
  expect(invoice).toContain("Manifold 4 $112.25 $449.00");
  expect(invoice).toContain("Crating 1 $35.50 $35.50");
  expect(invoice).toMatch(/AMOUNT DUE \$484\.50/i);
});

test("BUG: an invoice without an address or notes prints the editor's hints", async ({ page, sql, unique }) => {
  test.fail();
  const customer = await seedCustomer(sql, { name: unique("Hint Free") });
  const order = await seedOrder(sql, { customer });

  const invoice = await generateInvoice(page, order.number);
  expect(invoice).not.toContain("Additional notes or payment instructions");
  expect(invoice).not.toContain("Billing Address");
});

test("files on an order are uploaded, downloaded unchanged and deleted", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Paperwork") });
  const order = await seedOrder(sql, { customer });
  const buffer = Buffer.from([0, 255, 10, 13, 128, 65, 66, 67]);
  const name = "Prüfbericht 1.bin";

  await open(page, `/orders/${order.number}`);
  await uploadAttachment(page, { name, mimeType: "application/octet-stream", buffer });

  await open(page, `/orders/${order.number}`);
  expect((await downloadAttachment(page, name)).equals(buffer)).toBe(true);

  await confirming(page, () => attachment(page, name).getByRole("button", { name: "Delete" }).click());
  await expect(attachment(page, name)).toBeHidden();
  await open(page, `/orders/${order.number}`);
  await expect(page.getByText("No attachments uploaded yet.")).toBeVisible();
});

const sends = (intent: string) => (request: Request) => !!request.postData()?.includes(`intent=${intent}`);

test("a note is written, corrected and removed", async ({ page, sql, unique }) => {
  const customer = await seedCustomer(sql, { name: unique("Notes") });
  const order = await seedOrder(sql, { customer });
  const notes = card(page, "Order Notes").locator("xpath=..");
  // The list on screen can be out of date (see the BUG test below), so look at a fresh page.
  const change = async (intent: string, action: () => Promise<unknown>, after: Locator) => {
    const sent = page.waitForRequest(sends(intent));
    await action();
    await sent;
    await expect(async () => {
      await open(page, `/orders/${order.number}`);
      await expect(after).toBeVisible({ timeout: 2_000 });
    }).toPass({ timeout: 40_000 });
  };

  await open(page, `/orders/${order.number}`);
  await page.getByRole("button", { name: "Add Note" }).click();
  await page.getByPlaceholder("Enter your note...").fill("Deliver to dock 3");
  await change(
    "createNote",
    () => page.getByRole("button", { name: "Save Note" }).click(),
    notes.getByText("Deliver to dock 3", { exact: true }),
  );

  await notes.getByRole("button", { name: "Edit" }).click();
  await notes.getByRole("textbox").fill("Deliver to dock 7");
  await change(
    "updateNote",
    () => notes.getByRole("button", { name: "Save", exact: true }).click(),
    notes.getByText("Deliver to dock 7", { exact: true }),
  );
  await expect(notes.getByText("Deliver to dock 3")).toBeHidden();

  await change(
    "deleteNote",
    () => confirming(page, () => notes.getByRole("button", { name: "Delete note" }).click()),
    notes.getByText("No notes yet. Add one to get started."),
  );
});

test("BUG: a deleted note stays on screen when the list is read before the delete lands", async ({
  page,
  sql,
  unique,
}) => {
  test.fail();
  const customer = await seedCustomer(sql, { name: unique("Ghost Note") });
  const order = await seedOrder(sql, { customer });
  await sql`insert into notes ${sql({
    entity_type: "order",
    entity_id: String(order.id),
    content: "Deliver to dock 3",
    created_by: TEST_USERS.user.id,
  })}`;
  await open(page, `/orders/${order.number}`);
  const remove = page.getByRole("button", { name: "Delete note" });
  await expect(remove).toBeVisible();

  // Both requests leave together. Let the list answer first, as a busy server may.
  await page.route(/\/orders\//, async (route) => {
    if (sends("deleteNote")(route.request())) {
      await page.waitForResponse((reply) => sends("getNotes")(reply.request()), { timeout: 3_000 }).catch(() => {});
    }
    await route.continue();
  });
  const deleted = page.waitForResponse((reply) => sends("deleteNote")(reply.request()));
  await confirming(page, () => remove.click());
  expect((await deleted).ok()).toBe(true);
  await expect(remove).toBeHidden({ timeout: 5_000 });
});

test.describe("on a tall screen", () => {
  test.use({ viewport: { width: 1280, height: 1100 } });

  test("changing vendor pay by percentage changes the profit margin", async ({ page, sql, unique }) => {
    const customer = await seedCustomer(sql, { name: unique("Margins") });
    const order = await seedOrder(sql, { customer, lines: [{ name: "Block", quantity: 1, unitPrice: "200.00" }] });

    await open(page, `/orders/${order.number}`);
    const info = card(page, "Order Information").locator("xpath=..");
    await expect(info).toContainText("$140.00 (70.0%)");
    await info.getByRole("button", { name: "Edit" }).click();
    await page.getByLabel("Percentage").fill("55");
    await expect(page.getByLabel("Dollar Amount")).toHaveValue("110.00");
    await page.getByRole("button", { name: "Save Changes" }).click();

    await expect(info).toContainText("$110.00 (55.0%)");
    await expect(info).toContainText("$90.00 (45.0%)");
  });
});

test("BUG: Save is out of reach in the Edit Order window on a laptop screen", async ({ page, sql, unique }) => {
  test.fail();
  const customer = await seedCustomer(sql, { name: unique("Small Screen") });
  const order = await seedOrder(sql, { customer });

  await open(page, `/orders/${order.number}`);
  await card(page, "Order Information").getByRole("button", { name: "Edit" }).click();
  const save = page.getByRole("button", { name: "Save Changes" });
  await save.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport({ timeout: 2_000 });
});
