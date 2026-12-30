import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  extendedFromOrderLine,
  extendedFromQuoteLine,
  orderPositiveSubtotalExcluding,
  priceLine,
  quotePositiveSubtotalExcluding,
} from "./lineItemPricing";

const service = { quantity: 1, positiveSubtotal: 1000, isPartLinked: false };
const part = { ...service, isPartLinked: true };

type Ctx = Parameters<typeof priceLine>[1];
/** The one price that was typed, as stored. */
const typeUnit = (raw: string, ctx: Ctx) => {
  const line = priceLine({ unitPrice: raw }, ctx);
  return line.ok ? { ok: true as const, unitPrice: Number(line.unitPrice) } : line;
};
const typeTotal = (raw: string, ctx: Ctx) => {
  const line = priceLine({ totalPrice: raw }, ctx);
  return line.ok ? { ok: true as const, totalPrice: Number(line.totalPrice) } : line;
};

describe("typing a unit price", () => {
  it.each([
    ["12.50", 12.5],
    [" 0 ", 0],
    ["-40", -40],
    [".99", 0.99],
  ])("reads %j as %d", (raw, unitPrice) => {
    expect(typeUnit(raw, service)).toEqual({ ok: true, unitPrice });
  });

  it.each(["10%", "-10%", " 10 % ", "- 10%"])("takes %j as a tenth off the other lines", (raw) => {
    expect(typeUnit(raw, service)).toEqual({ ok: true, unitPrice: -100 });
  });

  it("accepts a free or priced part, and percentages with two decimals", () => {
    expect(typeUnit("0", part)).toEqual({ ok: true, unitPrice: 0 });
    expect(typeUnit("25", part)).toEqual({ ok: true, unitPrice: 25 });
    expect(typeUnit("8.25%", service)).toEqual({ ok: true, unitPrice: -82.5 });
  });

  it("spreads a percentage discount over the quantity, in whole cents", () => {
    // 7.5% of 333.33 is 24.99975; over 4 units that is 6.2499375.
    expect(typeUnit("7.5%", { quantity: 4, positiveSubtotal: 333.33, isPartLinked: false })).toEqual({ ok: true, unitPrice: -6.25 });
  });

  it.each([
    { raw: "", ctx: service, error: /required/ },
    { raw: "   ", ctx: service, error: /required/ },
    { raw: "abc", ctx: service, error: /Invalid price/ },
    { raw: "10%", ctx: { ...service, positiveSubtotal: 0 }, error: /Add priced line items/ },
    { raw: "10%", ctx: { ...service, quantity: 0 }, error: /Invalid quantity/ },
    { raw: "10%", ctx: part, error: /not available on part-linked/ },
    { raw: "-1", ctx: part, error: /cannot have a negative unit price/ },
  ])("refuses $raw ($error)", ({ raw, ctx, error }) => {
    expect(typeUnit(raw, ctx)).toEqual({ ok: false, error: expect.stringMatching(error) });
  });
});

describe("typing a line total", () => {
  it.each([
    ["1234.5", 1234.5],
    ["-15", -15],
    ["8.25%", -82.5],
    [" - 10 % ", -100],
  ])("reads %j as %d", (raw, totalPrice) => {
    expect(typeTotal(raw, service)).toEqual({ ok: true, totalPrice });
  });

  it.each([["0", 0], ["80", 80]])("accepts %s for a part", (raw, totalPrice) => {
    expect(typeTotal(raw, part)).toEqual({ ok: true, totalPrice });
  });

  it("ignores the quantity: the discount is the whole line", () => {
    expect(typeTotal("10%", { ...service, quantity: 4 })).toEqual({ ok: true, totalPrice: -100 });
  });

  it.each([
    { raw: " ", ctx: service, error: /required/ },
    { raw: "free", ctx: service, error: /Invalid total/ },
    { raw: "10%", ctx: { ...service, positiveSubtotal: 0 }, error: /Add priced line items/ },
    { raw: "10%", ctx: part, error: /not available on part-linked/ },
    { raw: "-1", ctx: part, error: /cannot have a negative line total/ },
  ])("refuses $raw ($error)", ({ raw, ctx, error }) => {
    expect(typeTotal(raw, ctx)).toEqual({ ok: false, error: expect.stringMatching(error) });
  });
});

it("a percentage discount never exceeds the lines it discounts and is always whole cents", async () => {
  await fc.assert(
    fc.property(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 1, max: 100_000_000 }), (percent, cents) => {
      const parsed = typeTotal(`${percent}%`, { ...service, positiveSubtotal: cents / 100 });
      if (!parsed.ok) throw new Error(parsed.error);
      const off = -parsed.totalPrice * 100;
      expect(Math.abs(off - Math.round(off))).toBeLessThan(1e-6);
      expect(Math.round(off)).toBeLessThanOrEqual(cents);
      expect(Math.abs(off - (cents * percent) / 100)).toBeLessThanOrEqual(0.5 + 1e-6);
    }),
  );
});

describe("the subtotal a discount is based on", () => {
  const line = (id: number, unitPrice: string | null, totalPrice: string | null, quantity = 2) => ({ id, quantity, unitPrice, totalPrice });

  it("counts other positive lines only", () => {
    const items = [line(1, "10.00", "20.00"), line(2, "-5.00", "-10.00"), line(3, "15.00", "30.00"), line(4, "0.00", "0.00")];
    expect(quotePositiveSubtotalExcluding(items)).toBe(50);
    expect(quotePositiveSubtotalExcluding(items, 3)).toBe(20);
    expect(orderPositiveSubtotalExcluding(items)).toBe(50);
    expect(orderPositiveSubtotalExcluding(items, 1)).toBe(30);
  });

  it("trusts a quote's stored line total, falling back to quantity times price", () => {
    expect(extendedFromQuoteLine(line(1, "33.33", "100.00", 3))).toBe(100);
    expect(extendedFromQuoteLine(line(1, "33.33", "0.00", 3))).toBe(0);
    expect(extendedFromQuoteLine(line(1, "12.50", null))).toBe(25);
    expect(extendedFromQuoteLine(line(1, null, null))).toBe(0);
    expect(extendedFromOrderLine(line(1, "12.50", null))).toBe(25);
    expect(extendedFromOrderLine(line(1, null, null))).toBe(0);
    expect(extendedFromOrderLine(line(1, "33.33", "100.00", 3))).toBe(100);
  });
});

describe("amounts the way people write them", () => {
  // Service-line price cells are text inputs, so people paste amounts the way they are written.
  it.each([
    ["1,200.50", 1200.5],
    ["12,000", 12000],
    ["$1,234.50", 1234.5],
    ["-$1,234,567.89", -1234567.89],
    ["$ 40", 40],
    ["12.", 12],
  ])("reads %j in full", (raw, price) => {
    expect(typeUnit(raw, service)).toEqual({ ok: true, unitPrice: price });
    expect(typeTotal(raw, service)).toEqual({ ok: true, totalPrice: price });
  });

  it.each([["10% off", -100], [".5%", -5], ["5% Discount", -50]])("takes a discount typed as %j off the quote", (raw, off) => {
    expect(typeUnit(raw, service)).toEqual({ ok: true, unitPrice: off });
    expect(typeTotal(raw, service)).toEqual({ ok: true, totalPrice: off });
  });

  it.each(["1,20", "1.200,50", "12,00,000", "12 000", "1.2.3", "10-20", "1e5", "12.50 each", "$", "10 off", "10% of 500", "+10%", "150%", "100000000"])(
    "refuses %j instead of guessing",
    (raw) => {
      expect(typeUnit(raw, service)).toEqual({ ok: false, error: expect.stringMatching(/\w/) });
      expect(typeTotal(raw, service)).toEqual({ ok: false, error: expect.stringMatching(/\w/) });
    },
  );
});

describe("both prices of a line", () => {
  it.each([
    [{ totalPrice: "100" }, 3, "33.33", "100.00"],
    [{ totalPrice: "$1,234.50" }, 1000, "1.23", "1234.50"],
    [{ unitPrice: "0.005" }, 1000, "0.01", "5.00"],
    [{ unitPrice: "1.005" }, 1, "1.01", "1.01"],
    [{ unitPrice: "19.99" }, 3, "19.99", "59.97"],
    [{ unitPrice: "10%" }, 3, "-33.33", "-100.00"],
    [{ totalPrice: "-0" }, 1, "0.00", "0.00"],
  ])("%j for %i pieces is %s each, %s in all", (typed, quantity, unitPrice, totalPrice) => {
    expect(priceLine(typed, { ...service, quantity })).toEqual({ ok: true, unitPrice, totalPrice });
  });

  it("refuses a line total that cannot be stored, and no quantity", () => {
    expect(priceLine({ unitPrice: "99999999" }, { ...service, quantity: 1000 })).toEqual({ ok: false, error: expect.stringMatching(/too large/) });
    expect(priceLine({ unitPrice: "5" }, { ...service, quantity: 0 })).toEqual({ ok: false, error: "Invalid quantity" });
  });
});
