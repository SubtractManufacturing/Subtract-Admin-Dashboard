import "~/test/route-stage";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createQuoteWorld, ensureBucket, eventsFor, inDays, putObject, readObject, type QuoteWorld } from "~/test/quotes-fixtures";
import { db } from "./db";
import { attachments, cadFileVersions, orderLineItems, orders, partDrawings, parts, quoteLineItems, quoteParts, quotes } from "./db/schema";
import {
  archiveOrderLineItem,
  archiveQuoteLineItem,
  hardDeleteOrderLineItem,
  hardDeleteQuoteLineItem,
  listArchivedOrderLineItems,
  listArchivedQuoteLineItems,
  purgeExpiredArchivedLineItems,
  restoreOrderLineItem,
  restoreQuoteLineItem,
} from "./line-item-archive.server";

let world: QuoteWorld;

beforeAll(ensureBucket);
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  world = await createQuoteWorld();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

const quoteTotal = async (id: number) => (await db.select().from(quotes).where(eq(quotes.id, id)))[0].total;
const orderTotal = async (id: number) => (await db.select().from(orders).where(eq(orders.id, id)))[0].totalPrice;
const quoteLine = async (id: number) => (await db.select().from(quoteLineItems).where(eq(quoteLineItems.id, id)))[0];

async function orderWithLines() {
  const [order] = await db.insert(orders).values({ orderNumber: `T-${world.tag}`, customerAccountId: world.customer.id, totalPrice: "70.00" }).returning();
  const [keep, remove] = await db
    .insert(orderLineItems)
    .values([
      { orderId: order.id, name: "Keep", quantity: 2, unitPrice: "10.00" },
      { orderId: order.id, name: null, quantity: 1, unitPrice: "50.00" },
    ])
    .returning();
  return { order, keep, remove };
}

describe("removing a quote line", () => {
  it("lowers the quote total, keeps it recoverable for the retention period and puts it back", async () => {
    const quote = await world.quote({ total: "150.00" });
    await world.line(quote.id, { totalPrice: "100.00" });
    const part = await world.part(quote.id, { partName: "Housing" });
    const line = await world.line(quote.id, { quotePartId: part.id, name: null, totalPrice: "50.00" });

    await archiveQuoteLineItem(line.id, quote.id, { userEmail: "ops@staff.example" });

    expect(await quoteTotal(quote.id)).toBe("100.00");
    const [listed] = await listArchivedQuoteLineItems(quote.id);
    expect(listed).toMatchObject({ id: line.id, name: "Housing", quotePartId: part.id });
    expect(listed.hardDeleteAt.getTime()).toBeGreaterThan(listed.archivedAt.getTime());
    expect((await eventsFor("quote", quote.id)).at(-1)).toMatchObject({ description: "Archived Housing", userEmail: "ops@staff.example" });

    await restoreQuoteLineItem(line.id, quote.id);

    expect(await quoteTotal(quote.id)).toBe("150.00");
    expect(await quoteLine(line.id)).toMatchObject({ isArchived: false, archivedAt: null, hardDeleteAt: null });
    const [restored] = await db.select().from(quoteParts).where(eq(quoteParts.id, part.id));
    expect(restored).toMatchObject({ isArchived: false, hardDeleteAt: null });
  });

  it("refuses a second removal, which would extend the retention period, and another quote's line", async () => {
    const quote = await world.quote();
    const other = await world.quote();
    const line = await world.line(quote.id);

    await expect(archiveQuoteLineItem(line.id, other.id)).rejects.toThrow("Line item not found");
    expect((await quoteLine(line.id)).isArchived).toBe(false);
    await archiveQuoteLineItem(line.id, quote.id);
    const { hardDeleteAt } = await quoteLine(line.id);
    await expect(archiveQuoteLineItem(line.id, quote.id)).rejects.toThrow("already archived");
    await expect(restoreQuoteLineItem(line.id, other.id)).rejects.toThrow("Line item not found");
    expect((await quoteLine(line.id)).hardDeleteAt).toEqual(hardDeleteAt);
  });
});

describe("removing an order line", () => {
  it("recalculates the order total on removal, return and permanent deletion", async () => {
    const { order, remove } = await orderWithLines();

    await archiveOrderLineItem(remove.id, order.id);
    expect(await orderTotal(order.id)).toBe("20.00");
    expect(await listArchivedOrderLineItems(order.id)).toMatchObject([{ id: remove.id, name: "Line Item" }]);
    await expect(archiveOrderLineItem(remove.id, order.id)).rejects.toThrow("already archived");

    await restoreOrderLineItem(remove.id, order.id);
    expect(await orderTotal(order.id)).toBe("70.00");
    await expect(restoreOrderLineItem(remove.id, order.id)).rejects.toThrow("not archived");

    await hardDeleteOrderLineItem(remove.id);
    await hardDeleteOrderLineItem(remove.id);
    expect(await orderTotal(order.id)).toBe("20.00");
    expect((await eventsFor("order", order.id)).filter((event) => event.eventType === "line_item_deleted")).toHaveLength(1);
  });

  it("refuses a line of another order", async () => {
    const { order, keep } = await orderWithLines();
    await expect(archiveOrderLineItem(keep.id, order.id + 1_000_000)).rejects.toThrow("Line item not found");
    await expect(restoreOrderLineItem(keep.id, order.id + 1_000_000)).rejects.toThrow("Line item not found");
  });
});

describe("permanent deletion", () => {
  it("removes the part with every file it owns, and keeps a drawing an order still uses", async () => {
    const quote = await world.quote({ total: "100.00" });
    const base = `quote-parts/${world.tag}`;
    const keys = {
      cad: await putObject(`${base}/source/a.step`, "cad"),
      mesh: await putObject(`${base}/mesh/a.glb`, "mesh"),
      thumbnail: await putObject(`${base}/thumbnails/a.png`, "thumb"),
      oldCad: await putObject(`${base}/source/v1.step`, "old"),
      drawing: await putObject(`${base}/drawings/a.pdf`, "drawing"),
      drawingThumb: await putObject(`${base}/drawings/a.png`, "sheet"),
    };
    const shared = await putObject(`${base}/drawings/shared.pdf`, "shared");
    const part = await world.part(quote.id, { partFileUrl: keys.cad, partMeshUrl: keys.mesh, thumbnailUrl: keys.thumbnail });
    const line = await world.line(quote.id, { quotePartId: part.id });
    await db.insert(cadFileVersions).values({ entityType: "quote_part", entityId: part.id, version: 1, s3Key: keys.oldCad, fileName: "v1.step" });
    const drawing = await world.drawing(part.id, keys.drawing, { thumbnailS3Key: keys.drawingThumb });
    const inUse = await world.drawing(part.id, shared);
    const [orderPart] = await db.insert(parts).values({ customerAccountId: world.customer.id, partName: "Ordered" }).returning();
    await db.insert(partDrawings).values({ partId: orderPart.id, attachmentId: inUse.id, version: 1 });

    await hardDeleteQuoteLineItem(line.id);

    expect(await quoteLine(line.id)).toBeUndefined();
    expect(await db.select().from(quoteParts).where(eq(quoteParts.id, part.id))).toEqual([]);
    expect(await db.select().from(cadFileVersions).where(and(eq(cadFileVersions.entityType, "quote_part"), eq(cadFileVersions.entityId, part.id)))).toEqual([]);
    expect(await db.select().from(attachments).where(eq(attachments.id, drawing.id))).toEqual([]);
    for (const [name, key] of Object.entries(keys)) expect([name, await readObject(key)]).toEqual([name, null]);
    expect(await db.select().from(attachments).where(eq(attachments.id, inUse.id))).toHaveLength(1);
    expect(await readObject(shared)).toBe("shared");
    expect(await quoteTotal(quote.id)).toBe("0.00");
  });

  it("is done by the nightly purge only once the retention period is over", async () => {
    const quote = await world.quote();
    const archived = { isArchived: true, archivedAt: inDays(-30) };
    const due = await world.line(quote.id, { ...archived, hardDeleteAt: new Date(Date.now() - 60_000) });
    const later = await world.line(quote.id, { ...archived, hardDeleteAt: inDays(1) });
    const active = await world.line(quote.id, { hardDeleteAt: inDays(-1) });

    await purgeExpiredArchivedLineItems();

    expect(await quoteLine(due.id)).toBeUndefined();
    expect(await quoteLine(later.id)).toBeDefined();
    expect(await quoteLine(active.id)).toBeDefined();
  });
});
