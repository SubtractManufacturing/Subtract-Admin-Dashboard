import { describe, expect, it } from "vitest";

import { nextQuoteNumberFromExisting } from "./number-generator";

describe("nextQuoteNumberFromExisting", () => {
  const now = new Date("2026-09-21T12:00:00Z");

  it("uses the largest matching sequence regardless of query order", () => {
    expect(
      nextQuoteNumberFromExisting(
        ["Q269-A104", "Q269-A101", "Q268-Z999", "not-a-quote"],
        now,
      ),
    ).toBe("Q269-A105");
  });

  it("advances the letter after sequence 999", () => {
    expect(nextQuoteNumberFromExisting(["Q269-A999"], now)).toBe("Q269-B100");
  });

  it("starts a new month at A100", () => {
    expect(nextQuoteNumberFromExisting(["Q268-Z999"], now)).toBe("Q269-A100");
  });

  it("prefers a later letter over a higher number", () => {
    expect(nextQuoteNumberFromExisting(["Q269-A500", "Q269-C101", "Q269-B900"], now)).toBe("Q269-C102");
  });

  it("does not confuse January with October to December", () => {
    const january = new Date("2026-01-15T12:00:00Z");
    expect(nextQuoteNumberFromExisting(["Q2610-A150", "Q2611-B200", "Q261-A103"], january)).toBe("Q261-A104");
  });

  it("refuses to hand out a number once Z999 is used", () => {
    expect(() => nextQuoteNumberFromExisting(["Q269-Z999"], now)).toThrow("Maximum number reached for month 26/9");
  });
});
