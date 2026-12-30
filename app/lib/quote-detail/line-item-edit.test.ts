import { describe, expect, it } from "vitest";
import {
  hasConvertingQuoteParts,
  planQuoteLineItemEdit,
  type EditableQuoteLine,
} from "./line-item-edit";

const line = (over: Partial<EditableQuoteLine> = {}): EditableQuoteLine => ({
  id: 1,
  quotePartId: "qp-1",
  name: "Bracket",
  quantity: 4,
  unitPrice: "25.00",
  totalPrice: "100.00",
  description: null,
  notes: null,
  ...over,
});

/** A part line (id 1, $100) plus a free-standing service line (id 2). */
const items = (service: Partial<EditableQuoteLine> = {}) => [
  line(),
  line({ id: 2, quotePartId: null, name: "Setup", quantity: 1, unitPrice: "10.00", totalPrice: "10.00", ...service }),
];

describe("planQuoteLineItemEdit", () => {
  it("ignores an edit to a line that is not on the quote", () => {
    expect(planQuoteLineItemEdit(items(), 99, "name", "X")).toEqual({ kind: "ignore" });
  });

  it("refuses a blank name and trims a real one", () => {
    expect(planQuoteLineItemEdit(items(), 1, "name", "   ")).toEqual({
      kind: "reject",
      message: "Name is required",
    });
    expect(planQuoteLineItemEdit(items(), 1, "name", "  Plate ")).toEqual({
      kind: "save",
      patch: { name: "Plate" },
      fields: { intent: "updateLineItem", lineItemId: "1", name: "Plate" },
    });
  });

  it("clears description and notes when emptied", () => {
    expect(planQuoteLineItemEdit(items(), 1, "description", "")).toEqual({
      kind: "save",
      patch: { description: null },
      fields: { intent: "updateLineItem", lineItemId: "1", description: "" },
    });
    expect(planQuoteLineItemEdit(items(), 1, "notes", "rush")).toMatchObject({
      patch: { notes: "rush" },
      fields: { notes: "rush" },
    });
  });

  it("recomputes the line total when the quantity changes", () => {
    expect(planQuoteLineItemEdit(items(), 1, "quantity", "6")).toEqual({
      kind: "save",
      patch: { quantity: 6, totalPrice: "150.00" },
      fields: {
        intent: "updateLineItem",
        lineItemId: "1",
        quantity: "6",
        totalPrice: "150.00",
      },
    });
  });

  it("says why a quantity is refused, and ignores a blank one", () => {
    for (const bad of ["0", "-2", "abc", "2.5", "1e3"]) {
      expect(planQuoteLineItemEdit(items(), 1, "quantity", bad)).toEqual({
        kind: "reject",
        message: "Quantity must be a whole number of 1 or more",
      });
    }
    expect(planQuoteLineItemEdit(items(), 1, "quantity", "")).toEqual({ kind: "ignore" });
  });

  it("keeps a line total that does not divide by the quantity", () => {
    const thirds = { quantity: 3, unitPrice: "33.33", totalPrice: "100.00" };
    expect(planQuoteLineItemEdit(items(), 2, "totalPrice", "1,234.50")).toMatchObject({
      fields: { totalPrice: "1234.50" },
    });
    for (const [field, value] of [["quantity", "3"], ["unitPrice", "33.33"], ["totalPrice", "100"]] as const) {
      expect(planQuoteLineItemEdit(items(thirds), 2, field, value)).toEqual({ kind: "ignore" });
    }
  });

  it("recomputes the line total when the unit price changes", () => {
    expect(planQuoteLineItemEdit(items(), 1, "unitPrice", "30")).toMatchObject({
      kind: "save",
      patch: { unitPrice: "30.00", totalPrice: "120.00" },
    });
  });

  it("back-computes the unit price when the line total changes", () => {
    expect(planQuoteLineItemEdit(items(), 1, "totalPrice", "90")).toEqual({
      kind: "save",
      patch: { totalPrice: "90.00", unitPrice: "22.50" },
      fields: {
        intent: "updateLineItem",
        lineItemId: "1",
        unitPrice: "22.50",
        totalPrice: "90.00",
      },
    });
  });

  it("turns a percentage on a service line into a discount off the other lines", () => {
    // The other line totals $100, so 20% is a -$20.00 line.
    expect(planQuoteLineItemEdit(items(), 2, "unitPrice", "20%")).toMatchObject({
      kind: "save",
      patch: { unitPrice: "-20.00", totalPrice: "-20.00" },
    });
    expect(planQuoteLineItemEdit(items(), 2, "totalPrice", "20%")).toMatchObject({
      kind: "save",
      patch: { totalPrice: "-20.00", unitPrice: "-20.00" },
    });
  });

  it("saves a percentage that only changes the exact total, not the rounded unit price", () => {
    const lines = [
      line({ quantity: 1, unitPrice: "1234.50", totalPrice: "1234.50" }),
      line({ id: 2, quotePartId: null, quantity: 1000, unitPrice: "-0.12", totalPrice: "-120.00" }),
    ];
    expect(planQuoteLineItemEdit(lines, 2, "unitPrice", "10%")).toMatchObject({
      kind: "save",
      patch: { unitPrice: "-0.12", totalPrice: "-123.45" },
    });
  });

  it("says why a percentage or negative price is refused on a part-linked line", () => {
    const percent = {
      kind: "reject",
      message: "Percentage entry is not available on part-linked line items",
    };
    expect(planQuoteLineItemEdit(items(), 1, "unitPrice", "20%")).toEqual(percent);
    expect(planQuoteLineItemEdit(items(), 1, "totalPrice", "20%")).toEqual(percent);
    expect(planQuoteLineItemEdit(items(), 1, "unitPrice", "-5")).toEqual({
      kind: "reject",
      message: "Part-linked line items cannot have a negative unit price",
    });
  });

  it("ignores a blank price and says why one that is not a number is refused", () => {
    expect(planQuoteLineItemEdit(items(), 2, "unitPrice", "")).toEqual({ kind: "ignore" });
    expect(planQuoteLineItemEdit(items(), 2, "unitPrice", "abc")).toEqual({
      kind: "reject",
      message: "Invalid price",
    });
  });
});

describe("hasConvertingQuoteParts", () => {
  it("is true while any part is pending, queued or in progress", () => {
    for (const status of ["pending", "queued", "in_progress"]) {
      expect(
        hasConvertingQuoteParts([{ conversionStatus: "completed" }, { conversionStatus: status }]),
      ).toBe(true);
    }
  });

  it("is false once every part has settled, and for no parts", () => {
    expect(
      hasConvertingQuoteParts([
        { conversionStatus: "completed" },
        { conversionStatus: "failed" },
        { conversionStatus: null },
      ]),
    ).toBe(false);
    expect(hasConvertingQuoteParts([])).toBe(false);
    expect(hasConvertingQuoteParts(undefined)).toBe(false);
  });
});
