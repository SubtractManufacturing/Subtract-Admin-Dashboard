import "~/test/route-stage";
import { and, eq, inArray } from "drizzle-orm";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  backendPid,
  createQuoteWorld,
  ensureBucket,
  eventsFor,
  inDays,
  putObject,
  readObject,
  waitUntilBlocking,
  type QuoteWorld,
} from "~/test/quotes-fixtures";
import { InvoicePdfTemplate } from "~/components/orders/InvoicePdfTemplate";
import { db } from "./db";
import {
  accounts,
  attachments,
  cadFileVersions,
  notes,
  orderAttachments,
  orderLineItems,
  orders,
  partDrawings,
  parts,
  quoteAttachments,
  quotes,
} from "./db/schema";
import { getLineItemsByOrderId, updateLineItem } from "./lineItems";
import { getOrder } from "./orders";
import { checkAndUpdateExpiredQuotes, convertQuoteToOrder, updateQuoteLineItem } from "./quotes";

let world: QuoteWorld;

beforeAll(ensureBucket);
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  world = await createQuoteWorld({
    shippingAddressLine1: "1 Dock Road",
    shippingCity: "Portland",
    billingAddressLine1: "2 Ledger Lane",
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

const quoteRow = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0];
const orderRow = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0];
const orderLines = (orderId: number) =>
  db.select().from(orderLineItems).where(eq(orderLineItems.orderId, orderId)).orderBy(orderLineItems.id);

/** A Sent quote for one $100 service line. */
async function sentQuote(values: Parameters<QuoteWorld["quote"]>[0] = {}) {
  const quote = await world.quote({ status: "Sent", validUntil: inDays(7), subtotal: "100.00", total: "100.00", ...values });
  await world.line(quote.id);
  return quote;
}

describe("converting a quote into an order", () => {
  it("creates a Pending order that carries the customer, vendor, PO, NDA, prices and addresses", async () => {
    const vendor = await world.vendor();
    const quote = await world.quote({
      status: "Sent",
      validUntil: inDays(7),
      total: "325.50",
      vendorAccountId: vendor.id,
      ndaRequired: true,
    });
    await world.line(quote.id, { name: "Machining", description: "3 setups", notes: "rush", quantity: 5, unitPrice: "75.10", totalPrice: "375.50" });
    await world.line(quote.id, { name: "Repeat discount", unitPrice: "-50.00", totalPrice: "-50.00", sortOrder: 1 });

    const result = await convertQuoteToOrder(quote.id, { userEmail: "ops@staff.example" }, { poNumber: "  PO-778  " });

    expect(result).toMatchObject({ success: true, orderNumber: expect.stringMatching(/^\d{2}[A-Z]\d{5}$/) });
    const order = await orderRow(result.orderId!);
    expect(order).toMatchObject({
      orderNumber: result.orderNumber,
      status: "Pending",
      customerAccountId: world.customer.id,
      vendorAccountId: vendor.id,
      sourceQuoteId: quote.id,
      poNumber: "PO-778",
      ndaRequired: true,
      totalPrice: "325.50",
      vendorPay: "227.85",
    });
    expect(order.shippingSnapshot).toMatchObject({ line1: "1 Dock Road", city: "Portland" });
    expect(order.billingSnapshot).toMatchObject({ line1: "2 Ledger Lane" });
    expect(await orderLines(order.id)).toMatchObject([
      { name: "Machining", description: "3 setups", notes: "rush", quantity: 5, unitPrice: "75.10", partId: null },
      { name: "Repeat discount", quantity: 1, unitPrice: "-50.00", partId: null },
    ]);
    const saved = await quoteRow(quote.id);
    expect(saved).toMatchObject({ status: "Accepted", convertedToOrderId: order.id });
    expect(saved.acceptedAt).not.toBeNull();
  });

  it("ships to the address chosen on the quote, not the customer's current default", async () => {
    const quote = await sentQuote({
      addressSnapshotAt: new Date(),
      shippingSnapshot: { line1: "Job site 9", line2: null, city: "Salem", state: "OR", postalCode: "97301", country: "US" },
      billingSnapshot: null,
    });

    const { orderId } = await convertQuoteToOrder(quote.id);

    const order = await orderRow(orderId!);
    expect(order.shippingSnapshot).toMatchObject({ line1: "Job site 9", city: "Salem" });
    expect(order.billingSnapshot).toBeNull();
  });

  it("copies live notes and attachments, and leaves archived notes behind", async () => {
    const quote = await sentQuote();
    const po = await world.attachment(`quotes/${world.tag}/po.pdf`);
    await db.insert(quoteAttachments).values({ quoteId: quote.id, attachmentId: po.id });
    const note = { entityType: "quote", entityId: String(quote.id), createdBy: "ops" };
    await db.insert(notes).values([
      { ...note, content: "Call before delivery" },
      { ...note, content: "Withdrawn remark", isArchived: true },
    ]);

    const { orderId } = await convertQuoteToOrder(quote.id);

    const copied = await db.select().from(notes).where(and(eq(notes.entityType, "order"), eq(notes.entityId, String(orderId))));
    expect(copied.map((row) => row.content)).toEqual(["Call before delivery"]);
    const linked = await db.select().from(orderAttachments).where(eq(orderAttachments.orderId, orderId!));
    expect(linked.map((row) => row.attachmentId)).toEqual([po.id]);
  });

  it("records the customer PO on both timelines when accepted through a PO", async () => {
    const quote = await sentQuote();

    const { orderId, orderNumber } = await convertQuoteToOrder(
      quote.id,
      { userEmail: "ops@staff.example" },
      { viaCustomerPo: true, poNumber: "4500012", customerPoAttachmentId: "att-1" },
    );

    const quoteEvents = await eventsFor("quote", quote.id);
    const orderEvents = await eventsFor("order", orderId!);
    expect(quoteEvents.map((event) => event.eventType).sort()).toEqual(["customer_po_received", "quote_converted"]);
    expect(orderEvents.map((event) => event.eventType).sort()).toEqual(["customer_po_received", "order_created"]);
    for (const events of [quoteEvents, orderEvents]) {
      const po = events.find((event) => event.eventType === "customer_po_received");
      expect(po?.metadata).toMatchObject({ poNumber: "4500012", orderNumber, attachmentId: "att-1" });
      expect(po?.userEmail).toBe("ops@staff.example");
    }
  });

  it.each([
    { min: 5, max: 5, start: false, name: "a single lead time has no start date" },
    { min: 0, max: 3, start: true, name: "same-day start of a range" },
  ])("sets the delivery promise: $name", async ({ min, max, start }) => {
    const quote = await sentQuote({ leadTimeBusinessDaysMin: min, leadTimeBusinessDaysMax: max });
    const order = await orderRow((await convertQuoteToOrder(quote.id)).orderId!);
    expect(order.leadTime).toBe(max);
    expect(order.deliveryDate).not.toBeNull();
    expect(order.deliveryDateStart !== null).toBe(start);
    expect(order.leadTimeBusinessDaysMin).toBe(start ? min : null);
  });

  it.each([
    { name: "reversed", min: 9, max: 2 },
    { name: "missing its end", min: 5, max: null },
    { name: "missing its start", min: null, max: 5 },
    { name: "negative", min: -3, max: 5 },
  ])("leaves the delivery date open when the lead time is $name", async ({ min, max }) => {
    const quote = await sentQuote({ leadTimeBusinessDaysMin: min, leadTimeBusinessDaysMax: max });
    const order = await orderRow((await convertQuoteToOrder(quote.id)).orderId!);
    expect(order).toMatchObject({ deliveryDate: null, leadTime: null });
  });
});

describe("quote parts become customer parts", () => {
  it("copies CAD, mesh, thumbnail, revisions and drawings to files the order owns", async () => {
    const quote = await world.quote({ status: "Sent", validUntil: inDays(7), total: "80.00" });
    const base = `quote-parts/${world.tag}`;
    const part = await world.part(quote.id, {
      partName: "Housing",
      material: "6061",
      tolerance: "±0.005",
      finish: "Anodize",
      description: "Deburr edges",
      partFileUrl: await putObject(`${base}/source/housing.step`, "cad"),
      partMeshUrl: `http://files.example/bucket/${await putObject(`${base}/mesh/housing.glb`, "mesh")}`,
      thumbnailUrl: await putObject(`${base}/thumbnails/housing.png`, "thumb"),
    });
    await world.line(quote.id, { quotePartId: part.id, name: "Housing, rev B", quantity: 4, unitPrice: "20.00", totalPrice: "80.00" });
    await db.insert(cadFileVersions).values([
      { entityType: "quote_part", entityId: part.id, version: 1, isCurrentVersion: false, s3Key: await putObject(`${base}/source/v1.step`, "old cad"), fileName: "v1.step" },
      { entityType: "quote_part", entityId: part.id, version: 2, isCurrentVersion: true, s3Key: await putObject(`${base}/source/v2.step`, "cad"), fileName: "v2.step" },
    ]);
    const drawing = await world.drawing(part.id, await putObject(`${base}/drawings/sheet.pdf`, "drawing"), {
      thumbnailS3Key: await putObject(`${base}/drawings/sheet.png`, "sheet thumb"),
      documentKind: "quote",
    });

    const { orderId } = await convertQuoteToOrder(quote.id);

    const [line] = await orderLines(orderId!);
    expect(line).toMatchObject({ name: "Housing, rev B", description: "Deburr edges", quantity: 4, unitPrice: "20.00" });
    const [copy] = await db.select().from(parts).where(eq(parts.id, line.partId!));
    expect(copy).toMatchObject({
      customerAccountId: world.customer.id,
      partName: "Housing",
      material: "6061",
      tolerance: "±0.005",
      finishing: "Anodize",
      notes: "Deburr edges",
      meshConversionStatus: "completed",
    });
    for (const [key, content] of [
      [copy.partFileUrl, "cad"],
      [copy.partMeshUrl, "mesh"],
      [copy.thumbnailUrl, "thumb"],
    ] as const) {
      expect(key).toMatch(new RegExp(`^parts/${copy.id}/`));
      expect(await readObject(key!)).toBe(content);
    }

    const versions = await db
      .select()
      .from(cadFileVersions)
      .where(and(eq(cadFileVersions.entityType, "part"), eq(cadFileVersions.entityId, copy.id)))
      .orderBy(cadFileVersions.version);
    expect(versions.map(({ version, isCurrentVersion }) => [version, isCurrentVersion])).toEqual([[1, false], [2, true]]);
    expect(await readObject(versions[0].s3Key)).toBe("old cad");

    const [copiedDrawing] = await db
      .select({ attachment: attachments })
      .from(partDrawings)
      .innerJoin(attachments, eq(partDrawings.attachmentId, attachments.id))
      .where(eq(partDrawings.partId, copy.id));
    expect(copiedDrawing.attachment.id).not.toBe(drawing.id);
    expect(await readObject(copiedDrawing.attachment.s3Key)).toBe("drawing");
    expect(await readObject(copiedDrawing.attachment.thumbnailS3Key!)).toBe("sheet thumb");
  });

  it("points at the quote's file when the copy fails, so the order still has its CAD", async () => {
    const quote = await world.quote({ status: "Sent", validUntil: inDays(7), total: "80.00" });
    const part = await world.part(quote.id, { partFileUrl: `quote-parts/${world.tag}/gone.step` });
    await world.line(quote.id, { quotePartId: part.id });

    const result = await convertQuoteToOrder(quote.id);

    expect(result.success).toBe(true);
    const [line] = await orderLines(result.orderId!);
    const [copy] = await db.select().from(parts).where(eq(parts.id, line.partId!));
    expect(copy.partFileUrl).toBe(`quote-parts/${world.tag}/gone.step`);
  });

  it("never hands over the placeholder model of a drawing-only part as CAD", async () => {
    const quote = await world.quote({ status: "Sent", validUntil: inDays(7), total: "80.00" });
    const key = await putObject(`quote-parts/${world.tag}/placeholder.step`, "banana");
    const part = await world.part(quote.id, { specifications: { usesPlaceholderCad: true }, partFileUrl: key, partMeshUrl: key });
    await world.line(quote.id, { quotePartId: part.id, name: "  " });

    const { orderId } = await convertQuoteToOrder(quote.id);

    const [line] = await orderLines(orderId!);
    expect(line.name).toBe("Bracket");
    const [copy] = await db.select().from(parts).where(eq(parts.id, line.partId!));
    expect(copy).toMatchObject({ partFileUrl: null, partMeshUrl: null, meshConversionStatus: "skipped" });
  });

  it("keeps every line when two lines price the same part", async () => {
    const quote = await world.quote({ status: "Sent", validUntil: inDays(7), total: "300.00" });
    const part = await world.part(quote.id);
    await world.line(quote.id, { quotePartId: part.id, name: "First article", quantity: 1 });
    await world.line(quote.id, { quotePartId: part.id, name: "Production", quantity: 2, totalPrice: "200.00", sortOrder: 1 });

    const { orderId } = await convertQuoteToOrder(quote.id);

    expect((await orderLines(orderId!)).map((line) => [line.name, line.quantity])).toEqual([["First article", 1], ["Production", 2]]);
    expect((await orderRow(orderId!)).totalPrice).toBe("300.00");
  });
});

describe("a quote that is not ready", () => {
  const none = async () => {};
  const refusals: {
    name: string;
    quote?: Parameters<QuoteWorld["quote"]>[0];
    setup: (quoteId: number) => Promise<unknown>;
    error: RegExp;
  }[] = [
    { name: "a Draft", quote: { status: "Draft" }, setup: (id) => world.line(id), error: /Accepted or Sent/ },
    { name: "a rejected quote", quote: { status: "Rejected" }, setup: (id) => world.line(id), error: /Accepted or Sent/ },
    { name: "a Sent quote past its valid-until date", quote: { validUntil: inDays(-1) }, setup: (id) => world.line(id), error: /Accepted or Sent/ },
    { name: "no line items", setup: none, error: /no line items/ },
    { name: "only archived line items", setup: (id) => world.line(id, { isArchived: true }), error: /no line items/ },
    { name: "a zero quantity", setup: (id) => world.line(id, { quantity: 0 }), error: /invalid quantity: 0/ },
    { name: "a zero total", quote: { total: "0.00" }, setup: (id) => world.line(id), error: /\$0 total/ },
    { name: "no total yet", quote: { total: null }, setup: (id) => world.line(id), error: /\$0 total/ },
    {
      name: "a part with a negative price",
      setup: async (id) => world.line(id, { quotePartId: (await world.part(id)).id, unitPrice: "-1.00" }),
      error: /invalid price: -1/,
    },
    {
      name: "a part still being converted",
      setup: async (id) => world.line(id, { quotePartId: (await world.part(id, { conversionStatus: "in_progress" })).id }),
      error: /1 part\(s\) have pending mesh conversions/,
    },
    {
      name: "a part whose uploaded CAD is still waiting",
      setup: async (id) => world.line(id, { quotePartId: (await world.part(id, { conversionStatus: "pending", partFileUrl: "quote-parts/x.step" })).id }),
      error: /pending mesh conversions/,
    },
    {
      name: "a part without a name",
      setup: async (id) => world.line(id, { quotePartId: (await world.part(id, { partName: " ", partNumber: "QP-9" })).id }),
      error: /QP-9 is missing a name/,
    },
    {
      name: "a part nobody priced",
      setup: async (id) => { await world.line(id); await world.part(id, { partName: "Orphan" }); },
      error: /Orphan has no associated line item/,
    },
  ];

  it.each(refusals)("is refused with a reason and no order: $name", async ({ quote: values, setup, error }) => {
    const quote = await world.quote({ status: "Sent", validUntil: inDays(7), total: "100.00", ...values });
    await setup(quote.id);

    const result = await convertQuoteToOrder(quote.id);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(error);
    expect(await world.ordersOf()).toEqual([]);
    expect((await quoteRow(quote.id)).convertedToOrderId).toBeNull();
  });

  it("reports a quote that no longer exists", async () => {
    expect(await convertQuoteToOrder(2_000_000_000)).toEqual({ success: false, error: "Quote not found" });
  });

  it("accepts a part given for free next to a priced line", async () => {
    const quote = await sentQuote();
    await world.line(quote.id, { quotePartId: (await world.part(quote.id)).id, unitPrice: "0.00", totalPrice: "0.00" });
    const { orderId } = await convertQuoteToOrder(quote.id);
    expect((await orderRow(orderId!)).totalPrice).toBe("100.00");
  });

  it.each(["failed", "skipped", "pending"] as const)("accepts a part whose mesh is %s and has no CAD waiting", async (conversionStatus) => {
    const quote = await world.quote({ status: "Accepted", total: "100.00" });
    await world.line(quote.id, { quotePartId: (await world.part(quote.id, { conversionStatus })).id });
    expect((await convertQuoteToOrder(quote.id)).success).toBe(true);
  });
});

describe("converting twice", () => {
  it("refuses the second conversion and keeps the first order", async () => {
    const quote = await sentQuote();
    const first = await convertQuoteToOrder(quote.id);

    expect(await convertQuoteToOrder(quote.id)).toEqual({ success: false, error: "Quote has already been converted to an order" });

    expect((await world.ordersOf()).map((order) => order.id)).toEqual([first.orderId]);
  });

  it.each(["Sent", "Accepted"] as const)("creates one order from a double click on a quote that is %s", async (status) => {
    const quote = await sentQuote({ status });

    const results = await Promise.all([1, 2, 3].map(() => convertQuoteToOrder(quote.id)));

    expect(results.filter((result) => result.success)).toHaveLength(1);
    const made = await world.ordersOf();
    expect(made).toHaveLength(1);
    expect((await quoteRow(quote.id)).convertedToOrderId).toBe(made[0].id);
    expect(await orderLines(made[0].id)).toHaveLength(1);
  });

  it.each([
    { changes: "customer", to: async () => ({ customerAccountId: (await world.otherCustomer()).id }) },
    { changes: "vendor", to: async () => ({ vendorAccountId: (await world.vendor()).id }) },
    { changes: "status", to: async () => ({ status: "Rejected" as const }) },
  ])("refuses when the $changes changes while the conversion waits", async ({ to }) => {
    const quote = await sentQuote();
    const change = await to();
    let conversion!: ReturnType<typeof convertQuoteToOrder>;

    await db.transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.update(quotes).set(change).where(eq(quotes.id, quote.id));
      conversion = convertQuoteToOrder(quote.id);
      await waitUntilBlocking(pid);
    });

    expect((await conversion).success).toBe(false);
    expect(await world.ordersOf()).toEqual([]);
    expect((await quoteRow(quote.id)).convertedToOrderId).toBeNull();
  });
});

describe("several people at once", () => {
  // orders.order_number has no unique constraint to catch a number used twice.
  it("gives two quotes accepted at the same moment different order numbers", async () => {
    // A year no other test numbers in.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2001-06-15T15:00:00Z") });
    const second = await createQuoteWorld();
    try {
      const quoteIds: number[] = [];
      for (const owner of [world, second]) {
        const quote = await owner.quote({ status: "Accepted", total: "100.00" });
        await owner.line(quote.id);
        quoteIds.push(quote.id);
      }
      let conversions!: Promise<Awaited<ReturnType<typeof convertQuoteToOrder>>[]>;
      // Hold both conversions, then let them go on together.
      await db.transaction(async (tx) => {
        const pid = await backendPid(tx);
        await tx.select().from(quotes).where(inArray(quotes.id, quoteIds)).for("update");
        conversions = Promise.all(quoteIds.map((id) => convertQuoteToOrder(id)));
        await waitUntilBlocking(pid, 2);
      });

      const results = await conversions;
      expect(results.map((result) => result.success)).toEqual([true, true]);
      expect(results[0].orderNumber).not.toBe(results[1].orderNumber);
    } finally {
      vi.useRealTimers();
      await second.cleanup();
    }
  });

  it("accepts two quotes of one customer at the same moment", async () => {
    const [first, second] = [await sentQuote(), await sentQuote()];
    let conversions!: Promise<Awaited<ReturnType<typeof convertQuoteToOrder>>[]>;
    await db.transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.select().from(accounts).where(eq(accounts.id, world.customer.id)).for("key share");
      conversions = Promise.all([convertQuoteToOrder(first.id), convertQuoteToOrder(second.id)]);
      await waitUntilBlocking(pid, 2);
    });
    expect((await conversions).map((result) => result.success)).toEqual([true, true]);
  });

  it("charges exactly the quoted total when it does not divide by the quantity", async () => {
    const quote = await world.quote({ status: "Draft", total: "0.00" });
    const line = await world.line(quote.id, { quantity: 1000, unitPrice: "0.00", totalPrice: "0.00" });
    // What the page posts when someone types a line total of $1,234.50.
    await updateQuoteLineItem(line.id, { unitPrice: 1234.5 / 1000 });
    await db.update(quotes).set({ status: "Sent", validUntil: inDays(7) }).where(eq(quotes.id, quote.id));
    expect((await quoteRow(quote.id)).total).toBe("1234.50");

    const { orderId } = await convertQuoteToOrder(quote.id);

    expect((await orderRow(orderId!)).totalPrice).toBe("1234.50");

    // Editing the order keeps the agreed amount until the price or quantity changes.
    const [ordered] = await orderLines(orderId!);
    expect(ordered).toMatchObject({ quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" });
    await updateLineItem(ordered.id, { notes: "Pack in foam" });
    expect((await orderRow(orderId!)).totalPrice).toBe("1234.50");
    await updateLineItem(ordered.id, { quantity: 500 });
    expect((await orderRow(orderId!)).totalPrice).toBe("615.00");
  });

  it("prints an invoice whose lines add up to the amount due", async () => {
    const quote = await world.quote({ status: "Sent", validUntil: inDays(7), total: "1311.05" });
    const part = await world.part(quote.id);
    await world.line(quote.id, { quotePartId: part.id, name: "Pins", quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" });
    await world.line(quote.id, { name: "Inserts", quantity: 7, unitPrice: "28.57", totalPrice: "200.00", sortOrder: 1 });
    await world.line(quote.id, { name: "Discount", quantity: 7, unitPrice: "-17.64", totalPrice: "-123.45", sortOrder: 2 });
    const { orderId } = await convertQuoteToOrder(quote.id);

    const order = await getOrder(orderId!);
    const lineItems = (await getLineItemsByOrderId(orderId!)).map((row) => row.lineItem);
    const html = renderToStaticMarkup(createElement(InvoicePdfTemplate, { entity: order!, lineItems }));

    const cells = [...html.matchAll(/<td><span[^>]*>(-?\$[\d,.]+)<\/span><\/td>/g)].map((m) => m[1]);
    expect(cells.filter((_, i) => i % 2 === 1).sort()).toEqual(["$1,234.50", "$200.00", "-$123.45"].sort());
    expect(html).toMatch(/Amount Due<\/span><span[^>]*>\$1,311\.05</);
  });

  it("leaves the total of an order accepted before exact line totals existed as it was", async () => {
    const quote = await world.quote({ status: "Accepted", total: "1234.50" });
    await world.line(quote.id, { name: "Pins", quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" });
    const { orderId } = await convertQuoteToOrder(quote.id);
    // Those orders were charged quantity times the rounded unit price.
    await db.update(orders).set({ totalPrice: "1230.00" }).where(eq(orders.id, orderId!));
    await db.update(orderLineItems).set({ totalPrice: null }).where(eq(orderLineItems.orderId, orderId!));

    const [line] = await orderLines(orderId!);
    await updateLineItem(line.id, { notes: "Pack in foam" });
    expect((await orderRow(orderId!)).totalPrice).toBe("1230.00");
  });

  it("does not expire a quote that is accepted while the expiry sweep runs", async () => {
    const quote = await sentQuote({ validUntil: inDays(-1) });
    let sweep!: Promise<number>;

    await db.transaction(async (tx) => {
      const pid = await backendPid(tx);
      await tx.update(quotes).set({ status: "Accepted" }).where(eq(quotes.id, quote.id));
      sweep = checkAndUpdateExpiredQuotes();
      await waitUntilBlocking(pid);
    });
    await sweep;

    expect((await quoteRow(quote.id)).status).toBe("Accepted");
  });
});
