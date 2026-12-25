import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { db } from "~/lib/db";
import { orderLineItems, orders, partDrawings, parts, quotes } from "~/lib/db/schema";
import { getNotes } from "~/lib/notes";
import { loader } from "~/routes/_protected.orders.$orderId";
import { mockServices } from "~/test/mocks/server";
import { TEST_USERS } from "~/test/mocks/users";
import { createOrdersFixture } from "~/test/orders-fixture";
import { callAction, callLoader, seedStaff } from "~/test/route-harness";
import { handleOrderAction } from "./action.server";

const fixture = createOrdersFixture("det");
mockServices();
beforeAll(seedStaff);
afterAll(() => fixture.cleanup());

type Order = { id: number; orderNumber: string };
const post = (order: Order, form: Record<string, string>) =>
  callAction(handleOrderAction, `/orders/${order.orderNumber}`, {
    as: "user",
    params: { orderId: order.orderNumber },
    form,
  });
const noteOn = (order: Order, content: string) => ({
  intent: "createNote",
  entityType: "order",
  entityId: String(order.id),
  content,
  createdBy: TEST_USERS.user.id,
});

describe("parts and notes", () => {
  it("logs each changed part attribute where the order timeline shows it", async () => {
    const order = await fixture.order();
    const part = await fixture.part({ material: "6061", tolerance: "0.005", finishing: null });
    await post(order, {
      intent: "updatePartAttributes", partId: part.id, material: "7075", tolerance: "0.005", finishing: "Anodize",
    });
    const [saved] = await db.select().from(parts).where(eq(parts.id, part.id));
    expect(saved).toMatchObject({ material: "7075", tolerance: "0.005", finishing: "Anodize" });
    const events = await fixture.events("part", part.id);
    expect(events).toHaveLength(2);
    expect(events.every((e) => (e.metadata as { orderId: number }).orderId === order.id)).toBe(true);
  });

  it("keeps notes on the order under the author's name", async () => {
    const order = await fixture.order();
    await post(order, noteOn(order, "Call first"));
    const [note] = await getNotes("order", String(order.id));
    expect(note).toMatchObject({ content: "Call first", createdBy: TEST_USERS.user.id, authorEmail: TEST_USERS.user.email });
    await post(order, { intent: "deleteNote", noteId: note.id });
    expect(await getNotes("order", String(order.id))).toEqual([]);
  });

  it.fails("BUG: a note can be written to a line of another order", async () => {
    const [mine, theirs] = [await fixture.order(), await fixture.order()];
    const line = await fixture.line(theirs.id, { notes: "theirs" });
    await post(mine, { intent: "updateLineItemNote", lineItemId: String(line.id), notes: "overwritten" });
    const [saved] = await db.select().from(orderLineItems).where(eq(orderLineItems.id, line.id));
    expect(saved.notes).toBe("theirs");
  });
});

describe("the order page", () => {
  it("shows live and archived lines, parties, files, tracking and the source quote", async () => {
    const customer = await fixture.customer();
    const vendor = await fixture.vendor();
    const [quote] = await db
      .insert(quotes)
      .values({ quoteNumber: fixture.next(), customerAccountId: customer.id, stripePaymentLinkId: "plink_1" })
      .returning();
    const part = await fixture.part({ customerAccountId: customer.id, thumbnailUrl: "parts/x/thumb.png" });
    const drawing = await fixture.attachment({ fileName: "side.pdf" });
    await db.insert(partDrawings).values({ partId: part.id, attachmentId: drawing.id });
    const order = await fixture.order({
      customerAccountId: customer.id,
      vendorAccountId: vendor.id,
      sourceQuoteId: quote.id,
      status: "In_Production",
    });
    await fixture.line(order.id, { name: "Live", partId: part.id });
    await fixture.line(order.id, { name: "Gone", isArchived: true, archivedAt: new Date(), hardDeleteAt: new Date() });
    await post(order, noteOn(order, "hello"));

    const response = await callLoader(loader, `/orders/${order.orderNumber}`, {
      as: "user",
      params: { orderId: order.orderNumber },
    });
    expect(response.status).toBe(200);
    const page = await response.json();
    expect(page).toMatchObject({
      order: { id: order.id },
      customer: { id: customer.id },
      vendor: { id: vendor.id },
      lineItems: [{ lineItem: { name: "Live" }, part: { id: part.id, drawings: [{ fileName: "side.pdf" }] } }],
      archivedLineItems: [{ name: "Gone" }],
      sourceQuote: { id: quote.id, quoteNumber: quote.quoteNumber },
      quoteStripePaymentLinkId: "plink_1",
      notes: [{ content: "hello" }],
      jobBoardOrderInput: null,
    });
    expect(page.lineItems[0].part.thumbnailUrl).toContain("X-Amz-Signature=");
    expect(page.parts.map((p: { id: string }) => p.id)).toEqual([part.id]);
    await db.update(orders).set({ sourceQuoteId: null }).where(eq(orders.id, order.id));
    await db.delete(quotes).where(eq(quotes.id, quote.id));
  });
});
