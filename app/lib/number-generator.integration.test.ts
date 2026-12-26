import "~/test/route-stage";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createQuoteWorld, type QuoteWorld } from "~/test/quotes-fixtures";
import { db } from "./db";
import { orders } from "./db/schema";
import { allocateOrderNumber, generateUniqueOrderNumber, getNextOrderNumber, getNextQuoteNumber } from "./number-generator";

let world: QuoteWorld;

beforeEach(async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  world = await createQuoteWorld();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await world.cleanup();
});

/** Tests number in 2071 to 2079, which no real or seeded row uses. */
const ordersNamed = (...numbers: string[]) =>
  db.insert(orders).values(numbers.map((orderNumber) => ({ orderNumber, customerAccountId: world.customer.id })));

describe("order numbers", () => {
  it.each([
    { name: "the first order of a year", existing: [], next: "71Z00001" },
    { name: "the highest number wins, not the latest row", existing: ["71Z00041", "71Z00007"], next: "71Z00042" },
    { name: "digits carry past 9", existing: ["71Z00009", "71Z00099"], next: "71Z00100" },
    { name: "suffixed split orders count", existing: ["71Z01001", "71Z01002-AB"], next: "71Z01003" },
    { name: "a full letter moves to the next one", existing: ["71Z99999"], next: "71Y00001" },
    { name: "a later letter beats a higher number", existing: ["71Z99999", "71Y00012"], next: "71Y00013" },
    { name: "hand-typed and other years' numbers are ignored", existing: ["71Z77", "71-legacy", "71Z000055", "72Z00500"], next: "71Z00001" },
  ])("$name", async ({ existing, next }) => {
    if (existing.length) await ordersNamed(...existing);
    expect(await getNextOrderNumber(2071)).toBe(next);
    expect(await generateUniqueOrderNumber(2071)).toBe(next);
  });

  it("refuses to hand out a number when the year has none left", async () => {
    await ordersNamed("73Z00001", "73A99999");
    await expect(getNextOrderNumber(2073)).rejects.toThrow("Maximum number reached");
  });
});

describe("allocating a number", () => {
  it("makes the next order wait until the first one is saved", async () => {
    const order = (orderNumber: string) => ({ orderNumber, customerAccountId: world.customer.id });
    const take = () =>
      db.transaction(async (tx) => {
        const orderNumber = await allocateOrderNumber(tx, 2074);
        await tx.insert(orders).values(order(orderNumber));
        return orderNumber;
      });
    expect((await Promise.all([take(), take(), take(), take()])).sort()).toEqual(["74Z00001", "74Z00002", "74Z00003", "74Z00004"]);
  });
});

describe("quote numbers", () => {
  it("continue the month's own series, whatever else exists", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2001-01-15T15:00:00Z") });
    expect(await getNextQuoteNumber()).toBe("Q011-A100");
    await world.quote({ quoteNumber: "Q011-A998" });
    await world.quote({ quoteNumber: "Q011-A999" });
    await world.quote({ quoteNumber: "Q0111-C500" });
    expect(await getNextQuoteNumber()).toBe("Q011-B100");
    vi.setSystemTime(new Date("2001-11-15T15:00:00Z"));
    expect(await getNextQuoteNumber()).toBe("Q0111-C501");
  });
});
