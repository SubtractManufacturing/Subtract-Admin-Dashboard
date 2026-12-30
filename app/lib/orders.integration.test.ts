import "~/test/route-stage";
import { eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { db } from "./db";
import { orderLineItems, orders } from "./db/schema";
import { fromAppCalendarDate } from "./business-days";
import { getOrderLineItems } from "./line-items";
import { updateLineItem } from "./lineItems";
import {
  archiveOrder,
  checkOrderNumberExists,
  createOrder,
  deleteOrder,
  duplicateOrder,
  getOrder,
  getOrderByNumber,
  getOrdersWithRelations,
  reassignOrderNumber,
  restoreOrder,
  updateOrder,
} from "./orders";
import { createOrdersFixture } from "~/test/orders-fixture";

const fixture = createOrdersFixture("ord");
const actor = { userEmail: "ops@staff.example" };

afterEach(() => vi.restoreAllMocks());
afterAll(() => fixture.cleanup());

const eventTypes = async (id: number) => (await fixture.events("order", id)).map((e) => e.eventType).sort();
const lastEvent = async (id: number, type: string) =>
  (await fixture.events("order", id)).filter((e) => e.eventType === type).at(-1);

async function create(input: Parameters<typeof createOrder>[0]) {
  const order = await createOrder(input, actor);
  fixture.track.orderIds.push(order.id);
  return order;
}

describe("createOrder", () => {
  it("starts at a zero total whatever the caller sends, with its Customer and Vendor attached", async () => {
    const customer = await fixture.customer();
    const vendor = await fixture.vendor();
    const order = await create({
      orderNumber: fixture.next(),
      customerAccountId: customer.id,
      vendorAccountId: vendor.id,
      vendorPay: "125.50",
      totalPrice: "9999",
    } as Parameters<typeof createOrder>[0]);

    expect(order).toMatchObject({ status: "Pending", totalPrice: "0.00", vendorPay: "125.50", ndaRequired: false });
    expect(order.customer?.displayName).toBe(customer.displayName);
    expect(order.vendor?.displayName).toBe(vendor.displayName);
    expect(await lastEvent(order.id, "order_created")).toMatchObject({
      userEmail: "ops@staff.example",
      metadata: { orderNumber: order.orderNumber, status: "Pending", customerAccountId: customer.id },
    });
  });

  it("copies the Customer's addresses onto the Order, so later profile edits do not change it", async () => {
    const customer = await fixture.customer({ billingAddressLine1: "1 Mill Rd", billingCity: "Troy" });
    const order = await create({ orderNumber: fixture.next(), customerAccountId: customer.id });
    expect(order.billingSnapshot).toMatchObject({ line1: "1 Mill Rd", city: "Troy" });
  });

  it("rejects an account id of the wrong type", async () => {
    const vendor = await fixture.vendor();
    const orderNumber = fixture.next();
    await expect(createOrder({ orderNumber, customerAccountId: vendor.id })).rejects.toThrow(/Failed to create order/);
    expect(await checkOrderNumberExists(orderNumber)).toBe(false);
  });
});

describe("order numbers", () => {
  it("gives orders created at the same moment different numbers", async () => {
    const source = await fixture.order();
    const [first, second, third] = await Promise.all([
      createOrder({}, actor),
      createOrder({}, actor),
      duplicateOrder(source.id, actor),
    ]);
    fixture.track.orderIds.push(first.id, second.id, third.orderId!);
    expect(new Set([first.orderNumber, second.orderNumber, third.orderNumber]).size).toBe(3);
  });

  it("lets only one of two orders have the number both ask for", async () => {
    const orderNumber = fixture.next();
    const other = await fixture.order();
    const results = await Promise.allSettled([
      createOrder({ orderNumber }, actor),
      createOrder({ orderNumber }, actor),
      reassignOrderNumber(other.id, orderNumber, actor),
    ]);
    const saved = await db.select().from(orders).where(eq(orders.orderNumber, orderNumber));
    fixture.track.orderIds.push(...saved.map((order) => order.id));
    expect(saved).toHaveLength(1);
    for (const result of results) {
      if (result.status === "rejected") expect(result.reason.message).toBe("Order number already exists");
    }
  });
});

describe("reading orders", () => {
  it("finds an order by id and by number, and returns null for neither", async () => {
    const order = await fixture.order();
    expect((await getOrder(order.id))?.orderNumber).toBe(order.orderNumber);
    expect((await getOrderByNumber(order.orderNumber))?.id).toBe(order.id);
    expect(await getOrder(2_000_000_000)).toBeNull();
    expect(await getOrderByNumber(`${order.orderNumber}x`)).toBeNull();
  });

  it("lists newest first with line items and leaves archived orders out", async () => {
    const old = await fixture.order({ createdAt: new Date("2026-01-01T00:00:00Z") });
    const recent = await fixture.order({ createdAt: new Date("2026-01-02T00:00:00Z") });
    const gone = await fixture.order({ status: "Archived" });
    await fixture.line(old.id, { name: "Bracket" });

    const list = (await getOrdersWithRelations()).filter((o) => [old.id, recent.id, gone.id].includes(o.id));
    expect(list.map((o) => o.id)).toEqual([recent.id, old.id]);
    expect(list[1].lineItems?.map((l) => l.name)).toEqual(["Bracket"]);
  });

  // Seen on the Orders page and in the "edit order" modal.
  it("keeps a failed list readable as an empty list", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(db, "select").mockImplementation(() => {
      throw new Error("connection lost");
    });
    await expect(getOrdersWithRelations()).resolves.toEqual([]);
  });
});

describe("updateOrder", () => {
  it("records who moved the order from which status to which", async () => {
    const order = await fixture.order({ status: "Pending" });
    const updated = await updateOrder(order.id, { status: "In_Production" }, actor);

    expect(updated.status).toBe("In_Production");
    expect(await lastEvent(order.id, "status_change")).toMatchObject({
      eventCategory: "status",
      description: "Status changed from Pending to In_Production",
      metadata: { previousStatus: "Pending", newStatus: "In_Production" },
      userEmail: "ops@staff.example",
    });
    expect(await eventTypes(order.id)).toEqual(["order_updated", "status_change"]);
  });

  it("logs nothing when the submitted values are the ones already stored", async () => {
    const vendor = await fixture.vendor();
    const values = {
      status: "In_Production",
      vendorAccountId: vendor.id,
      poNumber: "PO-1",
      leadTime: 7,
      ndaRequired: true,
      vendorPay: "700.00",
      deliveryDate: fromAppCalendarDate(2026, 6, 15),
    } as const;
    const order = await fixture.order(values);
    await updateOrder(order.id, { ...values, vendorPay: "700" });
    expect(await eventTypes(order.id)).toEqual([]);
  });

  it("changes only the fields it is given", async () => {
    const customer = await fixture.customer();
    const before = await fixture.order({
      customerAccountId: customer.id,
      totalPrice: "500.00",
      vendorPay: "350.00",
      poNumber: "PO-7",
      ndaRequired: true,
      leadTime: 9,
    });
    await updateOrder(before.id, { status: "In_Inspection" });
    expect(await fixture.readOrder(before.id)).toMatchObject({
      customerAccountId: customer.id,
      totalPrice: "500.00",
      vendorPay: "350.00",
      poNumber: "PO-7",
      ndaRequired: true,
      leadTime: 9,
      status: "In_Inspection",
    });
  });

  it("assigns, swaps and removes a vendor, logging an assignment only for a new vendor", async () => {
    const [first, second] = [await fixture.vendor(), await fixture.vendor()];
    const order = await fixture.order();
    await updateOrder(order.id, { vendorAccountId: first.id });
    await updateOrder(order.id, { vendorAccountId: second.id });
    const cleared = await updateOrder(order.id, { vendorAccountId: null });

    expect(cleared.vendorAccountId).toBeNull();
    const events = await fixture.events("order", order.id);
    expect(events.filter((e) => e.eventType === "vendor_assigned").map((e) => e.metadata)).toEqual([
      expect.objectContaining({ vendorId: first.id, previousVendorId: null }),
      expect.objectContaining({ vendorId: second.id, previousVendorId: first.id }),
    ]);
    expect(events.at(-1)?.metadata).toMatchObject({
      updatedFields: ["vendor"],
      changes: { previousVendorId: second.id, newVendorId: null },
    });
  });

  it("logs the old and new delivery date, PO number and NDA flag", async () => {
    const order = await fixture.order({ poNumber: "PO-1" });
    const due = fromAppCalendarDate(2026, 6, 15);
    await updateOrder(order.id, { deliveryDate: due, leadTime: 10, poNumber: null, ndaRequired: true });
    expect((await lastEvent(order.id, "order_updated"))?.metadata).toMatchObject({
      updatedFields: ["deliveryDate", "leadTime", "poNumber", "ndaRequired"],
      changes: {
        deliveryDate: { old: null, new: "2026-06-15T04:00:00.000Z" },
        previousLeadTime: null,
        newLeadTime: 10,
        poNumber: { old: "PO-1", new: null },
        ndaRequired: { old: false, new: true },
      },
    });

    await updateOrder(order.id, { deliveryDate: null });
    expect((await fixture.readOrder(order.id)).deliveryDate).toBeNull();
  });

  it("logs a customer change with the customer it replaced", async () => {
    const [from, to] = [await fixture.customer(), await fixture.customer()];
    const order = await fixture.order({ customerAccountId: from.id });
    await updateOrder(order.id, { customerAccountId: to.id });
    expect((await lastEvent(order.id, "order_updated"))?.metadata).toMatchObject({
      updatedFields: ["customer"],
      changes: { previousCustomerId: from.id, newCustomerId: to.id },
    });
  });

  it("gives the order a new number when an update carries one", async () => {
    const order = await fixture.order();
    const orderNumber = fixture.next();
    expect((await updateOrder(order.id, { orderNumber })).orderNumber).toBe(orderNumber);
  });

  it("keeps the order number when an update carries a null one", async () => {
    const order = await fixture.order();
    const updated = await updateOrder(order.id, { orderNumber: null, poNumber: "X" });
    expect(updated.orderNumber).toBe(order.orderNumber);
  });

  it("stores a new vendor pay amount to the cent", async () => {
    const order = await fixture.order({ totalPrice: "1000.00", vendorPay: "700.00" });
    expect((await updateOrder(order.id, { vendorPay: "512.35" })).vendorPay).toBe("512.35");
    expect((await updateOrder(order.id, { vendorPay: "0.00" })).vendorPay).toBe("0.00");
  });

  it("logs a vendor pay change with the old and new amount", async () => {
    const order = await fixture.order({ totalPrice: "1000.00", vendorPay: "700.00" });
    await updateOrder(order.id, { vendorPay: "100.00" }, actor);
    expect((await fixture.readOrder(order.id)).vendorPay).toBe("100.00");
    expect((await lastEvent(order.id, "order_updated"))?.metadata).toMatchObject({
      updatedFields: ["vendorPay"],
      changes: { previousVendorPay: "700.00", newVendorPay: "100.00" },
    });
  });

  it("fails for an order that does not exist", async () => {
    await expect(updateOrder(2_000_000_000, { status: "Pending" })).rejects.toThrow(/Order not found/);
  });
});

describe("archive, restore and delete", () => {
  it("archives, then restores to Pending, with an event for each", async () => {
    const order = await fixture.order({ status: "In_Production", totalPrice: "80.00" });
    await archiveOrder(order.id, actor);
    expect((await fixture.readOrder(order.id)).status).toBe("Archived");
    await restoreOrder(order.id, actor);
    expect(await fixture.readOrder(order.id)).toMatchObject({ status: "Pending", totalPrice: "80.00" });
    const { orderNumber } = order;
    expect(await fixture.events("order", order.id)).toEqual([
      expect.objectContaining({ eventType: "order_archived", metadata: { orderNumber }, ...actor }),
      expect.objectContaining({
        eventType: "order_restored",
        metadata: { orderNumber, previousStatus: "Archived", newStatus: "Pending" },
        ...actor,
      }),
    ]);
  });

  it.each([
    ["archive", archiveOrder],
    ["restore", restoreOrder],
  ])("%s fails for an unknown order", async (verb, run) => {
    await expect(run(2_000_000_000)).rejects.toThrow(new RegExp(`Failed to ${verb} order`));
  });

  it("leaves an order alone that was already restored and moved on", async () => {
    const order = await fixture.order({ status: "Archived" });
    await restoreOrder(order.id);
    await updateOrder(order.id, { status: "Shipped" });
    await restoreOrder(order.id).catch(() => undefined);
    expect((await fixture.readOrder(order.id)).status).toBe("Shipped");
    expect((await eventTypes(order.id)).filter((type) => type === "order_restored")).toHaveLength(1);
  });

  it("refuses to delete an order that still has line items", async () => {
    const order = await fixture.order();
    await fixture.line(order.id);
    await expect(deleteOrder(order.id)).rejects.toThrow(/Failed to delete order/);
    await db.delete(orderLineItems).where(eq(orderLineItems.orderId, order.id));
    await deleteOrder(order.id);
    expect(await getOrder(order.id)).toBeNull();
  });
});

describe("reassignOrderNumber", () => {
  it("renames the order and logs both numbers", async () => {
    const order = await fixture.order();
    const next = fixture.next();
    expect(await reassignOrderNumber(order.id, next, actor)).toEqual({ success: true, orderNumber: next });
    expect((await lastEvent(order.id, "order_number_changed"))?.metadata).toEqual({
      previousOrderNumber: order.orderNumber,
      newOrderNumber: next,
    });
  });

  it("refuses a number another order uses, and allows an order's own number", async () => {
    const [a, b] = [await fixture.order(), await fixture.order()];
    expect(await reassignOrderNumber(a.id, b.orderNumber)).toEqual({
      success: false,
      error: "Order number already exists",
    });
    expect((await fixture.readOrder(a.id)).orderNumber).toBe(a.orderNumber);
    expect((await reassignOrderNumber(a.id, a.orderNumber)).success).toBe(true);
    expect(await reassignOrderNumber(2_000_000_000, "x")).toEqual({ success: false, error: "Order not found" });
  });
});

describe("duplicateOrder", () => {
  async function duplicate(id: number) {
    const result = await duplicateOrder(id, actor);
    if (result.orderId) fixture.track.orderIds.push(result.orderId);
    expect(result).toMatchObject({ success: true });
    return result as { orderId: number; orderNumber: string };
  }

  it("copies parties, prices and lines but starts the copy fresh", async () => {
    const customer = await fixture.customer();
    const vendor = await fixture.vendor();
    const part = await fixture.part({ customerAccountId: customer.id });
    const source = await fixture.order({
      customerAccountId: customer.id,
      vendorAccountId: vendor.id,
      status: "Shipped",
      totalPrice: "75.00",
      vendorPay: "50.00",
      leadTime: 5,
      notes: "private",
      poNumber: "PO-9",
      deliveryDate: new Date("2026-06-15T04:00:00Z"),
    });
    await fixture.line(source.id, { partId: part.id, quantity: 3, unitPrice: "25.00", notes: "note" });

    const copy = await duplicate(source.id);
    expect(copy.orderNumber).not.toBe(source.orderNumber);
    expect(await fixture.readOrder(copy.orderId)).toMatchObject({
      customerAccountId: customer.id,
      vendorAccountId: vendor.id,
      status: "Pending",
      totalPrice: "75.00",
      vendorPay: "50.00",
      leadTime: 5,
      deliveryDate: null,
      notes: null,
      poNumber: null,
    });
    const lines = await getOrderLineItems(copy.orderId);
    expect(lines).toEqual([
      expect.objectContaining({ partId: part.id, quantity: 3, unitPrice: "25.00", notes: null }),
    ]);
    expect((await fixture.readOrder(source.id)).status).toBe("Shipped");
    expect((await lastEvent(source.id, "order_duplicated"))?.metadata).toMatchObject({
      newOrderId: copy.orderId,
      newOrderNumber: copy.orderNumber,
    });
    expect((await lastEvent(copy.orderId, "order_created"))?.description).toBe(
      `Duplicated from order ${source.orderNumber}`,
    );
  });

  it("keeps the exact line total, so editing a note on the copy does not change its price", async () => {
    const source = await fixture.order({ totalPrice: "1234.50" });
    await fixture.line(source.id, { quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" });
    const copy = await duplicate(source.id);
    const [line] = await getOrderLineItems(copy.orderId);
    expect(line.totalPrice).toBe("1234.50");
    await updateLineItem(line.id, { notes: "Pack in foam" });
    expect((await fixture.readOrder(copy.orderId)).totalPrice).toBe("1234.50");
  });

  it("leaves archived line items out of the copy", async () => {
    const source = await fixture.order({ totalPrice: "10.00" });
    await fixture.line(source.id, { name: "Kept", unitPrice: "10.00" });
    await fixture.line(source.id, {
      name: "Removed",
      unitPrice: "900.00",
      isArchived: true,
      archivedAt: new Date(),
      hardDeleteAt: new Date(Date.now() + 86_400_000),
    });
    const copy = await duplicate(source.id);
    expect((await getOrderLineItems(copy.orderId)).map((line) => line.name)).toEqual(["Kept"]);
  });

  it("keeps the NDA requirement on the copy", async () => {
    const source = await fixture.order({ ndaRequired: true });
    const copy = await duplicate(source.id);
    expect((await fixture.readOrder(copy.orderId)).ndaRequired).toBe(true);
  });

  it("reports a missing source order", async () => {
    expect(await duplicateOrder(2_000_000_000)).toEqual({ success: false, error: "Order not found" });
  });

  it("creates nothing when a line cannot be copied", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const customer = await fixture.customer();
    const source = await fixture.order({ customerAccountId: customer.id });
    await fixture.line(source.id);
    const realTransaction = db.transaction.bind(db);
    vi.spyOn(db, "transaction").mockImplementation(((run: (tx: unknown) => Promise<unknown>) =>
      realTransaction(async (tx) => {
        await run(tx);
        throw new Error("connection lost before commit");
      })) as typeof db.transaction);
    expect(await duplicateOrder(source.id)).toEqual({ success: false, error: "Failed to duplicate order" });
    const left = await db.select().from(orders).where(inArray(orders.customerAccountId, [customer.id]));
    expect(left.map((o) => o.id)).toEqual([source.id]);
    expect(await eventTypes(source.id)).toEqual([]);
  });
});
