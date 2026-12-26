/** Serial: the stat cards count every order and quote in the database. */
import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createQuoteWorld, inDays, type QuoteWorld } from "~/test/quotes-fixtures";
import { getDashboardStats, getOrders, getQuotes } from "./dashboard";
import { db } from "./db";
import { orderLineItems, orders } from "./db/schema";

let world: QuoteWorld;
beforeEach(async () => { world = await createQuoteWorld(); });
afterEach(async () => { await world.cleanup(); });

type OrderValues = Partial<typeof orders.$inferInsert>;
let sequence = 0;
const order = async (values: OrderValues) =>
  (await db.insert(orders).values({ orderNumber: `T-${world.tag}-${++sequence}`, customerAccountId: world.customer.id, ...values }).returning())[0];

describe("stat cards", () => {
  it("count open orders and their value, leaving out finished and cancelled work", async () => {
    const before = await getDashboardStats(7);
    for (const status of ["Pending", "Waiting_For_Shop_Selection", "In_Production", "In_Inspection", "Shipped"] as const) {
      await order({ status, totalPrice: "100.10" });
    }
    for (const status of ["Delivered", "Completed", "Cancelled", "Archived"] as const) {
      await order({ status, totalPrice: "9000.00" });
    }

    const after = await getDashboardStats(7);

    expect(after.openPOs - before.openPOs).toBe(5);
    expect(after.openPoRevenue - before.openPoRevenue).toBeCloseTo(500.5, 2);
  });

  it("count live quotes made within the chosen period", async () => {
    const [week, month] = [await getDashboardStats(7), await getDashboardStats(30)];
    await world.quote({ createdAt: inDays(-1) });
    await world.quote({ createdAt: inDays(-10) });
    await world.quote({ createdAt: inDays(-1), isArchived: true });
    expect((await getDashboardStats(7)).rfqs - week.rfqs).toBe(1);
    expect((await getDashboardStats(30)).rfqs - month.rfqs).toBe(2);
  });
});

describe("recent lists", () => {
  it("name the customer and vendor, and show open quotes newest first", async () => {
    const vendor = await world.vendor();
    const older = await world.quote({ status: "Sent", validUntil: inDays(5), total: "42.00", vendorAccountId: vendor.id, createdAt: inDays(-2) });
    await world.line(older.id);
    await world.line(older.id);
    const newer = await world.quote({ status: "RFQ", createdAt: inDays(-1) });
    await world.quote({ status: "Accepted" });
    await world.quote({ isArchived: true });

    const mine = (await getQuotes(7, 1000)).filter((quote) => quote.customer_id === world.customer.id);

    expect(mine).toMatchObject([
      { id: newer.id, vendor_name: "Unassigned", quantity: 0 },
      { id: older.id, customer_name: world.customer.companyName ?? world.customer.displayName, vendor_name: vendor.companyName ?? vendor.displayName, quantity: 2, total_price: "42.00" },
    ]);
  });

  it("show recent orders of every status but Archived", async () => {
    const shown = await order({ status: "Completed", totalPrice: "10.00" });
    await order({ status: "Archived" });
    await order({ createdAt: inDays(-30) });
    const mine = (await getOrders(7, 1000)).filter((row) => row.customer_id === world.customer.id);
    expect(mine).toMatchObject([{ id: shown.id, po_amount: "10.00", vendor_name: "Unassigned" }]);
  });

  it("count only the live lines of a recent quote or order", async () => {
    const quote = await world.quote();
    await world.line(quote.id);
    await world.line(quote.id, { isArchived: true });
    const listed = (await getQuotes(7, 1000)).find((row) => row.id === quote.id);
    expect(listed?.quantity).toBe(1);

    const placed = await order({});
    const line = { orderId: placed.id, name: "Plate", quantity: 1, unitPrice: "1.00" };
    await db.insert(orderLineItems).values([line, { ...line, isArchived: true, archivedAt: new Date(), hardDeleteAt: inDays(1) }]);
    expect((await getOrders(7, 1000)).find((row) => row.id === placed.id)?.quantity).toBe(1);
    await db.delete(orderLineItems).where(eq(orderLineItems.orderId, placed.id));
  });
});
