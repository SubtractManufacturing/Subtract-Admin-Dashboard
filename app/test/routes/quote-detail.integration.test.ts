import "~/test/route-stage";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { db } from "~/lib/db";
import {
  attachments,
  eventLogs,
  orderAttachments,
  orders,
  quoteAttachments,
  quoteLineItems,
  quotePartDrawings,
  quotePriceCalculations,
  quoteParts,
  quotes,
} from "~/lib/db/schema";
import * as detail from "~/routes/_protected.quotes.$quoteId";
import { mockServices } from "~/test/mocks/server";
import { backendPid, waitUntilBlocking } from "~/test/quotes-fixtures";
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
type Status = typeof quotes.$inferSelect["status"];

const open = (id: string | number, as: Role = "user") =>
  callLoader(detail.loader, `/quotes/${id}`, { as, params: { quoteId: String(id) } });
const page = async (id: number) => (await open(id)).json();
const post = (id: number | string, form: Form, as: Role = "user") =>
  callAction(detail.action, `/quotes/${id}`, { as, params: { quoteId: String(id) }, form });
const file = (text: string, name: string, type = "application/octet-stream") => new File([text], name, { type });

const row = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];
const lines = (quoteId: number) =>
  db.select().from(quoteLineItems).where(eq(quoteLineItems.quoteId, quoteId)).orderBy(asc(quoteLineItems.id));
const filesOf = async (quoteId: number) =>
  (await db.select({ attachment: attachments }).from(quoteAttachments)
    .innerJoin(attachments, eq(attachments.id, quoteAttachments.attachmentId))
    .where(eq(quoteAttachments.quoteId, quoteId))).map((entry) => entry.attachment);
const eventsOf = (quoteId: number, eventType: string) =>
  db.select().from(eventLogs)
    .where(and(eq(eventLogs.entityType, "quote"), eq(eventLogs.entityId, String(quoteId)), eq(eventLogs.eventType, eventType)))
    .orderBy(desc(eventLogs.createdAt));

/** A quote with one part and one $100 line, ready to send or accept. */
async function priced(status: Status = "Draft", values: Partial<typeof quotes.$inferInsert> = {}) {
  const customer = await records.customer();
  const quote = await records.quote(customer.id, { status, total: "100.00", subtotal: "100.00", ...values });
  const part = await records.quotePart(quote.id);
  const line = await records.quoteLine(quote.id, { quotePartId: part.id });
  return { customer, quote, part, line };
}

describe("opening a quote", () => {
  it("shows the quote with its lines, files, notes and signed part files", async () => {
    const { quote, line, customer, part } = await priced();
    const mesh = await storeText(`quote-parts/${part.id}/mesh/m.glb`, "mesh");
    await db.update(quoteParts).set({ partMeshUrl: mesh, partFileUrl: "x.step" }).where(eq(quoteParts.id, part.id));
    const attachment = await records.attachment({ quoteId: quote.id, text: "po" });
    await post(quote.id, { intent: "createNote", content: "Rush", createdBy: "Ada" });
    const data = await page(quote.id);
    expect(data.quote).toMatchObject({ id: quote.id, quoteNumber: quote.quoteNumber, total: "100.00" });
    expect(data.quote.lineItems.map((item: { id: number }) => item.id)).toEqual([line.id]);
    expect(data.customer.id).toBe(customer.id);
    expect(data.attachments.map((entry: { id: string }) => entry.id)).toEqual([attachment.id]);
    expect(data.notes.map((note: { content: string }) => note.content)).toEqual(["Rush"]);
    expect(await fetchSigned(data.quote.parts[0].signedMeshUrl)).toBe("mesh");
  });

  it.each(["2147483647", "0"])("answers 404 for quote %s", async (id) => {
    expect((await open(id)).status).toBe(404);
    expect((await post(id, { intent: "archiveQuote" })).status).toBe(404);
  });

  it("answers 404 for an id that is not a number", async () => {
    expect(await open("abc").then((response) => response.status, () => 500)).toBe(404);
  });

  it("shows an overdue Sent quote as Expired", async () => {
    const { quote } = await priced("Sent", { validUntil: new Date(Date.now() - 86_400_000) });
    expect((await page(quote.id)).quote.status).toBe("Expired");
  });

  it("a quote valid until today stays open through today", async () => {
    const { quote } = await priced("Sent", { validUntil: new Date(Date.now() + 86_400_000) });
    const today = new Date().toISOString().slice(0, 10);
    await post(quote.id, { intent: "updateValidUntil", validUntil: today });
    expect((await page(quote.id)).quote.status).toBe("Sent");
  });
});

describe("editing prices", () => {
  it("adds a line and updates the total", async () => {
    const { quote } = await priced();
    const response = await post(quote.id, { intent: "addLineItem", name: "Shipping", quantity: "1", unitPrice: "25.50" });
    expect(response.headers.get("Location")).toBe(`/quotes/${quote.id}`);
    expect(await lines(quote.id)).toMatchObject([{ totalPrice: "100.00" }, { name: "Shipping", unitPrice: "25.50", totalPrice: "25.50", quotePartId: null }]);
    expect((await row(quote.id)).total).toBe("125.50");
  });

  it("takes a percentage discount off the other lines", async () => {
    const { quote } = await priced();
    await post(quote.id, { intent: "addLineItem", name: "Loyalty", quantity: "1", unitPrice: "-10%" });
    expect((await row(quote.id)).total).toBe("90.00");
  });

  it("changes quantity and price on a line and answers with the new totals", async () => {
    const { quote, line } = await priced();
    const response = await post(quote.id, { intent: "updateLineItem", lineItemId: String(line.id), quantity: "3", unitPrice: "40" });
    expect(await response.json()).toMatchObject({ success: true, totals: { total: 120 } });
    expect((await lines(quote.id))[0]).toMatchObject({ quantity: 3, unitPrice: "40.00", totalPrice: "120.00", name: "Milling" });
    expect((await row(quote.id)).total).toBe("120.00");
  });

  it("editing a line's text leaves its price alone", async () => {
    const { quote, line } = await priced();
    await post(quote.id, { intent: "updateLineItem", lineItemId: String(line.id), description: "5-axis", notes: "", name: "Mill" });
    expect((await lines(quote.id))[0]).toMatchObject({ name: "Mill", description: "5-axis", quantity: 2, totalPrice: "100.00" });
  });

  it("archives and restores a line, moving the total both times", async () => {
    const { quote, line } = await priced();
    await records.quoteLine(quote.id, { name: "Tooling" });
    await post(quote.id, { intent: "archiveLineItem", lineItemId: String(line.id) });
    expect((await row(quote.id)).total).toBe("100.00");
    expect((await page(quote.id)).archivedLineItems.map((item: { id: number }) => item.id)).toEqual([line.id]);
    await post(quote.id, { intent: "restoreLineItem", lineItemId: String(line.id) });
    expect((await row(quote.id)).total).toBe("200.00");
  });

  it.each([
    ["a zero quantity", { intent: "updateLineItem", quantity: "0" }],
    ["a negative price on a part", { intent: "updateLineItem", unitPrice: "-5" }],
    ["words as a price", { intent: "updateLineItem", unitPrice: "cheap" }],
    ["a new line without a name", { intent: "addLineItem", name: "", quantity: "1", unitPrice: "1" }],
    ["a new line with quantity zero", { intent: "addLineItem", name: "X", quantity: "0", unitPrice: "1" }],
  ])("refuses %s and keeps the total", async (_what, form) => {
    const { quote, line } = await priced();
    expect((await post(quote.id, { lineItemId: String(line.id), ...form })).status).toBe(400);
    expect((await row(quote.id)).total).toBe("100.00");
    expect(await lines(quote.id)).toMatchObject([{ quantity: 2, unitPrice: "50.00" }]);
  });

  it.each(["updateLineItem", "archiveLineItem", "restoreLineItem"])("%s does not touch another quote's line", async (intent) => {
    const [mine, other] = [await priced(), await priced()];
    const response = await post(mine.quote.id, { intent, lineItemId: String(other.line.id), quantity: "99" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await lines(other.quote.id)).toMatchObject([{ quantity: 2, isArchived: false }]);
  });

  it.each(["addLineItem", "promoteLineItemToQuotePart"])("%s leaves no part behind when the quote is sent during the upload", async (intent) => {
    const { quote, part } = await priced();
    const service = await records.quoteLine(quote.id, { name: "Milling" });
    let adding!: ReturnType<typeof post>;
    await db.transaction(async (tx) => {
      await tx.update(quotes).set({ status: "Sent" }).where(eq(quotes.id, quote.id));
      adding = post(quote.id, {
        intent, lineItemId: String(service.id), name: "Plate", quantity: "1", unitPrice: "10", file: file("solid", "plate.step"),
      });
      await waitUntilBlocking(await backendPid(tx));
    });
    expect((await adding).status).toBeGreaterThanOrEqual(400);
    const active = await db.select().from(quoteParts).where(and(eq(quoteParts.quoteId, quote.id), eq(quoteParts.isArchived, false)));
    expect(active.map(({ id }) => id)).toEqual([part.id]);
  });

  it("gives a line one part when two people add one at the same time", async () => {
    const { quote } = await priced();
    const service = await records.quoteLine(quote.id, { name: "Milling" });
    const add = (name: string) => post(quote.id, {
      intent: "promoteLineItemToQuotePart", lineItemId: String(service.id), name, quantity: "1", unitPrice: "10", file: file("solid", `${name}.step`),
    });
    await Promise.all([add("one"), add("two")]);
    const active = await db.select().from(quoteParts).where(and(eq(quoteParts.quoteId, quote.id), eq(quoteParts.isArchived, false)));
    const linked = (await lines(quote.id)).map((line) => line.quotePartId);
    expect(active.map(({ id }) => id).sort()).toEqual(linked.sort());
  });

  it("does not reprice a sent quote, until it is revised", async () => {
    const { quote, line } = await priced();
    const dropped = await records.quoteLine(quote.id, { name: "Tooling", isArchived: true });
    await post(quote.id, { intent: "updateStatus", status: "Sent" });

    const edits: Form[] = [
      { intent: "restoreLineItem", lineItemId: String(dropped.id) },
      { intent: "archiveLineItem", lineItemId: String(line.id) },
      { intent: "updateLineItem", lineItemId: String(line.id), unitPrice: "1" },
      { intent: "addLineItem", name: "Extra", quantity: "1", unitPrice: "9" },
    ];
    for (const form of edits) {
      const response = await post(quote.id, form);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toMatch(/quote is sent.*Revise Quote to move it back to Draft first/);
    }
    expect(await lines(quote.id)).toMatchObject([{ totalPrice: "100.00", isArchived: false }, { isArchived: true }]);
    expect(await row(quote.id)).toMatchObject({ status: "Sent", total: "100.00" });

    await post(quote.id, { intent: "reviseQuote" });
    expect((await post(quote.id, { intent: "restoreLineItem", lineItemId: String(dropped.id) })).status).toBe(302);
    expect(await row(quote.id)).toMatchObject({ status: "Draft", total: "200.00" });
  });

  it("does not change the price of an accepted quote from a tab left open", async () => {
    const { quote, line } = await priced("Sent");
    await post(quote.id, { intent: "updateStatus", status: "Accepted" });
    await post(quote.id, { intent: "updateLineItem", lineItemId: String(line.id), unitPrice: "1" });
    expect((await row(quote.id)).total).toBe("100.00");
  });
});

describe("parts added to a quote", () => {
  it("adds a priced line from a CAD file with a drawing", async () => {
    const { quote } = await priced("RFQ");
    await post(quote.id, {
      intent: "addLineItem", name: "Plate", quantity: "4", unitPrice: "10", material: "6061", finish: "Anodize",
      file: file("solid", "my plate.step"), drawingCount: "1", drawing_0: file("dwg", "front.png", "image/png"),
    });
    const added = (await lines(quote.id)).at(-1)!;
    expect(added).toMatchObject({ name: "Plate", totalPrice: "40.00" });
    const [part] = await db.select().from(quoteParts).where(eq(quoteParts.id, added.quotePartId!));
    expect(part).toMatchObject({ quoteId: quote.id, partName: "Plate", material: "6061", finish: "Anodize" });
    expect(await storedText(part.partFileUrl)).toBe("solid");
    const [drawing] = await db.select({ attachment: attachments }).from(quotePartDrawings)
      .innerJoin(attachments, eq(attachments.id, quotePartDrawings.attachmentId)).where(eq(quotePartDrawings.quotePartId, part.id));
    expect(await storedText(drawing.attachment.s3Key)).toBe("dwg");
    expect(await row(quote.id)).toMatchObject({ status: "Draft", total: "140.00" });
  });

  it("attaches a part to an existing line once", async () => {
    const customer = await records.customer();
    const quote = await records.quote(customer.id);
    const line = await records.quoteLine(quote.id);
    const form = () => ({
      intent: "promoteLineItemToQuotePart", lineItemId: String(line.id), name: "Milling", quantity: "2", unitPrice: "50", file: file("solid", "a.step"),
    });
    await post(quote.id, form());
    const [linked] = await lines(quote.id);
    expect(linked).toMatchObject({ id: line.id, totalPrice: "100.00", quotePartId: expect.any(String) });
    expect((await post(quote.id, form())).status).toBe(400);
    expect(await db.select().from(quoteParts).where(eq(quoteParts.quoteId, quote.id))).toHaveLength(1);
  });

  it("refuses a file that is neither CAD nor a drawing", async () => {
    const { quote } = await priced();
    const response = await post(quote.id, { intent: "addLineItem", name: "X", quantity: "1", unitPrice: "1", file: file("MZ", "setup.exe") });
    expect(response.status).toBe(400);
    expect(await lines(quote.id)).toHaveLength(1);
  });

  it("changes a part's material and records what it was", async () => {
    const { quote, part } = await priced();
    await db.update(quoteParts).set({ material: "Steel", tolerance: "0.1" }).where(eq(quoteParts.id, part.id));
    await post(quote.id, { intent: "updateQuotePartAttributes", quotePartId: part.id, material: "Titanium", tolerance: "0.1", finish: "" });
    const [saved] = await db.select().from(quoteParts).where(eq(quoteParts.id, part.id));
    expect(saved).toMatchObject({ material: "Titanium", tolerance: "0.1", finish: null });
    const logged = await db.select().from(eventLogs)
      .where(and(eq(eventLogs.entityType, "quote"), eq(eventLogs.entityId, String(quote.id))));
    const change = logged.find((event) => JSON.stringify(event).includes("Titanium"));
    expect(JSON.stringify(change)).toContain("Steel");
  });

  it("adds and deletes a drawing, removing the stored file", async () => {
    const { quote, part } = await priced();
    await post(quote.id, { intent: "addDrawingToExistingPart", quotePartId: part.id, drawingCount: "1", drawing_0: file("dwg", "a.png", "image/png") });
    const [link] = await db.select().from(quotePartDrawings).where(eq(quotePartDrawings.quotePartId, part.id));
    const attachment = (await records.find(link.attachmentId))!;
    await post(quote.id, { intent: "deleteDrawing", quotePartId: part.id, drawingId: attachment.id });
    expect(await records.find(attachment.id)).toBeNull();
    expect(await storedText(attachment.s3Key)).toBeNull();
  });

  it("Delete drawing leaves a file alone that is not a drawing of that part, such as another customer's NDA", async () => {
    const { quote, part } = await priced();
    const other = await records.customer();
    const nda = await records.attachment({ text: "signed NDA", organizationId: other.organizationId, isProtected: true });
    await post(quote.id, { intent: "deleteDrawing", quotePartId: part.id, drawingId: nda.id });
    expect(await storedText(nda.s3Key)).toBe("signed NDA");
  });
});

describe("quote files", () => {
  it("stores an upload and removes it again", async () => {
    const { quote } = await priced();
    const { attachmentId } = await (await post(quote.id, { file: file("spec", "spec.pdf", "application/pdf"), _noRedirect: "1" })).json();
    const attachment = (await records.find(attachmentId))!;
    expect(attachment).toMatchObject({ fileName: "spec.pdf", contentType: "application/pdf", fileSize: 4 });
    expect(await storedText(attachment.s3Key)).toBe("spec");
    await post(quote.id, { intent: "deleteAttachment", attachmentId });
    expect(await filesOf(quote.id)).toEqual([]);
    expect(await storedText(attachment.s3Key)).toBeNull();
  });

  it("refuses a file over 10MB with a reason and stores nothing", async () => {
    const { quote } = await priced();
    const response = await post(quote.id, { file: new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.pdf") });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/10MB/);
    expect(await filesOf(quote.id)).toEqual([]);
  });

  it("does not delete a file that belongs to another quote", async () => {
    const [mine, other] = [await priced(), await priced()];
    const attachment = await records.attachment({ text: "theirs", quoteId: other.quote.id });
    expect((await post(mine.quote.id, { intent: "deleteAttachment", attachmentId: attachment.id }, "admin")).status).toBe(404);
    expect(await storedText(attachment.s3Key)).toBe("theirs");
  });

  it.each([["user", false], ["dev", true], ["admin", true]] as const)(
    "a protected file deleted by %s: removed is %s",
    async (role, removed) => {
      const { quote } = await priced();
      const attachment = await records.attachment({ text: "audit copy", quoteId: quote.id, isProtected: true });
      const response = await post(quote.id, { intent: "deleteAttachment", attachmentId: attachment.id }, role);
      expect(response.status).toBe(removed ? 302 : 403);
      expect(await storedText(attachment.s3Key)).toBe(removed ? null : "audit copy");
      expect(await filesOf(quote.id)).toHaveLength(removed ? 0 : 1);
    },
  );

  it.each([["generateQuote", "Quote", "quote"], ["generateInvoice", "Invoice", "invoice"]])(
    "%s stores the PDF on the quote and hands back a link to it",
    async (intent, prefix, documentKind) => {
      const { quote } = await priced();
      const body = await (await post(quote.id, { intent, htmlContent: "<h1>Total $100</h1>" })).json();
      expect(body).toMatchObject({ success: true, filename: `${prefix}-${quote.quoteNumber}.pdf` });
      expect(await fetchSigned(body.downloadUrl)).toContain("<h1>Total $100</h1>");
      expect(await filesOf(quote.id)).toMatchObject([
        { id: body.attachmentId, documentKind, source: "generated", contentType: "application/pdf", fileName: body.filename },
      ]);
    },
  );
});

describe("quote header", () => {
  it("moves the quote to another customer and vendor, and clears the vendor", async () => {
    const { quote } = await priced("RFQ");
    const [customer, vendor] = [await records.customer(), await records.vendor()];
    await post(quote.id, { intent: "updateCustomer", customerId: customer.id });
    await post(quote.id, { intent: "updateVendor", vendorId: vendor.id });
    expect(await row(quote.id)).toMatchObject({ status: "Draft", customerAccountId: customer.id, vendorAccountId: vendor.id });
    await post(quote.id, { intent: "updateVendor", vendorId: "" });
    expect((await row(quote.id)).vendorAccountId).toBeNull();
  });

  it.each([["updateCustomer", "customerId"], ["updateVendor", "vendorId"]])(
    "%s to an account that no longer exists is reported as not saved",
    async (intent, field) => {
      const { quote } = await priced();
      const body = await (await post(quote.id, { intent, [field]: randomUUID() })).json();
      expect(body).not.toHaveProperty("success");
    },
  );

  it("saves the validity window, lead time and NDA requirement", async () => {
    const { quote } = await priced();
    await post(quote.id, { intent: "updateQuote", expirationDays: "30" });
    await post(quote.id, { intent: "updateNdaRequired", ndaRequired: "true" });
    await post(quote.id, { intent: "updateEstimatedDelivery", leadTimeBusinessDaysMin: "5", leadTimeBusinessDaysMax: "10" });
    const saved = await row(quote.id);
    expect(saved).toMatchObject({ expirationDays: 30, ndaRequired: true, leadTimeBusinessDaysMin: 5, leadTimeBusinessDaysMax: 10 });
    expect(saved.estimatedDeliveryDateEnd!.getTime()).toBeGreaterThan(saved.estimatedDeliveryDateStart!.getTime());
  });

  it.each([
    [{ intent: "updateQuote", expirationDays: "0" }],
    [{ intent: "updateQuote", expirationDays: "366" }],
    [{ intent: "updateCustomer", customerId: "12" }],
    [{ intent: "updateEstimatedDelivery", leadTimeBusinessDaysMin: "9", leadTimeBusinessDaysMax: "3" }],
    [{ intent: "updateValidUntil", validUntil: "soon" }],
    [{ intent: "updateStatus", status: "Paid" }],
    [{ intent: "nonsense" }],
  ])("refuses %j", async (form) => {
    const { quote } = await priced();
    expect((await post(quote.id, form)).status).toBe(400);
    expect(await row(quote.id)).toMatchObject({ customerAccountId: quote.customerAccountId, status: "Draft", expirationDays: quote.expirationDays });
  });

  it("saves a calculated price on its line and takes the lead time from it", async () => {
    const { quote, part, line } = await priced();
    const response = await post(quote.id, {
      intent: "savePriceCalculation",
      calculationData: JSON.stringify({
        quoteId: quote.id, quotePartId: part.id, quoteLineItemId: line.id, quantity: 2,
        toolpathGrandTotal: 150, finalPrice: 300, leadTimeOption: "5-7 Days", leadTimeMultiplier: 1,
        totalThreadCost: 0, basePrice: 150, adjustedPrice: 150, toleranceMultiplier: 1, complexityMultiplier: 1,
      }),
    });
    expect(response.status).toBe(200);
    expect(await db.select().from(quotePriceCalculations).where(eq(quotePriceCalculations.quoteId, quote.id))).toHaveLength(1);
    expect((await lines(quote.id))[0].totalPrice).toBe("300.00");
    expect(await row(quote.id)).toMatchObject({ total: "300.00", leadTimeBusinessDaysMin: 5, leadTimeBusinessDaysMax: 7 });
  });
});

describe("quote status", () => {
  it("sends, revises and sends again", async () => {
    const { quote } = await priced("Draft", { expirationDays: 7 });
    await post(quote.id, { intent: "updateStatus", status: "Sent" });
    const sent = await row(quote.id);
    expect(sent.status).toBe("Sent");
    expect(Math.floor((sent.validUntil!.getTime() - Date.now()) / 86_400_000)).toBe(7);

    await post(quote.id, { intent: "reviseQuote" });
    expect(await row(quote.id)).toMatchObject({ status: "Draft", total: "100.00" });
    expect(await eventsOf(quote.id, "quote_revised")).toMatchObject([{ userEmail: "user@staff.example", metadata: { oldStatus: "Sent" } }]);
    await post(quote.id, { intent: "updateStatus", status: "Sent" });
    expect((await row(quote.id)).status).toBe("Sent");
  });

  it("keeps the reason when a quote is rejected", async () => {
    const { quote } = await priced("Sent");
    await post(quote.id, { intent: "updateStatus", status: "Rejected", rejectionReason: "Too slow" });
    expect(await row(quote.id)).toMatchObject({ status: "Rejected", rejectionReason: "Too slow" });
  });

  it("accepting creates the order with the same lines and total and opens it", async () => {
    const { quote, customer } = await priced("Sent");
    const attachment = await records.attachment({ text: "drawing pack", quoteId: quote.id });
    const response = await post(quote.id, { intent: "updateStatus", status: "Accepted" });
    const [order] = await db.select().from(orders).where(eq(orders.customerAccountId, customer.id));
    expect(response.headers.get("Location")).toBe(`/orders/${order.orderNumber}`);
    expect(order).toMatchObject({ status: "Pending", totalPrice: "100.00", sourceQuoteId: quote.id });
    expect(await row(quote.id)).toMatchObject({ status: "Accepted", convertedToOrderId: order.id });
    const shared = await db.select().from(orderAttachments).where(eq(orderAttachments.orderId, order.id));
    expect(shared.map((link) => link.attachmentId)).toEqual([attachment.id]);
    expect((await page(quote.id)).convertedOrder.orderNumber).toBe(order.orderNumber);
  });

  it.each([
    ["has no price", { total: "0.00" }, false],
    ["has a part still converting", {}, true],
  ])("does not accept a quote that %s", async (_why, values, converting) => {
    const { quote, part, customer } = await priced("Sent", values);
    if (converting) await db.update(quoteParts).set({ conversionStatus: "queued" }).where(eq(quoteParts.id, part.id));
    const response = await post(quote.id, { intent: "updateStatus", status: "Accepted" });
    expect(response.status).toBe(400);
    expect((await response.json()).validationErrors).toHaveLength(1);
    expect((await row(quote.id)).status).toBe("Sent");
    expect(await db.select().from(orders).where(eq(orders.customerAccountId, customer.id))).toEqual([]);
  });

  it("receives a customer PO: stores the file, records the number and creates the order", async () => {
    const { quote, customer } = await priced("Sent");
    await post(quote.id, { intent: "receivePo", poNumber: " PO-77 ", file: file("signed", "po.pdf", "application/pdf") });
    const [order] = await db.select().from(orders).where(eq(orders.customerAccountId, customer.id));
    expect(order.poNumber).toBe("PO-77");
    const [po] = await filesOf(quote.id);
    expect(po.documentKind).toBe("customer_purchase_order");
    expect(await storedText(po.s3Key)).toBe("signed");
    expect((await row(quote.id)).status).toBe("Accepted");
  });

  it.each([
    ["a quote that was not sent", "Draft", { poNumber: "1", file: file("x", "po.pdf") }],
    ["a missing number", "Sent", { poNumber: "  ", file: file("x", "po.pdf") }],
    ["no file", "Sent", { poNumber: "1" }],
    ["an empty file", "Sent", { poNumber: "1", file: file("", "po.pdf") }],
    ["a program", "Sent", { poNumber: "1", file: file("x", "po.exe") }],
  ] as const)("refuses a PO with %s and creates no order", async (_what, status, form) => {
    const { quote, customer } = await priced(status);
    expect((await post(quote.id, { intent: "receivePo", ...form })).status).toBe(400);
    expect(await filesOf(quote.id)).toEqual([]);
    expect(await db.select().from(orders).where(eq(orders.customerAccountId, customer.id))).toEqual([]);
  });

  it("does not revise an accepted quote", async () => {
    const { quote } = await priced("Accepted");
    expect((await post(quote.id, { intent: "reviseQuote" })).status).toBe(400);
    expect((await row(quote.id)).status).toBe("Accepted");
  });

  it("duplicates into a new quote and leaves the original alone", async () => {
    const { quote } = await priced("Rejected");
    const response = await post(quote.id, { intent: "duplicateQuote" });
    const copyId = Number(response.headers.get("Location")!.replace("/quotes/", ""));
    expect(copyId).not.toBe(quote.id);
    expect(await lines(copyId)).toMatchObject([{ name: "Milling", totalPrice: "100.00" }]);
    expect((await row(quote.id)).status).toBe("Rejected");
  });

  it("archives and restores", async () => {
    const { quote } = await priced("Sent");
    expect((await post(quote.id, { intent: "archiveQuote" })).headers.get("Location")).toBe("/quotes");
    expect((await row(quote.id)).isArchived).toBe(true);
    await post(quote.id, { intent: "restoreQuote" });
    expect(await row(quote.id)).toMatchObject({ isArchived: false, status: "Sent" });
  });

  it("edits and removes notes", async () => {
    const { quote } = await priced();
    await post(quote.id, { intent: "createNote", content: unique("first"), createdBy: "Ada" });
    const [note] = (await page(quote.id)).notes;
    await post(quote.id, { intent: "updateNote", noteId: note.id, content: "second" });
    expect((await page(quote.id)).notes[0].content).toBe("second");
    await post(quote.id, { intent: "deleteNote", noteId: note.id });
    expect((await page(quote.id)).notes).toEqual([]);
  });
});
