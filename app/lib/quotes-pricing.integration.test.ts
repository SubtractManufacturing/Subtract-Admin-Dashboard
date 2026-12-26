import "~/test/route-stage";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_USERS } from "~/test/mocks/users";
import { createQuoteWorld, eventsFor, type QuoteWorld } from "~/test/quotes-fixtures";
import { seedStaff } from "~/test/route-harness";
import { db } from "./db";
import { quoteLineItems, quotes, type NewQuotePriceCalculation } from "./db/schema";
import { archiveQuoteLineItem, restoreQuoteLineItem } from "./line-item-archive.server";
import { createPriceCalculation, getLatestCalculationsForQuote } from "./quotePriceCalculations";
import { calculateQuoteTotals, createQuoteLineItem, updateQuoteLineItem } from "./quotes";

let world: QuoteWorld;

beforeAll(seedStaff);
beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  world = await createQuoteWorld();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await world.cleanup();
});

const totals = async (id: number) => {
  const [quote] = await db.select({ subtotal: quotes.subtotal, total: quotes.total }).from(quotes).where(eq(quotes.id, id));
  return quote;
};
const lineRow = async (id: number) => (await db.select().from(quoteLineItems).where(eq(quoteLineItems.id, id)))[0];

describe("quote totals", () => {
  it.each([
    { name: "cents that float addition gets wrong", lines: ["0.10", "0.20", "0.70"], total: "1.00" },
    { name: "a discount", lines: ["1200.00", "-120.00"], total: "1080.00" },
    { name: "no lines", lines: [], total: "0.00" },
    { name: "many small lines", lines: Array.from({ length: 30 }, () => "33.33"), total: "999.90" },
  ])("add up $name", async ({ lines, total }) => {
    const quote = await world.quote({ total: "5.00" });
    for (const totalPrice of lines) await world.line(quote.id, { totalPrice });

    await calculateQuoteTotals(quote.id);

    expect(await totals(quote.id)).toEqual({ subtotal: total, total });
  });

  it("count neither archived lines nor another quote's lines", async () => {
    const quote = await world.quote();
    const neighbour = await world.quote({ total: "7.00" });
    await world.line(quote.id, { totalPrice: "40.00" });
    await world.line(quote.id, { totalPrice: "500.00", isArchived: true });
    await world.line(neighbour.id, { totalPrice: "9.00" });

    await calculateQuoteTotals(quote.id);

    expect((await totals(quote.id)).total).toBe("40.00");
    expect((await totals(neighbour.id)).total).toBe("7.00");
  });
});

describe("line items", () => {
  it("adding a line prices it, raises the quote total and logs the amount", async () => {
    const quote = await world.quote();
    await world.line(quote.id, { totalPrice: "10.00" });

    const line = await createQuoteLineItem(quote.id, { name: "Inspection", quantity: 3, unitPrice: 19.99, sortOrder: 4 }, { userEmail: "ops@staff.example" });

    expect(line).toMatchObject({ name: "Inspection", quantity: 3, unitPrice: "19.99", totalPrice: "59.97", sortOrder: 4 });
    expect((await totals(quote.id)).total).toBe("69.97");
    expect(await eventsFor("quote", quote.id)).toMatchObject([
      { eventType: "quote_line_item_added", userEmail: "ops@staff.example", metadata: { quantity: 3, unitPrice: "19.99", totalPrice: "59.97" } },
    ]);
  });

  it("allows a negative price for a discount but never for a part", async () => {
    const quote = await world.quote();
    const part = await world.part(quote.id);

    expect(await createQuoteLineItem(quote.id, { quotePartId: part.id, quantity: 1, unitPrice: -5 })).toBeNull();
    const discount = await createQuoteLineItem(quote.id, { name: "Discount", quantity: 1, unitPrice: -5 });
    const partLine = await createQuoteLineItem(quote.id, { quotePartId: part.id, quantity: 1, unitPrice: 20 });
    expect(await updateQuoteLineItem(partLine!.id, { unitPrice: -1 })).toBeNull();

    expect(discount?.totalPrice).toBe("-5.00");
    expect((await lineRow(partLine!.id)).unitPrice).toBe("20.00");
    expect((await totals(quote.id)).total).toBe("15.00");
  });

  it.each([
    { name: "quantity", update: { quantity: 4 }, unitPrice: "12.50", totalPrice: "50.00" },
    { name: "price", update: { unitPrice: 7.25 }, unitPrice: "7.25", totalPrice: "14.50" },
    { name: "both", update: { quantity: 10, unitPrice: 0.05 }, unitPrice: "0.05", totalPrice: "0.50" },
    { name: "a free line", update: { unitPrice: 0 }, unitPrice: "0.00", totalPrice: "0.00" },
    { name: "only the text", update: { name: "Renamed", notes: "n" }, unitPrice: "12.50", totalPrice: "25.00" },
  ])("changing $name reprices the line and the quote", async ({ update, unitPrice, totalPrice }) => {
    const quote = await world.quote();
    const line = await world.line(quote.id, { quantity: 2, unitPrice: "12.50", totalPrice: "25.00" });

    await updateQuoteLineItem(line.id, update);

    expect(await lineRow(line.id)).toMatchObject({ unitPrice, totalPrice });
    expect((await totals(quote.id)).total).toBe(totalPrice);
  });

  it("keeps a typed line total exact when it does not divide by the quantity", async () => {
    const quote = await world.quote();
    const line = await world.line(quote.id, { quantity: 3 });
    await updateQuoteLineItem(line.id, { unitPrice: 100 / 3 });
    expect(await lineRow(line.id)).toMatchObject({ unitPrice: "33.33", totalPrice: "100.00" });
  });

  it.each(["Sent", "Rejected", "Expired"] as const)("leaves the prices alone when the quote became %s meanwhile", async (status) => {
    const quote = await world.quote({ total: "25.00" });
    const line = await world.line(quote.id, { totalPrice: "25.00" });
    const removed = await world.line(quote.id, { totalPrice: "5.00", isArchived: true });
    await db.update(quotes).set({ status }).where(eq(quotes.id, quote.id));

    expect(await createQuoteLineItem(quote.id, { name: "Extra", quantity: 1, unitPrice: 5 })).toBeNull();
    expect(await updateQuoteLineItem(line.id, { unitPrice: 1 })).toBeNull();
    await expect(archiveQuoteLineItem(line.id, quote.id)).rejects.toThrow(/back to Draft first/);
    await expect(restoreQuoteLineItem(removed.id, quote.id)).rejects.toThrow(/back to Draft first/);

    expect(await lineRow(line.id)).toMatchObject({ totalPrice: "25.00", isArchived: false });
    expect((await totals(quote.id)).total).toBe("25.00");
  });

  it("returns null for a line that no longer exists", async () => {
    expect(await updateQuoteLineItem(2_000_000_000, { quantity: 2 })).toBeNull();
  });

  it("renaming a line keeps a total that does not divide by the quantity", async () => {
    const quote = await world.quote();
    const line = await world.line(quote.id, { quantity: 1000, unitPrice: "1.23", totalPrice: "1234.50" });
    await updateQuoteLineItem(line.id, { name: "Bracket, rev B" });
    expect((await lineRow(line.id)).totalPrice).toBe("1234.50");
  });
});

describe("price calculator", () => {
  const calculation = (quoteId: number, over: Partial<NewQuotePriceCalculation>): NewQuotePriceCalculation => ({
    quoteId,
    toolpathGrandTotal: "80.00",
    leadTimeOption: "3-5 Days",
    leadTimeMultiplier: "1.25",
    totalThreadCost: "0.00",
    complexityMultiplier: "1.00",
    toleranceMultiplier: "1.00",
    toolingCost: "0.00",
    toolingMarkup: "0.00",
    basePrice: "80.00",
    adjustedPrice: "100.00",
    finalPrice: "100.00",
    calculatedBy: TEST_USERS.user.id,
    ...over,
  });

  it("puts the calculated price on the line and in the quote total", async () => {
    const quote = await world.quote();
    const line = await world.line(quote.id, { quantity: 4, unitPrice: "0.00", totalPrice: "0.00" });
    await world.line(quote.id, { totalPrice: "10.00" });

    const saved = await createPriceCalculation(calculation(quote.id, { quoteLineItemId: line.id, finalPrice: "250.00" }), TEST_USERS.user.id);

    expect(saved).toMatchObject({ finalPrice: "250.00", calculatedBy: TEST_USERS.user.id });
    expect(await lineRow(line.id)).toMatchObject({ unitPrice: "62.50", totalPrice: "250.00" });
    expect((await totals(quote.id)).total).toBe("260.00");
    expect((await eventsFor("quote", quote.id)).map((event) => event.description)).toEqual([
      "Price calculated: $250.00",
      "Line item price updated: $250.00 ÷ 4 = $62.50 per unit",
    ]);
  });

  it("saves a calculation without a line and leaves prices alone", async () => {
    const quote = await world.quote({ total: "42.00" });
    await createPriceCalculation(calculation(quote.id, {}), TEST_USERS.user.id);
    expect((await totals(quote.id)).total).toBe("42.00");
  });

  it("shows only the latest calculation of each part and of each unlinked line", async () => {
    const quote = await world.quote();
    const part = await world.part(quote.id);
    const line = await world.line(quote.id);
    const save = (over: Partial<NewQuotePriceCalculation>) =>
      createPriceCalculation(calculation(quote.id, over), TEST_USERS.user.id);
    await save({ quotePartId: part.id, finalPrice: "10.00", createdAt: new Date("2026-01-01T00:00:00Z") });
    await save({ quotePartId: part.id, finalPrice: "30.00", createdAt: new Date("2026-01-03T00:00:00Z") });
    await save({ quotePartId: part.id, finalPrice: "20.00", createdAt: new Date("2026-01-02T00:00:00Z") });
    await save({ quoteLineItemId: line.id, finalPrice: "5.00", createdAt: new Date("2026-01-01T00:00:00Z") });

    const latest = await getLatestCalculationsForQuote(quote.id);

    expect(latest.map((entry) => entry.finalPrice).sort()).toEqual(["30.00", "5.00"]);
  });
});
