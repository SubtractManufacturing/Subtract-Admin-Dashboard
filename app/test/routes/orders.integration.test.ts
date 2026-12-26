import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import { attachments, eventLogs, orderAttachments, orderLineItems, orders, partDrawings, parts } from "~/lib/db/schema";
import * as detail from "~/routes/_protected.orders.$orderId";
import * as list from "~/routes/_protected.orders._index";
import * as quoteDetail from "~/routes/_protected.quotes.$quoteId";
import { mockServices } from "~/test/mocks/server";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { fetchSigned, routeRecords, storedText, storeText, unique } from "~/test/route-records";

// Rendering needs Chrome; what the page stores and links does not.
vi.mock("~/lib/pdf-generator.server", () => ({
  generatePdf: async ({ html }: { html: string }) => Buffer.from(`%PDF ${html}`),
}));

mockServices();
const records = routeRecords();
beforeAll(seedStaff);
afterAll(records.cleanup);

type Role = "admin" | "dev" | "user";
type Form = Record<string, string | Blob>;
type OrderValues = Partial<typeof orders.$inferInsert>;

const file = (text: string, name: string, type = "application/octet-stream") => new File([text], name, { type });
const open = (number: string, as: Role = "user") =>
  callLoader(detail.loader, `/orders/${encodeURIComponent(number)}`, { as, params: { orderId: number } });
const page = async (number: string) => (await open(number)).json();
const post = (number: string, form: Form, as: Role = "user") =>
  callAction(detail.action, `/orders/${number}`, { as, params: { orderId: number }, form });
const submitList = (form: Record<string, string>) => callAction(list.action, "/orders", { as: "user", form });

const row = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
const lines = (orderId: number) =>
  db.select().from(orderLineItems).where(eq(orderLineItems.orderId, orderId)).orderBy(asc(orderLineItems.id));
const filesOf = async (orderId: number) =>
  (await db.select({ attachment: attachments }).from(orderAttachments)
    .innerJoin(attachments, eq(attachments.id, orderAttachments.attachmentId))
    .where(eq(orderAttachments.orderId, orderId))).map((entry) => entry.attachment);

/** An order with one $100 line for one part. */
async function placed(values: OrderValues = {}) {
  const customer = await records.customer();
  const order = await records.order(customer.id, { totalPrice: "100.00", ...values });
  const part = await records.part(customer.id);
  const line = await records.orderLine(order.id, { partId: part.id });
  return { customer, order, part, line, number: order.orderNumber };
}

describe("order list", () => {
  it("lists live orders with their customer and leaves archived ones out", async () => {
    const { order, customer } = await placed();
    const { order: archived } = await placed({ status: "Archived" });
    const { orders: rows } = await (await callLoader(list.loader, "/orders", { as: "user" })).json();
    const mine = rows.find((entry: { id: number }) => entry.id === order.id);
    expect(JSON.stringify(mine)).toContain(customer.displayName);
    expect(rows.map((entry: { id: number }) => entry.id)).not.toContain(archived.id);
  });

  it("creates an order for the chosen customer and vendor with a delivery date from the lead time", async () => {
    const [customer, vendor] = [await records.customer(), await records.vendor()];
    const { orderNumber } = await (await submitList({ intent: "generateOrderNumber" })).json();
    expect(orderNumber).toMatch(/\d/);
    const number = unique("OX");
    expect(await (await submitList({
      intent: "create", orderNumber: number, customerId: customer.id, vendorId: vendor.id, leadTime: "10",
    })).json()).toEqual({ success: true });
    const [order] = await db.select().from(orders).where(eq(orders.orderNumber, number));
    expect(order).toMatchObject({ customerAccountId: customer.id, vendorAccountId: vendor.id, status: "Pending", leadTime: 10, totalPrice: "0.00" });
    expect(order.deliveryDate!.getTime()).toBeGreaterThan(Date.now() + 9 * 86_400_000);
  });

  it("does not create a second order under a number in use", async () => {
    const { number, customer } = await placed();
    expect(await (await submitList({ intent: "checkOrderNumber", orderNumber: number })).json()).toEqual({ exists: true });
    expect(await (await submitList({ intent: "checkOrderNumber", orderNumber: unique("free") })).json()).toEqual({ exists: false });
    const response = await submitList({ intent: "create", orderNumber: number, customerId: customer.id });
    expect(response.status).toBe(400);
    expect(await db.select().from(orders).where(eq(orders.customerAccountId, customer.id))).toHaveLength(1);
  });

  it("renumbers an order, but not to a number in use or to nothing", async () => {
    const [mine, other] = [await placed(), await placed()];
    const next = unique("OY");
    const renumber = (newOrderNumber: string) =>
      submitList({ intent: "reassignOrderNumber", orderId: String(mine.order.id), newOrderNumber });
    expect(await (await renumber(next)).json()).toMatchObject({ success: true, orderNumber: next });
    expect((await renumber(other.number)).status).toBe(400);
    expect((await renumber("")).status).toBe(400);
    expect((await row(mine.order.id)).orderNumber).toBe(next);
  });

  it("archives an order and reports one that does not exist", async () => {
    const { order } = await placed();
    expect((await submitList({ intent: "delete", orderId: String(order.id) })).status).toBe(200);
    expect((await row(order.id)).status).toBe("Archived");
    expect((await submitList({ intent: "delete", orderId: "2147483647" })).status).toBe(500);
    expect((await submitList({ intent: "explode" })).status).toBe(400);
  });

  it("updates the vendor pay as a share of the order total", async () => {
    const { order, customer } = await placed();
    await submitList({ intent: "update", orderId: String(order.id), customerId: customer.id, vendorPayPercentage: "60", status: "In_Production" });
    expect(await row(order.id)).toMatchObject({ vendorPay: "60.00", status: "In_Production" });
    expect((await submitList({ intent: "update", orderId: "2147483647" })).status).toBe(404);
  });
});

describe("opening an order", () => {
  it("shows its lines, customer, files, tracking and signed thumbnails", async () => {
    const { order, line, customer, part, number } = await placed();
    const thumbnail = await storeText(`parts/${part.id}/thumbnails/t.png`, "png");
    await db.update(parts).set({ thumbnailUrl: thumbnail }).where(eq(parts.id, part.id));
    const attachment = await records.attachment({ text: "po", orderId: order.id });
    await post(number, { intent: "manageTrackingNumbers", newTrackingEntries: JSON.stringify([{ trackingNumber: "1Z1", carrier: "ups" }]) });
    const data = await page(number);
    expect(data.order).toMatchObject({ id: order.id, totalPrice: "100.00" });
    expect(data.customer.id).toBe(customer.id);
    expect(data.lineItems.map((item: { lineItem: { id: number } }) => item.lineItem.id)).toEqual([line.id]);
    expect(await fetchSigned(data.lineItems[0].part.thumbnailUrl)).toBe("png");
    expect(data.order.attachments.map((entry: { id: string }) => entry.id)).toEqual([attachment.id]);
    expect(JSON.stringify(data.trackingNumbers)).toContain("1Z1");
  });

  it("answers 404 for an unknown number, and for an order's internal id", async () => {
    const { order } = await placed();
    for (const number of [unique("none"), String(order.id)]) {
      expect((await open(number)).status).toBe(404);
      expect((await post(number, { intent: "duplicateOrder" })).status).toBe(404);
    }
  });
});

describe("order lines", () => {
  it("adds, edits, archives and restores lines, keeping the total right", async () => {
    const { order, number, line } = await placed();
    const added = await (await post(number, { intent: "createLineItem", name: "Shipping", quantity: "1", unitPrice: "20" })).json();
    expect((await row(order.id)).totalPrice).toBe("120.00");
    await post(number, { intent: "updateLineItem", lineItemId: String(added.lineItem.id), name: "Freight", quantity: "2", unitPrice: "15" });
    expect((await row(order.id)).totalPrice).toBe("130.00");
    await post(number, { intent: "archiveLineItem", lineItemId: String(line.id) });
    expect((await row(order.id)).totalPrice).toBe("30.00");
    await post(number, { intent: "restoreLineItem", lineItemId: String(line.id) });
    expect((await row(order.id)).totalPrice).toBe("130.00");
    expect(await lines(order.id)).toMatchObject([{ name: "Milling", isArchived: false }, { name: "Freight", quantity: 2 }]);
  });

  it("editing a line without naming its part keeps the part; a blank part removes it", async () => {
    const { order, number, line, part } = await placed();
    const form = { intent: "updateLineItem", lineItemId: String(line.id), name: "Milling", quantity: "2", unitPrice: "50" };
    await post(number, form);
    expect((await lines(order.id))[0].partId).toBe(part.id);
    await post(number, { ...form, partId: "" });
    expect((await lines(order.id))[0].partId).toBeNull();
  });

  it("saves a line note without touching the price", async () => {
    const { order, number, line } = await placed();
    await post(number, { intent: "updateLineItemNote", lineItemId: String(line.id), notes: "Deburr" });
    expect(await lines(order.id)).toMatchObject([{ notes: "Deburr", quantity: 2, unitPrice: "50.00" }]);
  });

  it.each([
    ["a missing name", { name: "" }],
    ["a zero quantity", { quantity: "0" }],
    ["words as a price", { unitPrice: "cheap" }],
    ["a negative price on a part", { unitPrice: "-5" }],
  ])("refuses a line edit with %s", async (_what, change) => {
    const { order, number, line } = await placed();
    const form = { intent: "updateLineItem", lineItemId: String(line.id), name: "Milling", quantity: "2", unitPrice: "50", ...change };
    expect((await post(number, form)).status).toBe(400);
    expect((await row(order.id)).totalPrice).toBe("100.00");
  });

  it.each(["updateLineItem", "archiveLineItem", "restoreLineItem"])("%s does not touch another order's line", async (intent) => {
    const [mine, other] = [await placed(), await placed()];
    const response = await post(mine.number, { intent, lineItemId: String(other.line.id), name: "X", quantity: "9", unitPrice: "9" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await lines(other.order.id)).toMatchObject([{ name: "Milling", quantity: 2, isArchived: false }]);
  });

  it("refuses a negative quantity on an order line", async () => {
    const { order, number, line } = await placed();
    await post(number, { intent: "updateLineItem", lineItemId: String(line.id), name: "Milling", quantity: "-2", unitPrice: "50" });
    expect((await row(order.id)).totalPrice).toBe("100.00");
  });

  it("adds a line with an uploaded CAD file as a new part of the customer", async () => {
    const { order, number } = await placed();
    const response = await post(number, {
      intent: "createLineItemWithUpload", name: "Plate", quantity: "1", unitPrice: "10", file: file("solid", "plate.step"),
    });
    expect(response.status).toBe(200);
    const added = (await lines(order.id)).at(-1)!;
    const [part] = await db.select().from(parts).where(eq(parts.id, added.partId!));
    expect(part.customerAccountId).toBe(order.customerAccountId);
    expect(await storedText(part.partFileUrl)).toBe("solid");
    expect((await row(order.id)).totalPrice).toBe("110.00");
  });

  it("leaves nothing behind when a line with an uploaded CAD file cannot be finished", async () => {
    const { order, number, customer } = await placed();
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const realTransaction = db.transaction.bind(db);
    const insert = db.insert.bind(db);
    const stored: string[] = [];
    // The line is written last; by then the file, the part and the drawing exist.
    const spy = vi.spyOn(db, "insert").mockImplementation(((table: Parameters<typeof insert>[0]) => {
      if (table === orderLineItems) throw new Error("connection lost");
      return insert(table);
    }) as typeof db.insert);
    const seen = vi.spyOn(db, "transaction").mockImplementation((async (run: Parameters<typeof realTransaction>[0]) => {
      if (stored.length === 0) {
        const made = (await db.select().from(parts).where(eq(parts.customerAccountId, customer.id))).filter((entry) => entry.partName === "Plate");
        for (const entry of made) {
          const [link] = await db.select().from(partDrawings).where(eq(partDrawings.partId, entry.id));
          stored.push(entry.partFileUrl!, (await records.find(link.attachmentId))!.s3Key);
        }
      }
      return realTransaction(run);
    }) as typeof db.transaction);
    const response = await post(number, {
      intent: "createLineItemWithUpload", name: "Plate", quantity: "1", unitPrice: "10", file: file("solid", "undo.step"),
      drawingCount: "1", drawing_0: file("dwg", "undo.png", "image/png"),
    });
    for (const mock of [spy, seen, quiet]) mock.mockRestore();

    expect(response.status).toBe(500);
    expect(stored).toHaveLength(2);
    expect(await Promise.all(stored.map(storedText))).toEqual([null, null]);
    expect(await db.select().from(attachments).where(eq(attachments.s3Key, stored[1]))).toEqual([]);
    expect((await db.select().from(parts).where(eq(parts.customerAccountId, customer.id))).map((entry) => entry.partName)).not.toContain("Plate");
    expect(await lines(order.id)).toHaveLength(1);
    expect((await row(order.id)).totalPrice).toBe("100.00");
  });
});

describe("order header and status", () => {
  it("saves the PO number, vendor pay and delivery together", async () => {
    const { order, number } = await placed();
    await post(number, { intent: "updateOrderInfo", poNumber: " PO-9 ", vendorPay: "65.00", deliveryDate: "2027-03-01" });
    const saved = await row(order.id);
    expect(saved).toMatchObject({ poNumber: "PO-9", vendorPay: "65.00" });
    expect(saved.deliveryDate!.toISOString()).toContain("2027-03-01");
    await post(number, { intent: "updateOrderInfo", poNumber: "", deliveryDate: "" });
    expect(await row(order.id)).toMatchObject({ poNumber: null, vendorPay: "65.00", deliveryDate: null });
  });

  it("assigns and removes a vendor, and requires an NDA", async () => {
    const { order, number } = await placed();
    const vendor = await records.vendor();
    await post(number, { intent: "updateVendor", vendorId: vendor.id });
    await post(number, { intent: "updateNdaRequired", ndaRequired: "true" });
    expect(await row(order.id)).toMatchObject({ vendorAccountId: vendor.id, ndaRequired: true });
    await post(number, { intent: "updateVendor", vendorId: "" });
    expect((await row(order.id)).vendorAccountId).toBeNull();
    expect((await post(number, { intent: "updateVendor", vendorId: "12" })).status).toBe(400);
  });

  it("does not say an unknown vendor was assigned", async () => {
    const { order, number } = await placed();
    expect((await post(number, { intent: "updateVendor", vendorId: randomUUID() })).status).toBeGreaterThanOrEqual(400);
    expect((await row(order.id)).vendorAccountId).toBeNull();
  });

  it("moves through production and logs each step with who did it", async () => {
    const { order, number } = await placed();
    for (const status of ["In_Production", "In_Inspection"]) await post(number, { intent: "updateStatus", status });
    expect((await row(order.id)).status).toBe("In_Inspection");
    const steps = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.entityType, "order"), eq(eventLogs.entityId, String(order.id)), eq(eventLogs.eventType, "status_change")));
    expect(steps.map((step) => step.userEmail)).toEqual(["user@staff.example", "user@staff.example"]);
  });

  it.each(["Shipped", "Lost", ""])("refuses the status %j on its own", async (status) => {
    const { order, number } = await placed({ status: "In_Inspection" });
    expect((await post(number, { intent: "updateStatus", status })).status).toBe(400);
    expect((await row(order.id)).status).toBe("In_Inspection");
  });

  const tracking = JSON.stringify([{ trackingNumber: " 1Z999 ", carrier: "ups" }]);

  it("ships with a tracking number", async () => {
    const { order, number } = await placed({ status: "In_Inspection" });
    expect((await post(number, { intent: "shipOrder", newTrackingEntries: tracking })).status).toBe(200);
    expect((await row(order.id)).status).toBe("Shipped");
    expect((await page(number)).trackingNumbers).toMatchObject([{ trackingNumber: "1Z999" }]);
  });

  it.each([
    ["without tracking", "In_Inspection", {}, 400],
    ["from production", "In_Production", { newTrackingEntries: tracking }, 400],
    ["when archived", "Archived", { newTrackingEntries: tracking }, 400],
    ["with broken tracking data", "In_Inspection", { newTrackingEntries: "[" }, 400],
    ["without tracking but with the override", "In_Inspection", { skipTrackingOverride: "true" }, 200],
  ] as const)("shipping %s from %s", async (_how, status, form, expected) => {
    const { order, number } = await placed({ status });
    expect((await post(number, { intent: "shipOrder", ...form })).status).toBe(expected);
    expect((await row(order.id)).status).toBe(expected === 200 ? "Shipped" : status);
  });

  it("saves no tracking change when one is refused, so the open dialog can be corrected and saved", async () => {
    const { number } = await placed();
    const add = (...numbers: string[]) => JSON.stringify(numbers.map((trackingNumber) => ({ trackingNumber, carrier: "ups" })));
    const save = (form: Record<string, string>) => post(number, { intent: "manageTrackingNumbers", ...form });
    const saved = async () => (await page(number)).trackingNumbers as { id: number; trackingNumber: string }[];
    await save({ newTrackingEntries: add("A", "B") });
    const deletedIds = JSON.stringify([(await saved()).find((row) => row.trackingNumber === "A")!.id]);

    const refused = await save({ deletedIds, newTrackingEntries: add("B") });
    expect(await refused.json()).toEqual({ error: "Tracking number already exists on this order: B" });
    expect((await saved()).map((row) => row.trackingNumber).sort()).toEqual(["A", "B"]);

    expect((await save({ deletedIds, newTrackingEntries: add("C") })).status).toBe(200);
    expect((await saved()).map((row) => row.trackingNumber).sort()).toEqual(["B", "C"]);
  });

  it("restores an archived order and duplicates one under a new number", async () => {
    const { order, number, customer } = await placed({ status: "Archived" });
    await post(number, { intent: "restoreOrder" });
    expect((await row(order.id)).status).toBe("Pending");
    const response = await post(number, { intent: "duplicateOrder" });
    const copyNumber = response.headers.get("Location")!.replace("/orders/", "");
    const [copy] = await db.select().from(orders).where(eq(orders.orderNumber, copyNumber));
    expect(copy).toMatchObject({ customerAccountId: customer.id, totalPrice: "100.00" });
    expect(await lines(copy.id)).toMatchObject([{ name: "Milling", quantity: 2, unitPrice: "50.00" }]);
  });
});

describe("order files", () => {
  it("stores an upload, links it for download and deletes it", async () => {
    const { order, number } = await placed();
    const { success, attachmentId } = await (await post(number, { file: file("cert", "cert.pdf", "application/pdf"), _noRedirect: "1" })).json();
    expect(success).toBe(true);
    const { downloadUrl } = await (await post(number, { intent: "downloadAttachment", attachmentId })).json();
    expect(await fetchSigned(downloadUrl)).toBe("cert");
    const [stored] = await filesOf(order.id);
    expect(stored).toMatchObject({ fileName: "cert.pdf", contentType: "application/pdf", fileSize: 4, source: "user_upload" });
    expect((await post(number, { intent: "deleteAttachment", attachmentId })).headers.get("Location")).toBe(`/orders/${number}`);
    expect(await records.find(attachmentId)).toBeNull();
    expect(await storedText(stored.s3Key)).toBeNull();
  });

  it("returns to the order after a plain form upload", async () => {
    const { order, number } = await placed();
    expect((await post(number, { file: file("x", "x.pdf") })).headers.get("Location")).toBe(`/orders/${number}`);
    expect(await filesOf(order.id)).toHaveLength(1);
  });

  it.each([
    ["an upload without a file", { other: new Blob(["x"]) }, 400],
    ["deleting nothing in particular", { intent: "deleteAttachment" }, 400],
    ["deleting a file that is already gone", { intent: "deleteAttachment", attachmentId: "00000000-0000-4000-8000-00000000dead" }, 404],
  ])("refuses %s", async (_what, form: Form, status) => {
    expect((await post((await placed()).number, form)).status).toBe(status);
  });

  it("refuses a file over 10MB with a reason", async () => {
    const { order, number } = await placed();
    const response = await post(number, { file: new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf") });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/10MB/);
    expect(await filesOf(order.id)).toEqual([]);
  });

  it("does not delete a file that belongs to another order", async () => {
    const [mine, other] = [await placed(), await placed()];
    const attachment = await records.attachment({ text: "theirs", orderId: other.order.id });
    expect((await post(mine.number, { intent: "deleteAttachment", attachmentId: attachment.id }, "admin")).status).toBe(404);
    expect(await storedText(attachment.s3Key)).toBe("theirs");
  });

  it.each([["user", false], ["dev", true], ["admin", true]] as const)(
    "a protected file deleted by %s: removed is %s",
    async (role, removed) => {
      const { order, number } = await placed();
      const attachment = await records.attachment({ text: "audit copy", orderId: order.id, isProtected: true });
      expect((await post(number, { intent: "deleteAttachment", attachmentId: attachment.id }, role)).status).toBe(removed ? 302 : 403);
      expect(await storedText(attachment.s3Key)).toBe(removed ? null : "audit copy");
    },
  );

  /** A quote accepted through "Receive PO"; the PO file is then on both the quote and the order. */
  async function orderWithPo() {
    const customer = await records.customer();
    const quote = await records.quote(customer.id, { status: "Sent", total: "100.00" });
    await records.quoteLine(quote.id);
    const onQuote = (form: Form) =>
      callAction(quoteDetail.action, `/quotes/${quote.id}`, { as: "user", params: { quoteId: String(quote.id) }, form });
    const accepted = await onQuote({ intent: "receivePo", poNumber: "PO-1", file: file("signed PO", "po.pdf", "application/pdf") });
    const number = accepted.headers.get("Location")!.replace("/orders/", "");
    const [order] = await db.select().from(orders).where(eq(orders.orderNumber, number));
    const [po] = await filesOf(order.id);
    return { number, order, po, onQuote };
  }

  it("deleting a customer PO from the order keeps the quote's copy", async () => {
    const { number, po } = await orderWithPo();
    const response = await post(number, { intent: "deleteAttachment", attachmentId: po.id });
    expect(await storedText(po.s3Key)).toBe("signed PO");
    expect(response.status).toBe(302);
  });

  it("deleting the file from the accepted quote keeps the order's copy", async () => {
    const { po, onQuote } = await orderWithPo();
    await onQuote({ intent: "deleteAttachment", attachmentId: po.id });
    expect(await storedText(po.s3Key)).toBe("signed PO");
  });

  it.each([
    [{ intent: "generatePurchaseOrder" }, "PO", "purchase_order"],
    [{ intent: "generateInvoice" }, "Invoice", "invoice"],
    [{ intent: "generatePackingSlip" }, "PackingSlip", "packing_slip"],
  ])("%j stores the PDF on the order and hands back a link", async (form, prefix, documentKind) => {
    const { order, number } = await placed();
    const body = await (await post(number, { ...form, htmlContent: "<h1>Doc</h1>" })).json();
    expect(body.filename).toBe(`${prefix}-${number}.pdf`);
    expect(await fetchSigned(body.downloadUrl)).toContain("<h1>Doc</h1>");
    expect(await filesOf(order.id)).toMatchObject([{ id: body.attachmentId, documentKind, source: "generated" }]);
    expect((await post(number, form)).status).toBe(400);
  });
});

describe("parts on an order", () => {
  it("changes a part's material and records what it was", async () => {
    const { number, part } = await placed();
    await db.update(parts).set({ material: "Steel" }).where(eq(parts.id, part.id));
    await post(number, { intent: "updatePartAttributes", partId: part.id, material: "Titanium", tolerance: "", finishing: "Anodize" });
    const [saved] = await db.select().from(parts).where(eq(parts.id, part.id));
    expect(saved).toMatchObject({ material: "Titanium", finishing: "Anodize", tolerance: null });
    const logged = await db.select().from(eventLogs).where(and(eq(eventLogs.entityType, "part"), eq(eventLogs.entityId, part.id)));
    expect(logged.map((event) => JSON.stringify(event)).join()).toMatch(/Steel.*Titanium|Titanium.*Steel/);
  });

  it("adds a drawing to a part and deletes it with its stored file", async () => {
    const { number, part } = await placed();
    const added = await post(number, { intent: "addDrawingToPart", partId: part.id, drawingCount: "1", drawing_0: file("dwg", "a.png", "image/png") });
    expect(added.status).toBe(200);
    const [link] = await db.select().from(partDrawings).where(eq(partDrawings.partId, part.id));
    const attachment = (await records.find(link.attachmentId))!;
    const [shown] = (await page(number)).lineItems[0].part.drawings;
    expect(await fetchSigned(shown.signedUrl)).toBe("dwg");
    await post(number, { intent: "deleteDrawingFromPart", partId: part.id, drawingId: attachment.id });
    expect(await records.find(attachment.id)).toBeNull();
    expect(await storedText(attachment.s3Key)).toBeNull();
  });
});
