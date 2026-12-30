import { describe, expect, it } from "vitest";

import { formatCurrency, formatDate } from "./pdf-utils";

describe("amounts and dates on customer documents", () => {
  it.each([
    [1234.5, "$1,234.50"],
    ["1234567.891", "$1,234,567.89"],
    ["0", "$0.00"],
    [null, "$0.00"],
    [-25, "-$25.00"],
    ["0.005", "$0.01"],
  ])("prints %j as %s", (amount, text) => {
    expect(formatCurrency(amount)).toBe(text);
  });

  it("prints dates long, short, or as to be decided", () => {
    const date = new Date("2026-03-07T17:00:00Z");
    expect(formatDate(date)).toBe("March 7, 2026");
    expect(formatDate(date, "short")).toBe("03/07/2026");
    expect(formatDate(null)).toBe("TBD");
  });
});
