import { eq } from "drizzle-orm";
import * as fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";

import { db } from "./db";
import { orderLineItems } from "./db/schema";
import { restoreOrderLineItem } from "./line-item-archive.server";
import { getOrderLineItems } from "./line-items";
import {
  createLineItem,
  deleteLineItem,
  getLineItemsByOrderId,
  recalculateOrderTotal,
  updateLineItem,
} from "./lineItems";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("line");
afterAll(() => fixture.cleanup());

const total = async (orderId: number) => (await fixture.readOrder(orderId)).totalPrice;
const archived = { isArchived: true, archivedAt: new Date(), hardDeleteAt: new Date(Date.now() + 86_400_000) };

describe("order total", () => {
  it.each([
    ["no lines", [], "0.00"],
    ["quantity times unit price", [[3, "33.33"]], "99.99"],
    ["cents that floats cannot add exactly", [[1, "0.10"], [1, "0.20"]], "0.30"],
    ["many small lines", [[1000, "0.07"], [3, "1.15"]], "73.45"],
    ["a discount line", [[2, "100.00"], [1, "-20.00"]], "180.00"],
    ["large orders", [[100, "99999.99"], [1, "0.01"]], "9999999.01"],
  ] as Array<[string, Array<[number, string]>, string]>)("is right for %s", async (_name, lines, expected) => {
    const order = await fixture.order({ totalPrice: "1.23" });
    for (const [quantity, unitPrice] of lines) await fixture.line(order.id, { quantity, unitPrice });
    await recalculateOrderTotal(order.id);
    expect(await total(order.id)).toBe(expected);
  });

  it("ignores archived lines", async () => {
    const order = await fixture.order();
    await fixture.line(order.id, { quantity: 2, unitPrice: "10.00" });
    await fixture.line(order.id, { quantity: 1, unitPrice: "500.00", ...archived });
    expect(await recalculateOrderTotal(order.id)).toBe(20);
    expect((await getLineItemsByOrderId(order.id)).map((l) => l.lineItem.unitPrice)).toEqual(["10.00"]);
    expect((await getOrderLineItems(order.id)).map((l) => l.unitPrice)).toEqual(["10.00"]);
  });

  it("equals the exact sum in cents for any set of lines", async () => {
    const order = await fixture.order();
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ quantity: fc.integer({ min: 1, max: 500 }), cents: fc.integer({ min: 0, max: 100_000 }) }), {
          minLength: 1,
          maxLength: 12,
        }),
        async (lines) => {
          await db.delete(orderLineItems).where(eq(orderLineItems.orderId, order.id));
          await db.insert(orderLineItems).values(
            lines.map(({ quantity, cents }) => ({
              orderId: order.id,
              quantity,
              unitPrice: `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
            })),
          );
          await recalculateOrderTotal(order.id);
          const cents = lines.reduce((sum, line) => sum + BigInt(line.quantity) * BigInt(line.cents), 0n);
          expect(BigInt((await total(order.id))!.replace(".", ""))).toBe(cents);
        },
      ),
      { numRuns: 25 },
    );
  });
});

describe("adding, editing and deleting a line", () => {
  it("adds the line, raises the total and logs the new total", async () => {
    const order = await fixture.order();
    await fixture.line(order.id, { quantity: 1, unitPrice: "5.00" });
    const line = await createLineItem(
      { orderId: order.id, name: "Plate", quantity: 4, unitPrice: "12.50" },
      { userEmail: "ops@staff.example" },
    );
    expect(await total(order.id)).toBe("55.00");
    expect(await fixture.events("order", order.id)).toEqual([
      expect.objectContaining({
        eventType: "line_item_added",
        userEmail: "ops@staff.example",
        metadata: expect.objectContaining({ lineItemId: line.id, quantity: 4, newOrderTotal: "55.00" }),
      }),
    ]);
  });

  it("updates total and logs one entry per changed field with old and new values", async () => {
    const order = await fixture.order();
    const part = await fixture.part();
    const line = await fixture.line(order.id, { name: "Old", quantity: 2, unitPrice: "10.00", notes: "n1" });
    await updateLineItem(line.id, {
      name: "New",
      description: "desc",
      quantity: 3,
      unitPrice: "20.00",
      notes: null,
      partId: part.id,
    });

    expect(await total(order.id)).toBe("60.00");
    const events = await fixture.events("order", order.id);
    const byField = Object.fromEntries(
      events.map((e) => [(e.metadata as { fieldChanged: string }).fieldChanged, e]),
    );
    expect(Object.keys(byField).sort()).toEqual(["description", "name", "notes", "partId", "quantity", "unitPrice"]);
    expect(byField.unitPrice).toMatchObject({
      title: "Price Updated",
      description: "From $20.00 to $60.00",
      metadata: { lineItem: { previousUnitPrice: "10.00", newUnitPrice: "20.00" } },
    });
    expect(byField.quantity.metadata).toMatchObject({ lineItem: { previousQuantity: 2, newQuantity: 3 } });
    expect(byField.name.metadata).toMatchObject({ previousValue: "Old", newValue: "New" });
    expect(byField.notes.metadata).toMatchObject({ previousValue: "n1", newValue: null });
    expect(byField.partId.metadata).toMatchObject({ previousValue: null, newValue: part.id });
  });

  it("logs only the field an edit names, with the order total before and after", async () => {
    const order = await fixture.order();
    const part = await fixture.part();
    await fixture.line(order.id, { unitPrice: "1.00" });
    const line = await fixture.line(order.id, {
      name: "Plate", description: "d", notes: "n", partId: part.id, quantity: 2, unitPrice: "10.00",
    });
    await updateLineItem(line.id, { quantity: 3 });
    await updateLineItem(line.id, { unitPrice: "20.00" });
    const events = await fixture.events("order", order.id);
    expect(events.map((e) => e.metadata)).toEqual([
      expect.objectContaining({
        fieldChanged: "quantity",
        orderTotals: { previousOrderTotal: "21.00", newOrderTotal: "31.00" },
      }),
      expect.objectContaining({
        fieldChanged: "unitPrice",
        orderTotals: { previousOrderTotal: "31.00", newOrderTotal: "61.00" },
      }),
    ]);
  });

  it("keeps an exact line total until the price or quantity changes", async () => {
    const exact = { quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" };
    const order = await fixture.order();
    const line = await createLineItem({ orderId: order.id, name: "Pin", ...exact });
    expect(await total(order.id)).toBe("1234.50");

    await updateLineItem(line.id, { name: "Dowel", description: "d", notes: "n", quantity: 1000, unitPrice: "1.23" });
    expect(await total(order.id)).toBe("1234.50");

    expect(await updateLineItem(line.id, { quantity: 500 })).toMatchObject({ totalPrice: null });
    expect(await total(order.id)).toBe("615.00");
    await updateLineItem(line.id, exact);
    await updateLineItem(line.id, { unitPrice: "2.00" });
    expect(await total(order.id)).toBe("2000.00");
  });

  it("logs a new line amount even when the rounded unit price stays the same", async () => {
    const order = await fixture.order();
    const line = await fixture.line(order.id, { quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" });
    await updateLineItem(line.id, { unitPrice: "1.23", totalPrice: "1230.00" });
    expect(await fixture.events("order", order.id)).toEqual([
      expect.objectContaining({ title: "Price Updated", description: "From $1234.50 to $1230.00" }),
    ]);
  });

  it("logs nothing when a line is saved unchanged", async () => {
    const order = await fixture.order();
    const partId = (await fixture.part()).id;
    const line = await fixture.line(order.id, { name: "Same", quantity: 2, unitPrice: "10.00", description: "d", partId });
    await updateLineItem(line.id, { name: "Same", description: "d", quantity: 2, unitPrice: "10.00", notes: null, partId });
    expect(await fixture.events("order", order.id)).toEqual([]);
  });

  it("deletes the line and lowers the total; deleting it again changes nothing", async () => {
    const order = await fixture.order({ totalPrice: "30.00" });
    const kept = await fixture.line(order.id, { unitPrice: "10.00" });
    const gone = await fixture.line(order.id, { unitPrice: "20.00" });
    await deleteLineItem(gone.id);
    await deleteLineItem(gone.id);
    expect((await getOrderLineItems(order.id)).map((l) => l.id)).toEqual([kept.id]);
    expect(await total(order.id)).toBe("10.00");
    expect(await fixture.events("order", order.id)).toEqual([
      expect.objectContaining({
        eventType: "line_item_deleted",
        metadata: { lineItemId: gone.id, partId: null, quantity: 1, unitPrice: "20.00", newOrderTotal: "10.00" },
      }),
    ]);
  });

  it("saves no line when the order total cannot hold it", async () => {
    const order = await fixture.order({ totalPrice: "90000000.00" });
    const line = await fixture.line(order.id, { quantity: 1, unitPrice: "90000000.00" });
    await expect(createLineItem({ orderId: order.id, quantity: 1, unitPrice: "20000000.00" })).rejects.toThrow();
    await expect(updateLineItem(line.id, { quantity: 2 })).rejects.toThrow();
    const old = await fixture.line(order.id, { quantity: 1, unitPrice: "20000000.00", ...archived });
    await expect(restoreOrderLineItem(old.id, order.id)).rejects.toThrow();
    expect(await getOrderLineItems(order.id)).toMatchObject([{ id: line.id, quantity: 1 }]);
    expect(await total(order.id)).toBe("90000000.00");
  });

  it("fails to edit a line that does not exist", async () => {
    await expect(updateLineItem(2_000_000_000, { quantity: 1 })).rejects.toThrow(/not found/);
  });
});

describe("negative prices", () => {
  it("are allowed as a discount line but not on a part", async () => {
    const order = await fixture.order();
    const part = await fixture.part();
    await createLineItem({ orderId: order.id, name: "Work", quantity: 1, unitPrice: "50.00" });
    const discount = await createLineItem({ orderId: order.id, name: "Discount", quantity: 1, unitPrice: "-5.00" });
    expect(await total(order.id)).toBe("45.00");

    await expect(
      createLineItem({ orderId: order.id, name: "Part", quantity: 1, unitPrice: "-1.00", partId: part.id }),
    ).rejects.toThrow(/negative unit price/);
    // Neither by linking a part to a discount, nor by discounting a linked part.
    await expect(updateLineItem(discount.id, { partId: part.id })).rejects.toThrow(/negative unit price/);
    const linked = await fixture.line(order.id, { partId: part.id, unitPrice: "5.00" });
    await expect(updateLineItem(linked.id, { unitPrice: "-0.01" })).rejects.toThrow(/negative unit price/);
    expect(await getOrderLineItems(order.id)).toHaveLength(3);

    await updateLineItem(discount.id, { unitPrice: "-10.00" });
    expect(await total(order.id)).toBe("45.00");
  });

  it("a part can be sold at a price or given away free", async () => {
    const order = await fixture.order();
    const { id: partId } = await fixture.part();
    const line = await createLineItem({ orderId: order.id, name: "Part", quantity: 2, unitPrice: "7.50", partId });
    await createLineItem({ orderId: order.id, name: "Sample", quantity: 1, unitPrice: "0.00", partId });
    expect(await total(order.id)).toBe("15.00");
    await updateLineItem(line.id, { unitPrice: "0.00" });
    expect(await total(order.id)).toBe("0.00");
  });
});

it("shows no lines rather than an error page when the lookup fails", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await getOrderLineItems(Number.NaN)).toEqual([]);
  log.mockRestore();
});
